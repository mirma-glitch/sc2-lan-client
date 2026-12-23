'use strict';

const { EventEmitter } = require('events');

const DEFAULT_CHANNEL = 'sc2lan_global_lobby_bus_v1_98745';
const RELAY_BASE = 'https://ntfy.sh';
const RELAY_WS_BASE = 'wss://ntfy.sh';
const HEARTBEAT_INTERVAL_MS = 30000;
const LOBBY_TTL_MS = 90000;
const DISCOVER_REPLY_COOLDOWN_MS = 15000;
const BASE_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 120000;

function isValidIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

function isPrivateOrNonPublicIp(ip) {
  if (!isValidIpv4(ip)) return true;
  const [a, b] = ip.trim().split('.').map(Number);
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 0) return true; // 0.0.0.0/8
  return false;
}

function isValidPort(port) {
  const n = typeof port === 'number' ? port : Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function parseRetryAfterSec(headerVal) {
  if (!headerVal) return null;
  const str = String(headerVal).trim();
  if (/^\d+$/.test(str)) {
    const sec = parseInt(str, 10);
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  }
  const dateMs = Date.parse(str);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : null;
  }
  return null;
}

function validateIncomingBeacon(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (typeof msg.id !== 'string' || !msg.id.trim() || msg.id.length > 32) return null;
  if (!isValidIpv4(msg.hostIp)) return null;
  const lobbyPort = typeof msg.lobbyPort === 'number' ? msg.lobbyPort : parseInt(String(msg.lobbyPort), 10);
  if (!isValidPort(lobbyPort)) return null;
  if (msg.name !== undefined && (typeof msg.name !== 'string' || msg.name.length > 64)) return null;
  if (msg.hostName !== undefined && (typeof msg.hostName !== 'string' || msg.hostName.length > 32)) return null;
  if (msg.mapName !== undefined && (typeof msg.mapName !== 'string' || msg.mapName.length > 64)) return null;
  if (msg.sc2Version !== undefined && (typeof msg.sc2Version !== 'string' || msg.sc2Version.length > 24)) return null;
  if (msg.region !== undefined && (typeof msg.region !== 'string' || msg.region.length > 16)) return null;
  if (msg.status !== undefined && (typeof msg.status !== 'string' || msg.status.length > 16)) return null;
  if (msg.observerInterfaceName !== undefined && (typeof msg.observerInterfaceName !== 'string' || msg.observerInterfaceName.length > 64)) return null;

  const playerCount = msg.playerCount === undefined ? 1 : parseInt(String(msg.playerCount), 10);
  const maxPlayers = msg.maxPlayers === undefined ? 2 : parseInt(String(msg.maxPlayers), 10);
  const spectatorCount = msg.spectatorCount === undefined ? 0 : parseInt(String(msg.spectatorCount), 10);
  if (!Number.isInteger(playerCount) || playerCount < 0 || playerCount > 16) return null;
  if (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 8) return null;
  if (!Number.isInteger(spectatorCount) || spectatorCount < 0 || spectatorCount > 16) return null;

  return {
    id: msg.id.trim().slice(0, 32),
    name: String(msg.name || 'SC2 Lobby').slice(0, 64),
    hostName: String(msg.hostName || 'Host').slice(0, 32),
    hostIp: msg.hostIp.trim(),
    lobbyPort,
    mapName: String(msg.mapName || 'Unknown').slice(0, 64),
    observerInterfaceName: String(msg.observerInterfaceName || '').slice(0, 64),
    hasPassword: msg.hasPassword === true,
    playerCount,
    maxPlayers,
    spectatorCount,
    sc2Version: String(msg.sc2Version || '').slice(0, 24),
    region: String(msg.region || 'Global').slice(0, 16),
    status: String(msg.status || 'waiting').slice(0, 16),
    upnpOk: msg.upnpOk === true ? true : msg.upnpOk === false ? false : null,
    source: 'global',
    lastSeen: Date.now(),
  };
}

/**
 * Zero-config built-in Global Lobby Relay.
 * Connects automatically on startup so anyone running the app anywhere in the world
 * immediately sees all open games without configuring servers or typing IP addresses.
 */
class GlobalRelay extends EventEmitter {
  constructor(channel = DEFAULT_CHANNEL, { fetchImpl = null, nowFn = Date.now } = {}) {
    super();
    this.channel = channel;
    this._fetch = fetchImpl || ((...args) => fetch(...args));
    this._now = nowFn;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.lobbies = new Map();
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this.lastDiscoverReplyAt = 0;
    this._initialDiscoverSent = false;

    // Publish backoff & status tracking
    this._consecutiveFailures = 0;
    this._backoffUntil = 0;
    this.lastPublishStatus = null; // { publishOk, statusCode, retryAfterSec, privateIpBlocked, error, ts }

    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    this.stopped = false;
    this._connect();

    this.pruneTimer = setInterval(() => {
      const now = this._now();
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
      // Send discover ONLY on initial connect (not on every automatic reconnect)
      if (!this._initialDiscoverSent) {
        this._initialDiscoverSent = true;
        this.requestDiscover();
      }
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
        const now = this._now();
        if (now - this.lastDiscoverReplyAt >= DISCOVER_REPLY_COOLDOWN_MS) {
          this.lastDiscoverReplyAt = now;
          const jitter = Math.floor(Math.random() * 250);
          setTimeout(() => this._publishBeacon(), jitter);
        }
      }
      return;
    }

    if (msg.type === 'lobby_closed') {
      if (typeof msg.id === 'string' && this.lobbies.has(msg.id)) {
        this.lobbies.delete(msg.id);
        this.emit('update', this.getLobbies());
      }
      return;
    }

    if (msg.type === 'lobby_beacon') {
      const validated = validateIncomingBeacon(msg);
      if (!validated) return;
      validated.lastSeen = this._now();
      this.lobbies.set(validated.id, validated);
      this.emit('update', this.getLobbies());
    }
  }

  _setPublishStatus(statusObj) {
    this.lastPublishStatus = { ...statusObj, ts: this._now() };
    this.emit('publish_status', this.lastPublishStatus);
    return this.lastPublishStatus;
  }

  async _publish(payload, { isBeacon = false } = {}) {
    const now = this._now();
    if (now < this._backoffUntil) {
      const remainingSec = Math.ceil((this._backoffUntil - now) / 1000);
      return {
        publishOk: false,
        skippedBackoff: true,
        statusCode: this.lastPublishStatus?.statusCode || 429,
        retryAfterSec: remainingSec,
        error: `Backing off for ${remainingSec}s`,
      };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const resp = await this._fetch(`${RELAY_BASE}/${this.channel}`, {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });

      if (!resp || !resp.ok) {
        const statusCode = resp?.status ?? 0;
        const retryHeader = resp?.headers?.get ? resp.headers.get('retry-after') : null;
        const retryAfterSec = parseRetryAfterSec(retryHeader);
        this._consecutiveFailures += 1;
        const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._consecutiveFailures - 1));
        const backoffMs = retryAfterSec ? Math.max(retryAfterSec * 1000, BASE_BACKOFF_MS) : expDelayMs;
        this._backoffUntil = this._now() + backoffMs;
        const effectiveRetrySec = Math.ceil(backoffMs / 1000);
        const errMsg = statusCode === 429
          ? `Global relay rate-limited (HTTP 429); retrying in ${effectiveRetrySec}s`
          : `Global relay publish failed (HTTP ${statusCode || 'network'})`;
        return this._setPublishStatus({
          publishOk: false,
          statusCode,
          retryAfterSec: effectiveRetrySec,
          privateIpBlocked: false,
          error: errMsg,
        });
      }

      this._consecutiveFailures = 0;
      this._backoffUntil = 0;
      if (isBeacon) {
        return this._setPublishStatus({
          publishOk: true,
          statusCode: resp.status,
          retryAfterSec: null,
          privateIpBlocked: false,
          error: null,
        });
      }
      return { publishOk: true, statusCode: resp.status, retryAfterSec: null, error: null };
    } catch (err) {
      this._consecutiveFailures += 1;
      const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._consecutiveFailures - 1));
      this._backoffUntil = this._now() + expDelayMs;
      const effectiveRetrySec = Math.ceil(expDelayMs / 1000);
      return this._setPublishStatus({
        publishOk: false,
        statusCode: 0,
        retryAfterSec: effectiveRetrySec,
        privateIpBlocked: false,
        error: err?.message || 'Global relay network error',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  requestDiscover() {
    return this._publish({ type: 'discover', ts: this._now() }, { isBeacon: false });
  }

  _publishBeacon() {
    if (!this.getLobbySummaryFn) return null;
    const summary = this.getLobbySummaryFn();
    if (!summary) return null;

    // Block private/link-local/loopback IPs on public global beacons unless relayMode is active
    const isPublicMode = summary.hostMode === 'public';
    const usingRelayMode = Boolean(summary.relayMode || summary.upnpOk === false);
    if (isPublicMode && !usingRelayMode && isPrivateOrNonPublicIp(summary.hostIp)) {
      return this._setPublishStatus({
        publishOk: false,
        statusCode: null,
        retryAfterSec: null,
        privateIpBlocked: true,
        error: `Private/local IP (${summary.hostIp || 'unknown'}) cannot be listed on the public Global Browser — refresh your Public IP or switch to Local LAN mode.`,
      });
    }

    this.lastAnnouncedId = summary.id;
    return this._publish({ type: 'lobby_beacon', ...summary }, { isBeacon: true });
  }

  advertise(getLobbySummaryFn) {
    this.stopAdvertising();
    this.getLobbySummaryFn = getLobbySummaryFn;
    this._consecutiveFailures = 0;
    this._backoffUntil = 0;
    this._publishBeacon();
    this.heartbeatTimer = setInterval(() => this._publishBeacon(), HEARTBEAT_INTERVAL_MS);
  }

  async stopAdvertising(lobbyId) {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const idToClose = lobbyId || this.lastAnnouncedId;
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this.lastPublishStatus = null;

    if (idToClose) {
      await this._publish({ type: 'lobby_closed', id: idToClose }, { isBeacon: false });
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

module.exports = {
  GlobalRelay,
  DEFAULT_CHANNEL,
  HEARTBEAT_INTERVAL_MS,
  LOBBY_TTL_MS,
  DISCOVER_REPLY_COOLDOWN_MS,
  isValidIpv4,
  isPrivateOrNonPublicIp,
  isValidPort,
  parseRetryAfterSec,
  validateIncomingBeacon,
};
