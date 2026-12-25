'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const RELAY_BASE = 'https://ntfy.sh';
const RELAY_WS_BASE = 'wss://ntfy.sh';
const ROOM_TOPIC_PREFIX = 'sc2lan_room_v1_';
// Announced in the hello: this guest reconnects with the same ID. The Worker sends the same 'bye' for
// a lost connection and for a guest who leaves, so whoever leaves on purpose adds `left: true`.
const RELAY_RESUME_PROTOCOL = 1;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;

function normalizeRelayUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return '';
  return trimmed;
}

function toWsBaseUrl(httpUrl) {
  return httpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
}

function sanitizeRoomId(lobbyId) {
  return String(lobbyId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
}

function getRoomTopic(lobbyId) {
  return `${ROOM_TOPIC_PREFIX}${sanitizeRoomId(lobbyId)}`;
}

async function publishRoomMessage(topic, envelope, fetchImpl = null) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const resp = await doFetch(`${RELAY_BASE}/${topic}`, {
      method: 'POST',
      body: JSON.stringify(envelope),
      signal: ctrl.signal,
    });
    return Boolean(resp && resp.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Virtual peer socket exposed to LobbyHost for a guest connected via RelayLobbyHost.
 * Mimics SimpleWSServer's client socket API (send, close, on('message'), on('close')).
 * Also emits 'drop' when the guest's connection was lost but may come back, and 'resume' when it did.
 */
class RelayPeerSocket extends EventEmitter {
  constructor(relayHost, clientId) {
    super();
    this.relayHost = relayHost;
    this.clientId = clientId;
    this.remoteAddress = 'relay';
    this.isRelay = true;
    this.closed = false;
    this.resumable = false; // reconnects with the same ID
    this.dropped = false; // lost, and not heard from since
    this._outQueue = [];
    this._flushTimer = null;
  }

  send(data) {
    if (this.closed) return;
    // Binary TCP chunks should flow over Direct UDP RUDP; ignore raw buffers on signaling relay
    if (Buffer.isBuffer(data)) return;
    const payload = typeof data === 'string' ? JSON.parse(data) : data;
    // On return the guest gets the whole state, chat included; only the other messages have to wait.
    if (this.dropped && ['state', 'chat_message'].includes(payload.type)) return;
    this._outQueue.push(payload);
    if (!this._flushTimer && !this.dropped) {
      const delay = this.relayHost.isCloudflare ? 10 : 45;
      this._flushTimer = setTimeout(() => this._flush(), delay);
    }
  }

  _flush() {
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    if (this.closed || this.dropped || !this._outQueue.length) return;
    const batch = this._outQueue.splice(0, this._outQueue.length);
    this.relayHost._sendToClient(this.clientId, batch);
  }

  _drop() {
    // The report may be about an old connection that has been replaced; then the guest answers this.
    this.relayHost._sendToClient(this.clientId, [{ type: 'resume_check' }]);
    if (this.dropped) return;
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    this.dropped = true;
    this.emit('drop');
  }

  _resume() {
    if (!this.dropped) return;
    this.dropped = false;
    this.emit('resume');
    this._flush();
  }

  _deliverIncoming(payload) {
    if (this.closed) return;
    this.emit('message', JSON.stringify(payload));
  }

  close() {
    if (this.closed) return;
    this.dropped = false;
    this._flush();
    this.closed = true;
    this.relayHost._notifyPeerClosed(this.clientId);
    this.emit('close');
  }
}

/**
 * Host-side Relay Signaling Channel.
 * Runs alongside LobbyHost's local TCP/WS server so guests behind NAT (or joining a NAT-bound host)
 * can connect with ZERO port forwarding.
 * Uses Cloudflare Worker `/ws/room/:roomId?role=host` when `relayUrl` is configured,
 * falling back to `ntfy.sh` when empty.
 * Emits 'connection' for each new guest, and 'reconnected' when this PC's own connection is back.
 */
class RelayLobbyHost extends EventEmitter {
  constructor(lobbyId, { relayUrl = '', wsFactory = null, fetchImpl = null } = {}) {
    super();
    this.lobbyId = lobbyId;
    this.roomId = sanitizeRoomId(lobbyId);
    this.relayUrl = normalizeRelayUrl(relayUrl);
    this.isCloudflare = Boolean(this.relayUrl);
    this.topic = getRoomTopic(lobbyId);
    this._wsFactory = wsFactory || ((url) => new WebSocket(url));
    this._fetch = fetchImpl || null;
    this.ws = null;
    this.stopped = false;
    this.reconnectTimer = null;
    this.peers = new Map(); // clientId -> RelayPeerSocket
    this.seenSeq = new Map(); // clientId -> lastSeq
    this.keepPeers = false; // set at the first launch: a guest whose connection is lost may come back
    this._wasOpen = false;
    this._pendingSends = [];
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

    const wsUrl = this.isCloudflare
      ? `${toWsBaseUrl(this.relayUrl)}/ws/room/${encodeURIComponent(this.roomId)}?role=host`
      : `${RELAY_WS_BASE}/${this.topic}/ws`;

    let ws;
    try {
      ws = this._wsFactory(wsUrl);
    } catch {
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this._connect(), 2500);
      }
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      if (this.isCloudflare && this._pendingSends.length) {
        const queued = this._pendingSends.splice(0, this._pendingSends.length);
        for (const envelope of queued) {
          try { ws.send(JSON.stringify(envelope)); } catch { /* ignore */ }
        }
      }
      if (this._wasOpen) this.emit('reconnected');
      this._wasOpen = true;
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      let msg;
      if (this.isCloudflare) {
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
      } else {
        let envelope;
        try {
          envelope = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (envelope.event !== 'message' || !envelope.message) return;
        try {
          msg = JSON.parse(envelope.message);
        } catch {
          return;
        }
      }

      if (!msg || msg.to !== 'host' || !msg.from) return;

      const clientId = String(msg.from);
      if (msg.type === 'bye') {
        const peer = this.peers.get(clientId);
        if (peer && this.keepPeers && peer.resumable && !msg.left) {
          peer._drop();
        } else if (peer) {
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
        if (items[0]?.type !== 'hello') {
          this._notifyPeerClosed(clientId); // removed while it was away
          return;
        }
        peer = new RelayPeerSocket(this, clientId);
        peer.resumable = items[0].relayResume === RELAY_RESUME_PROTOCOL;
        this.peers.set(clientId, peer);
        this.emit('connection', peer);
      }

      peer._resume();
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

  _sendEnvelope(envelope) {
    if (this.stopped) return;
    if (this.isCloudflare) {
      if (this.ws && this.ws.readyState === 1) {
        try {
          this.ws.send(JSON.stringify(envelope));
          return;
        } catch {
          // queue below
        }
      }
      if (this._pendingSends.length < 100) {
        this._pendingSends.push(envelope);
      }
      return;
    }
    publishRoomMessage(this.topic, envelope, this._fetch);
  }

  _sendToClient(clientId, batch) {
    this._sendEnvelope({
      from: 'host',
      to: clientId,
      batch,
    });
  }

  _notifyPeerClosed(clientId) {
    this.peers.delete(clientId);
    if (!this.stopped) {
      this._sendEnvelope({
        from: 'host',
        to: clientId,
        type: 'bye',
        left: true,
      });
    }
  }

  broadcast(data) {
    for (const peer of this.peers.values()) {
      peer.send(data);
    }
  }

  close() {
    for (const peer of this.peers.values()) peer._flush(); // 'lobby_closed' is still waiting there
    this.stopped = true;
    this._pendingSends = [];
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
 * Uses Cloudflare Worker `/ws/room/:roomId?role=peer&peerId=...` when `relayUrl` is configured,
 * falling back to `ntfy.sh` when empty.
 *
 * Once `persistent`, a lost connection is not reported as 'close': it reconnects with the same ID,
 * and what is sent meanwhile waits. 'uncertain' says that nobody knows whether the host is still
 * there; the host answers with a message if it is.
 */
class RelayLobbyClient {
  constructor(lobbyId, { relayUrl = '', wsFactory = null, fetchImpl = null } = {}) {
    this.lobbyId = lobbyId;
    this.roomId = sanitizeRoomId(lobbyId);
    this.relayUrl = normalizeRelayUrl(relayUrl);
    this.isCloudflare = Boolean(this.relayUrl);
    this.topic = getRoomTopic(lobbyId);
    this.clientId = `g_${crypto.randomBytes(4).toString('hex')}`;
    this._wsFactory = wsFactory || ((url) => new WebSocket(url));
    this._fetch = fetchImpl || null;
    this.isRelay = true;
    this.readyState = 0; // 0=CONNECTING, 1=OPEN, 3=CLOSED
    this.ws = null;
    this.closed = false;
    this.persistent = false; // set at the first launch
    this._reconnectTimer = null;
    this._reconnectMs = RECONNECT_MIN_MS;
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
    const wsUrl = this.isCloudflare
      ? `${toWsBaseUrl(this.relayUrl)}/ws/room/${encodeURIComponent(this.roomId)}?role=peer&peerId=${encodeURIComponent(this.clientId)}`
      : `${RELAY_WS_BASE}/${this.topic}/ws`;

    const ws = this._wsFactory(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.closed || this.ws !== ws) return;
      if (this.readyState === 1) {
        this.probe();
        return;
      }
      this.readyState = 1; // OPEN
      this._emit('open', {});
      if (this._outQueue.length) {
        this._flush();
      }
    });

    ws.addEventListener('message', (ev) => {
      if (this.closed || this.ws !== ws) return;
      let msg;
      if (this.isCloudflare) {
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
      } else {
        let envelope;
        try {
          envelope = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (envelope.event !== 'message' || !envelope.message) return;
        try {
          msg = JSON.parse(envelope.message);
        } catch {
          return;
        }
      }

      if (!msg || msg.from !== 'host' || msg.to !== this.clientId) return;

      if (msg.type === 'bye') {
        // Without `left` only the host's connection was lost, or an old one of it was replaced.
        if (this.persistent && !msg.left) this.probe();
        else this.close(false);
        return;
      }
      this._reconnectMs = RECONNECT_MIN_MS;

      const items = Array.isArray(msg.batch) ? msg.batch : (msg.payload ? [msg.payload] : []);
      for (const item of items) {
        if (item?.type === 'resume_check') {
          this.send({ type: 'resume' });
          continue;
        }
        this._emit('message', { data: JSON.stringify(item) });
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      if (!this.closed && this.persistent) {
        this._reconnectLater();
      } else if (!this.closed) {
        this.closed = true;
        this.readyState = 3;
        this._emit('close', {});
      }
    });

    ws.addEventListener('error', (err) => {
      this._emit('error', err);
    });
  }

  _reconnectLater() {
    this.ws = null;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      try {
        this._connect();
      } catch {
        this._reconnectLater();
      }
    }, this._reconnectMs);
    this._reconnectMs = Math.min(RECONNECT_MAX_MS, this._reconnectMs * 2);
  }

  /** Tells the host that this guest is here, ahead of anything still waiting. The host answers with the lobby state. */
  probe() {
    if (this.closed) return;
    this._outQueue.unshift({ type: 'resume' });
    this._flush();
    this._emit('uncertain', {});
  }

  send(data) {
    if (this.closed) return;
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) return;
    const payload = typeof data === 'string' ? JSON.parse(data) : data;
    if (!this.ws && payload.type === 'lobby_ping') return; // worthless by the time it could go out
    this._outQueue.push(payload);
    if (!this._flushTimer) {
      const delay = this.isCloudflare ? 10 : 45;
      this._flushTimer = setTimeout(() => this._flush(), delay);
    }
  }

  _sendEnvelope(envelope) {
    if (this.isCloudflare) {
      if (this.ws && this.ws.readyState === 1) {
        try { this.ws.send(JSON.stringify(envelope)); } catch { /* ignore */ }
      }
      return;
    }
    publishRoomMessage(this.topic, envelope, this._fetch);
  }

  _flush() {
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    if (this.closed || !this._outQueue.length) return;
    if (this.isCloudflare && (!this.ws || this.ws.readyState !== 1)) return;
    const batch = this._outQueue.splice(0, this._outQueue.length);
    this._sendEnvelope({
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
    clearTimeout(this._reconnectTimer);
    if (notifyHost) {
      this._sendEnvelope({
        from: this.clientId,
        to: 'host',
        type: 'bye',
        left: true,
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
  normalizeRelayUrl,
  toWsBaseUrl,
  RELAY_RESUME_PROTOCOL,
  RelayLobbyHost,
  RelayLobbyClient,
};
