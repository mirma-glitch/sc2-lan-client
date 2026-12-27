'use strict';

const { EventEmitter } = require('events');

const DEFAULT_CHANNEL = 'sc2lan_global_lobby_bus_v1_98745';
const RELAY_BASE = 'https://ntfy.sh';
const RELAY_WS_BASE = 'wss://ntfy.sh';
const HEARTBEAT_INTERVAL_MS = 30000;
const CF_HEARTBEAT_INTERVAL_MS = 45000;
const LOBBY_TTL_MS = 90000;
const CF_LOBBY_TTL_MS = 120000;
const DISCOVER_REPLY_COOLDOWN_MS = 15000;
const BASE_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 120000;

function normalizeRelayUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return '';
  return trimmed;
}

function toWsBaseUrl(httpUrl) {
  return httpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
}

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
 * Global Lobby Browser bus.
 * - Primary: Self-hosted Cloudflare Worker Relay (`relayUrl` configured) using
 *   WebSocket Hibernation push (`/ws/directory`) + authenticated `POST/DELETE /api/lobbies`.
 * - Fallback: Built-in `ntfy.sh` beacon bus when `relayUrl` is empty.
 */
class GlobalRelay extends EventEmitter {
  constructor(channel = DEFAULT_CHANNEL, { relayUrl = '', fetchImpl = null, wsFactory = null, nowFn = Date.now } = {}) {
    super();
    this.channel = channel || DEFAULT_CHANNEL;
    this.relayUrl = normalizeRelayUrl(relayUrl);
    this._fetch = fetchImpl || ((...args) => fetch(...args));
    this._wsFactory = wsFactory || ((url) => new WebSocket(url));
    this._now = nowFn;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.paused = false;
    this._publishing = null; // the beacon under way
    this._removal = null; // the unlisting under way
    this.lobbies = new Map();
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this.lastDiscoverReplyAt = 0;
    this._initialDiscoverSent = false;

    // Cloudflare authenticated host token (per active hosted lobby)
    this._hostToken = null;
    this._hostTokenLobbyId = null;

    // Publish backoff & status tracking
    this._consecutiveFailures = 0;
    this._backoffUntil = 0;
    this.lastPublishStatus = null; // { publishOk, provider, statusCode, retryAfterSec, privateIpBlocked, error, ts }

    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this.reconnectTimer = null;
  }

  get provider() {
    return this.relayUrl ? 'cloudflare' : 'ntfy';
  }

  setRelayUrl(newUrl) {
    const normalized = normalizeRelayUrl(newUrl);
    if (normalized === this.relayUrl) return;

    const wasAdvertising = this.getLobbySummaryFn;
    const prevLobbyId = this.lastAnnouncedId;
    if (wasAdvertising) {
      this.stopAdvertising(prevLobbyId).catch(() => {});
    }

    this.relayUrl = normalized;
    this._hostToken = null;
    this._hostTokenLobbyId = null;
    this._consecutiveFailures = 0;
    this._backoffUntil = 0;
    this._initialDiscoverSent = false;
    this.lobbies.clear();
    this.emit('update', this.getLobbies());

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      this.connected = false;
      try { oldWs.close(); } catch { /* ignore */ }
    }

    if (!this.stopped && (this.pruneTimer || wasAdvertising)) { // not in LAN mode, where start() was never called
      this._connect();
      if (wasAdvertising) {
        this.advertise(wasAdvertising);
      }
    }
  }

  /** While paused (during a match) a lost connection to the list is not opened again. */
  setPaused(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused && !this.stopped && !this.ws && this.pruneTimer) this._connect();
  }

  start() {
    this.stopped = false;
    this._connect();

    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = setInterval(() => {
      const now = this._now();
      const ttl = this.relayUrl ? CF_LOBBY_TTL_MS : LOBBY_TTL_MS;
      let changed = false;
      for (const [id, lobby] of this.lobbies) {
        if (now - lobby.lastSeen > ttl) {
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
    clearTimeout(this.reconnectTimer);
    if (this.stopped || this.paused) return;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    const wsUrl = this.relayUrl
      ? `${toWsBaseUrl(this.relayUrl)}/ws/directory`
      : `${RELAY_WS_BASE}/${this.channel}/ws`;

    let ws;
    try {
      ws = this._wsFactory(wsUrl);
    } catch {
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this._connect(), 3000);
      }
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.emit('status', { connected: true, provider: this.provider });
      if (!this.relayUrl && !this._initialDiscoverSent) {
        // ntfy.sh fallback: send discover ONLY on initial connect
        this._initialDiscoverSent = true;
        this.requestDiscover();
      }
      if (this.getLobbySummaryFn) {
        this._publishBeacon();
      }
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      if (this.relayUrl) {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this._handleCloudflareMessage(msg);
        return;
      }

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
        this.emit('status', { connected: false, provider: this.provider });
        if (!this.stopped) {
          this.reconnectTimer = setTimeout(() => this._connect(), 3000);
        }
      }
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect
    });
  }

  _handleCloudflareMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'snapshot' && Array.isArray(msg.lobbies)) {
      this.lobbies.clear();
      const now = this._now();
      for (const raw of msg.lobbies) {
        const validated = validateIncomingBeacon(raw);
        if (validated) {
          validated.lastSeen = typeof raw.lastSeen === 'number' ? raw.lastSeen : now;
          this.lobbies.set(validated.id, validated);
        }
      }
      this.emit('update', this.getLobbies());
      return;
    }

    if (msg.type === 'lobby_upsert' && msg.lobby) {
      const validated = validateIncomingBeacon(msg.lobby);
      if (!validated) return;
      validated.lastSeen = this._now();
      this.lobbies.set(validated.id, validated);
      this.emit('update', this.getLobbies());
      return;
    }

    if (msg.type === 'lobby_removed' && typeof msg.lobbyId === 'string') {
      if (this.lobbies.delete(msg.lobbyId)) {
        this.emit('update', this.getLobbies());
      }
    }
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
    this.lastPublishStatus = { provider: this.provider, ...statusObj, ts: this._now() };
    this.emit('publish_status', this.lastPublishStatus);
    return this.lastPublishStatus;
  }

  async _publishCloudflareLobby(summary) {
    const now = this._now();
    if (now < this._backoffUntil) {
      const remainingSec = Math.ceil((this._backoffUntil - now) / 1000);
      return {
        publishOk: false,
        provider: 'cloudflare',
        skippedBackoff: true,
        statusCode: this.lastPublishStatus?.statusCode || 429,
        retryAfterSec: remainingSec,
        error: `Backing off for ${remainingSec}s`,
      };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const headers = { 'Content-Type': 'application/json' };
    const body = { ...summary };
    if (this._hostToken && this._hostTokenLobbyId === summary.id) {
      headers.Authorization = `Bearer ${this._hostToken}`;
      body.hostToken = this._hostToken;
    }

    try {
      const resp = await this._fetch(`${this.relayUrl}/api/lobbies`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });

      let json = null;
      try {
        json = resp?.json ? await resp.json() : null;
      } catch {
        json = null;
      }

      if (!resp || !resp.ok) {
        const statusCode = resp?.status ?? 0;
        const retryHeader = resp?.headers?.get ? resp.headers.get('retry-after') : null;
        const retryAfterSec = parseRetryAfterSec(retryHeader);
        this._consecutiveFailures += 1;
        const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._consecutiveFailures - 1));
        const backoffMs = retryAfterSec ? Math.max(retryAfterSec * 1000, BASE_BACKOFF_MS) : expDelayMs;
        this._backoffUntil = this._now() + backoffMs;
        const effectiveRetrySec = Math.ceil(backoffMs / 1000);
        const errMsg = json?.error || `Cloudflare relay publish failed (HTTP ${statusCode || 'network'})`;
        return this._setPublishStatus({
          publishOk: false,
          provider: 'cloudflare',
          statusCode,
          retryAfterSec: effectiveRetrySec,
          privateIpBlocked: false,
          error: errMsg,
        });
      }

      this._consecutiveFailures = 0;
      this._backoffUntil = 0;
      if (json?.hostToken) {
        this._hostToken = json.hostToken;
        this._hostTokenLobbyId = summary.id;
      }
      return this._setPublishStatus({
        publishOk: true,
        provider: 'cloudflare',
        statusCode: resp.status,
        retryAfterSec: null,
        privateIpBlocked: false,
        error: null,
      });
    } catch (err) {
      this._consecutiveFailures += 1;
      const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._consecutiveFailures - 1));
      this._backoffUntil = this._now() + expDelayMs;
      const effectiveRetrySec = Math.ceil(expDelayMs / 1000);
      return this._setPublishStatus({
        publishOk: false,
        provider: 'cloudflare',
        statusCode: 0,
        retryAfterSec: effectiveRetrySec,
        privateIpBlocked: false,
        error: err?.message || 'Cloudflare relay network error',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async _deleteCloudflareLobby(lobbyId, token) {
    if (!this.relayUrl || !lobbyId || !token) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const resp = await this._fetch(`${this.relayUrl}/api/lobbies/${encodeURIComponent(lobbyId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl.signal,
      });
      return Boolean(resp && resp.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async _publish(payload, { isBeacon = false } = {}) {
    const now = this._now();
    if (now < this._backoffUntil) {
      const remainingSec = Math.ceil((this._backoffUntil - now) / 1000);
      return {
        publishOk: false,
        provider: 'ntfy',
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
          provider: 'ntfy',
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
          provider: 'ntfy',
          statusCode: resp.status,
          retryAfterSec: null,
          privateIpBlocked: false,
          error: null,
        });
      }
      return { publishOk: true, provider: 'ntfy', statusCode: resp.status, retryAfterSec: null, error: null };
    } catch (err) {
      this._consecutiveFailures += 1;
      const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._consecutiveFailures - 1));
      this._backoffUntil = this._now() + expDelayMs;
      const effectiveRetrySec = Math.ceil(expDelayMs / 1000);
      return this._setPublishStatus({
        publishOk: false,
        provider: 'ntfy',
        statusCode: 0,
        retryAfterSec: effectiveRetrySec,
        privateIpBlocked: false,
        error: err?.message || 'Global relay network error',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async requestDiscover() {
    if (this.relayUrl) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const resp = await this._fetch(`${this.relayUrl}/api/lobbies`, { signal: ctrl.signal });
        if (resp && resp.ok) {
          const json = await resp.json();
          if (Array.isArray(json?.lobbies)) {
            this._handleCloudflareMessage({ type: 'snapshot', lobbies: json.lobbies });
          }
          return { publishOk: true, provider: 'cloudflare', statusCode: resp.status };
        }
        return { publishOk: false, provider: 'cloudflare', statusCode: resp?.status ?? 0 };
      } catch (err) {
        return { publishOk: false, provider: 'cloudflare', statusCode: 0, error: err?.message };
      } finally {
        clearTimeout(timer);
      }
    }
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
    const publishing = this.relayUrl
      ? this._publishCloudflareLobby(summary)
      : this._publish({ type: 'lobby_beacon', ...summary }, { isBeacon: true });
    this._publishing = publishing;
    publishing.finally(() => { if (this._publishing === publishing) this._publishing = null; });
    return publishing;
  }

  advertise(getLobbySummaryFn) {
    this.stopAdvertising();
    this.getLobbySummaryFn = getLobbySummaryFn;
    this._consecutiveFailures = 0;
    this._backoffUntil = 0;
    const first = () => { if (this.getLobbySummaryFn === getLobbySummaryFn) this._publishBeacon(); };
    if (this._removal) this._removal.then(first); // else the removal could take the new entry away
    else first();
    const interval = this.relayUrl ? CF_HEARTBEAT_INTERVAL_MS : HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => this._publishBeacon(), interval);
  }

  /** Resolves when the lobby is off the list, also if an earlier call is still taking it off. */
  async stopAdvertising(lobbyId) {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const idToClose = lobbyId || this.lastAnnouncedId;
    const tokenToUse = this._hostTokenLobbyId === idToClose ? this._hostToken : null;
    this.getLobbySummaryFn = null;
    this.lastAnnouncedId = null;
    this._hostToken = null;
    this._hostTokenLobbyId = null;
    this.lastPublishStatus = null;

    if (idToClose) {
      const removal = this._unlist(idToClose, tokenToUse, this._publishing).finally(() => {
        if (this._removal === removal) this._removal = null;
      });
      this._removal = removal;
    }
    await this._removal;
  }

  /** A beacon still under way must arrive first, and only its answer has the token of a new entry. */
  async _unlist(lobbyId, token, publishing) {
    if (publishing) {
      await publishing;
      if (!token && this._hostTokenLobbyId === lobbyId) token = this._hostToken;
      this._hostToken = null;
      this._hostTokenLobbyId = null;
    }
    if (this.relayUrl) await this._deleteCloudflareLobby(lobbyId, token);
    else await this._publish({ type: 'lobby_closed', id: lobbyId }, { isBeacon: false });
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
    this.lobbies.clear();
    this._initialDiscoverSent = false;
  }
}

module.exports = {
  GlobalRelay,
  DEFAULT_CHANNEL,
  HEARTBEAT_INTERVAL_MS,
  CF_HEARTBEAT_INTERVAL_MS,
  LOBBY_TTL_MS,
  CF_LOBBY_TTL_MS,
  DISCOVER_REPLY_COOLDOWN_MS,
  normalizeRelayUrl,
  toWsBaseUrl,
  isValidIpv4,
  isPrivateOrNonPublicIp,
  isValidPort,
  parseRetryAfterSec,
  validateIncomingBeacon,
};
