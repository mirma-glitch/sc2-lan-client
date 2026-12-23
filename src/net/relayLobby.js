'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const RELAY_BASE = 'https://ntfy.sh';
const RELAY_WS_BASE = 'wss://ntfy.sh';
const ROOM_TOPIC_PREFIX = 'sc2lan_room_v1_';

function getRoomTopic(lobbyId) {
  const safe = String(lobbyId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `${ROOM_TOPIC_PREFIX}${safe}`;
}

async function publishRoomMessage(topic, envelope) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const resp = await fetch(`${RELAY_BASE}/${topic}`, {
      method: 'POST',
      body: JSON.stringify(envelope),
      signal: ctrl.signal,
    });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Uploads a map file to a temporary ntfy.sh attachment topic so NAT-bound hosts
 * can share .SC2Map files with guests without needing an open HTTP port.
 */
async function uploadMapToRelay(lobbyId, fileName, buffer) {
  const topic = `sc2lan_map_v1_${String(lobbyId || '').replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const resp = await fetch(`${RELAY_BASE}/${topic}`, {
      method: 'PUT',
      headers: {
        Filename: fileName,
      },
      body: buffer,
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    return json?.attachment?.url || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Virtual peer socket exposed to LobbyHost for a guest connected via RelayLobbyHost.
 * Mimics SimpleWSServer's client socket API (send, close, on('message'), on('close')).
 */
class RelayPeerSocket extends EventEmitter {
  constructor(relayHost, clientId) {
    super();
    this.relayHost = relayHost;
    this.clientId = clientId;
    this.remoteAddress = 'relay';
    this.isRelay = true;
    this.closed = false;
    this._outQueue = [];
    this._flushTimer = null;
  }

  send(data) {
    if (this.closed) return;
    // Binary TCP chunks should flow over Direct UDP RUDP; ignore raw buffers on HTTP relay
    if (Buffer.isBuffer(data)) return;
    const payload = typeof data === 'string' ? JSON.parse(data) : data;
    this._outQueue.push(payload);
    if (!this._flushTimer) {
      this._flushTimer = setTimeout(() => this._flush(), 45);
    }
  }

  _flush() {
    this._flushTimer = null;
    if (this.closed || !this._outQueue.length) return;
    const batch = this._outQueue.splice(0, this._outQueue.length);
    this.relayHost._sendToClient(this.clientId, batch);
  }

  _deliverIncoming(payload) {
    if (this.closed) return;
    this.emit('message', JSON.stringify(payload));
  }

  close() {
    if (this.closed) return;
    this._flush();
    this.closed = true;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.relayHost._notifyPeerClosed(this.clientId);
    this.emit('close');
  }
}

/**
 * Host-side Relay Signaling Channel.
 * Runs alongside LobbyHost's local TCP/WS server so guests behind NAT (or joining a NAT-bound host)
 * can connect with ZERO port forwarding.
 */
class RelayLobbyHost extends EventEmitter {
  constructor(lobbyId) {
    super();
    this.lobbyId = lobbyId;
    this.topic = getRoomTopic(lobbyId);
    this.ws = null;
    this.stopped = false;
    this.reconnectTimer = null;
    this.peers = new Map(); // clientId -> RelayPeerSocket
    this.seenSeq = new Map(); // clientId -> lastSeq
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  _connect() {
    if (this.stopped) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    const ws = new WebSocket(`${RELAY_WS_BASE}/${this.topic}/ws`);
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      let envelope;
      try {
        envelope = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (envelope.event !== 'message' || !envelope.message) return;

      let msg;
      try {
        msg = JSON.parse(envelope.message);
      } catch {
        return;
      }
      if (!msg || msg.to !== 'host' || !msg.from) return;

      const clientId = String(msg.from);
      if (msg.type === 'bye') {
        const peer = this.peers.get(clientId);
        if (peer) {
          this.peers.delete(clientId);
          peer.closed = true;
          peer.emit('close');
        }
        return;
      }

      const items = Array.isArray(msg.batch) ? msg.batch : (msg.payload ? [msg.payload] : []);
      if (!items.length) return;

      let peer = this.peers.get(clientId);
      if (!peer) {
        // Only spawn a virtual peer on an initial 'hello' message
        if (items[0]?.type !== 'hello') return;
        peer = new RelayPeerSocket(this, clientId);
        this.peers.set(clientId, peer);
        this.emit('connection', peer);
      }

      for (const item of items) {
        peer._deliverIncoming(item);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws === ws) {
        this.ws = null;
        if (!this.stopped) {
          this.reconnectTimer = setTimeout(() => this._connect(), 2500);
        }
      }
    });

    ws.addEventListener('error', () => {});
  }

  _sendToClient(clientId, batch) {
    if (this.stopped) return;
    publishRoomMessage(this.topic, {
      from: 'host',
      to: clientId,
      batch,
    });
  }

  _notifyPeerClosed(clientId) {
    this.peers.delete(clientId);
    if (!this.stopped) {
      publishRoomMessage(this.topic, {
        from: 'host',
        to: clientId,
        type: 'bye',
      });
    }
  }

  broadcast(data) {
    for (const peer of this.peers.values()) {
      peer.send(data);
    }
  }

  close() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const peer of this.peers.values()) {
      peer.closed = true;
      if (peer._flushTimer) {
        clearTimeout(peer._flushTimer);
        peer._flushTimer = null;
      }
    }
    this.peers.clear();
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}

/**
 * Guest-side Relay Signaling Client.
 * Exposes a WebSocket-compatible interface (readyState, send, close, addEventListener)
 * so server.js can treat direct WS and zero-port-forward relay guests identically.
 */
class RelayLobbyClient {
  constructor(lobbyId) {
    this.lobbyId = lobbyId;
    this.topic = getRoomTopic(lobbyId);
    this.clientId = `g_${crypto.randomBytes(4).toString('hex')}`;
    this.isRelay = true;
    this.readyState = 0; // 0=CONNECTING, 1=OPEN, 3=CLOSED
    this.ws = null;
    this.closed = false;
    this._listeners = new Map();
    this._outQueue = [];
    this._flushTimer = null;

    this._connect();
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  _emit(type, ev) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn(ev); } catch { /* ignore */ }
    }
  }

  _connect() {
    const ws = new WebSocket(`${RELAY_WS_BASE}/${this.topic}/ws`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.closed) return;
      this.readyState = 1; // OPEN
      this._emit('open', {});
    });

    ws.addEventListener('message', (ev) => {
      if (this.closed) return;
      let envelope;
      try {
        envelope = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (envelope.event !== 'message' || !envelope.message) return;

      let msg;
      try {
        msg = JSON.parse(envelope.message);
      } catch {
        return;
      }
      if (!msg || msg.from !== 'host' || msg.to !== this.clientId) return;

      if (msg.type === 'bye') {
        this.close(false);
        return;
      }

      const items = Array.isArray(msg.batch) ? msg.batch : (msg.payload ? [msg.payload] : []);
      for (const item of items) {
        this._emit('message', { data: JSON.stringify(item) });
      }
    });

    ws.addEventListener('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.readyState = 3;
        this._emit('close', {});
      }
    });

    ws.addEventListener('error', (err) => {
      this._emit('error', err);
    });
  }

  send(data) {
    if (this.closed) return;
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) return;
    const payload = typeof data === 'string' ? JSON.parse(data) : data;
    this._outQueue.push(payload);
    if (!this._flushTimer) {
      this._flushTimer = setTimeout(() => this._flush(), 45);
    }
  }

  _flush() {
    this._flushTimer = null;
    if (this.closed || !this._outQueue.length) return;
    const batch = this._outQueue.splice(0, this._outQueue.length);
    publishRoomMessage(this.topic, {
      from: this.clientId,
      to: 'host',
      batch,
    });
  }

  close(notifyHost = true) {
    if (this.closed) return;
    this._flush();
    this.closed = true;
    this.readyState = 3;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (notifyHost) {
      publishRoomMessage(this.topic, {
        from: this.clientId,
        to: 'host',
        type: 'bye',
      });
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this._emit('close', {});
  }
}

module.exports = {
  getRoomTopic,
  uploadMapToRelay,
  RelayLobbyHost,
  RelayLobbyClient,
};
