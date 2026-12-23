'use strict';

const { EventEmitter } = require('events');

const DEFAULT_CHANNEL = 'sc2lan_global_lobby_bus_v1_98745';
const RELAY_BASE = 'https://ntfy.sh';
const RELAY_WS_BASE = 'wss://ntfy.sh';
const LOBBY_TTL_MS = 35000;

/**
 * Zero-config built-in Global Lobby Relay.
 * Connects automatically on startup so anyone running the app anywhere in the world
 * immediately sees all open games without configuring servers or typing IP addresses.
 */
class GlobalRelay extends EventEmitter {
  constructor(channel = DEFAULT_CHANNEL) {
    super();
    this.channel = channel;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.lobbies = new Map();
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this.lastDiscoverReplyAt = 0;

    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    this.stopped = false;
    this._connect();

    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, lobby] of this.lobbies) {
        if (now - lobby.lastSeen > LOBBY_TTL_MS) {
          this.lobbies.delete(id);
          changed = true;
        }
      }
      if (changed) {
        this.emit('update', this.getLobbies());
      }
    }, 3000);
  }

  _connect() {
    if (this.stopped) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    const ws = new WebSocket(`${RELAY_WS_BASE}/${this.channel}/ws`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.emit('status', { connected: true });
      // Ask all active hosts worldwide to announce their open lobbies right away
      this.requestDiscover();
      // If we are hosting, announce our own lobby immediately
      if (this.getLobbySummaryFn) {
        this._publishBeacon();
      }
    });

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
      this._handleRelayMessage(msg);
    });

    ws.addEventListener('close', () => {
      if (this.ws === ws) {
        this.ws = null;
        this.connected = false;
        this.emit('status', { connected: false });
        if (!this.stopped) {
          this.reconnectTimer = setTimeout(() => this._connect(), 3000);
        }
      }
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect
    });
  }

  _handleRelayMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'discover') {
      if (this.getLobbySummaryFn) {
        const now = Date.now();
        if (now - this.lastDiscoverReplyAt > 2000) {
          this.lastDiscoverReplyAt = now;
          const jitter = Math.floor(Math.random() * 250);
          setTimeout(() => this._publishBeacon(), jitter);
        }
      }
      return;
    }

    if (msg.type === 'lobby_closed' && msg.id) {
      if (this.lobbies.delete(msg.id)) {
        this.emit('update', this.getLobbies());
      }
      return;
    }

    if (msg.type === 'lobby_beacon' && msg.id && msg.hostIp && msg.lobbyPort) {
      this.lobbies.set(msg.id, {
        id: String(msg.id).slice(0, 32),
        name: String(msg.name || 'SC2 Lobby').slice(0, 64),
        hostName: String(msg.hostName || 'Host').slice(0, 32),
        hostIp: String(msg.hostIp),
        lobbyPort: parseInt(msg.lobbyPort, 10),
        mapName: String(msg.mapName || 'Unknown').slice(0, 64),
        playerCount: parseInt(msg.playerCount, 10) || 1,
        maxPlayers: parseInt(msg.maxPlayers, 10) || 2,
        sc2Version: String(msg.sc2Version || '').slice(0, 24),
        region: String(msg.region || 'Global').slice(0, 16),
        status: String(msg.status || 'waiting').slice(0, 16),
        upnpOk: msg.upnpOk === true ? true : msg.upnpOk === false ? false : null,
        source: 'global',
        lastSeen: Date.now(),
      });
      this.emit('update', this.getLobbies());
    }
  }

  async _publish(payload) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      await fetch(`${RELAY_BASE}/${this.channel}`, {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } catch {
      // ignore offline/transient errors
    } finally {
      clearTimeout(timer);
    }
  }

  requestDiscover() {
    this._publish({ type: 'discover', ts: Date.now() });
  }

  _publishBeacon() {
    if (!this.getLobbySummaryFn) return;
    const summary = this.getLobbySummaryFn();
    if (!summary) return;
    this.lastAnnouncedId = summary.id;
    this._publish({ type: 'lobby_beacon', ...summary });
  }

  advertise(getLobbySummaryFn) {
    this.stopAdvertising();
    this.getLobbySummaryFn = getLobbySummaryFn;
    this._publishBeacon();
    this.heartbeatTimer = setInterval(() => this._publishBeacon(), 15000);
  }

  async stopAdvertising(lobbyId) {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const idToClose = lobbyId || this.lastAnnouncedId;
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;

    if (idToClose) {
      await this._publish({ type: 'lobby_closed', id: idToClose });
    }
  }

  getLobbies() {
    return Array.from(this.lobbies.values()).sort((a, b) => b.lastSeen - a.lastSeen);
  }

  stop() {
    this.stopped = true;
    this.stopAdvertising();
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.connected = false;
  }
}

module.exports = { GlobalRelay, DEFAULT_CHANNEL };
