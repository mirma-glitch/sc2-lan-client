// SC2 LAN Client — Self-Hosted Cloudflare Worker Relay
// Free-tier compatible: SQLite-backed Durable Objects + WebSocket Hibernation API.
// Zero external runtime dependencies.

const SERVICE_NAME = 'sc2-lan-relay';
const SERVICE_VERSION = 1;

const LOBBY_TTL_MS = 120_000;
const MAX_ACTIVE_LOBBIES = 200;
const MAX_LOBBY_BODY_BYTES = 8_192;

const MAX_WS_MESSAGE_BYTES = 65_536;

const TURN_API_BASE = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const TURN_API_TIMEOUT_MS = 5_000;
const TURN_TTL_SECONDS = 3_600;
const TURN_PEER_WINDOW_MS = 10 * 60 * 1000;
const TURN_MAX_PER_PEER = 2;
const TURN_ROOM_WINDOW_MS = 60 * 60 * 1000;
const TURN_MAX_PER_ROOM = 10;

const ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const ROOM_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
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
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  return false;
}

function isValidPort(port) {
  const n = typeof port === 'number' ? port : Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function generateToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearerToken(request) {
  const auth = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  const m = /^Bearer\s+([a-zA-Z0-9._-]+)$/i.exec(auth.trim());
  return m ? m[1] : null;
}

function validateLobbyPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload must be a JSON object.' };
  }

  const rawId = typeof raw.id === 'string' ? raw.id.trim() : (typeof raw.lobbyId === 'string' ? raw.lobbyId.trim() : '');
  if (!rawId || !ID_RE.test(rawId)) {
    return { error: 'Invalid lobby id (1-32 alphanumeric, _, -).' };
  }

  if (!isValidIpv4(raw.hostIp)) {
    return { error: 'Invalid hostIp (must be valid IPv4).' };
  }
  const hostIp = raw.hostIp.trim();

  const lobbyPort = typeof raw.lobbyPort === 'number' ? raw.lobbyPort : parseInt(String(raw.lobbyPort), 10);
  if (!isValidPort(lobbyPort)) {
    return { error: 'Invalid lobbyPort (must be 1-65535).' };
  }

  const hostMode = raw.hostMode === 'lan' ? 'lan' : 'public';
  const upnpOk = raw.upnpOk === true ? true : raw.upnpOk === false ? false : null;
  const relayMode = Boolean(raw.relayMode || upnpOk === false);

  if (hostMode === 'public' && !relayMode && isPrivateOrNonPublicIp(hostIp)) {
    return {
      error: `Private/loopback hostIp (${hostIp}) is not allowed in public mode unless relayMode is active.`,
    };
  }

  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > 64)) {
    return { error: 'Lobby name must be a string up to 64 characters.' };
  }
  if (raw.hostName !== undefined && (typeof raw.hostName !== 'string' || raw.hostName.length > 32)) {
    return { error: 'hostName must be a string up to 32 characters.' };
  }
  if (raw.mapName !== undefined && (typeof raw.mapName !== 'string' || raw.mapName.length > 64)) {
    return { error: 'mapName must be a string up to 64 characters.' };
  }
  if (raw.sc2Version !== undefined && (typeof raw.sc2Version !== 'string' || raw.sc2Version.length > 24)) {
    return { error: 'sc2Version must be a string up to 24 characters.' };
  }
  if (raw.region !== undefined && (typeof raw.region !== 'string' || raw.region.length > 16)) {
    return { error: 'region must be a string up to 16 characters.' };
  }
  if (raw.status !== undefined && (typeof raw.status !== 'string' || raw.status.length > 16)) {
    return { error: 'status must be a string up to 16 characters.' };
  }
  if (raw.observerInterfaceName !== undefined && (typeof raw.observerInterfaceName !== 'string' || raw.observerInterfaceName.length > 64)) {
    return { error: 'observerInterfaceName must be a string up to 64 characters.' };
  }

  const playerCount = raw.playerCount === undefined ? 1 : parseInt(String(raw.playerCount), 10);
  const maxPlayers = raw.maxPlayers === undefined ? 2 : parseInt(String(raw.maxPlayers), 10);
  const spectatorCount = raw.spectatorCount === undefined ? 0 : parseInt(String(raw.spectatorCount), 10);

  if (!Number.isInteger(playerCount) || playerCount < 0 || playerCount > 16) {
    return { error: 'playerCount must be an integer between 0 and 16.' };
  }
  if (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 8) {
    return { error: 'maxPlayers must be an integer between 1 and 8.' };
  }
  if (!Number.isInteger(spectatorCount) || spectatorCount < 0 || spectatorCount > 16) {
    return { error: 'spectatorCount must be an integer between 0 and 16.' };
  }

  const lobby = {
    id: rawId,
    name: String(raw.name || 'SC2 Lobby').trim().slice(0, 64) || 'SC2 Lobby',
    hostName: String(raw.hostName || 'Host').trim().slice(0, 32) || 'Host',
    hostIp,
    lobbyPort,
    mapName: String(raw.mapName || 'Unknown').trim().slice(0, 64) || 'Unknown',
    observerInterfaceName: String(raw.observerInterfaceName || '').trim().slice(0, 64),
    hasPassword: raw.hasPassword === true,
    playerCount,
    maxPlayers,
    spectatorCount,
    sc2Version: String(raw.sc2Version || '').trim().slice(0, 24),
    region: String(raw.region || 'Global').trim().slice(0, 16) || 'Global',
    status: String(raw.status || 'waiting').trim().slice(0, 16) || 'waiting',
    upnpOk,
    relayMode,
    source: 'global',
  };

  return { lobby };
}

/**
 * Singleton Durable Object ("global") managing the live Global Lobby Browser.
 * Backed by SQLite storage + WebSocket Hibernation API.
 */
export class LobbyDirectoryDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS lobbies (
        id TEXT PRIMARY KEY,
        host_token TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lobbies_expires ON lobbies(expires_at);
    `);
  }

  _pruneExpired(now = Date.now()) {
    const expired = this.ctx.storage.sql
      .exec('SELECT id FROM lobbies WHERE expires_at <= ?', now)
      .toArray();
    if (!expired.length) return [];
    this.ctx.storage.sql.exec('DELETE FROM lobbies WHERE expires_at <= ?', now);
    const removedIds = expired.map((r) => r.id);
    for (const lobbyId of removedIds) {
      this._broadcast({ type: 'lobby_removed', lobbyId });
    }
    return removedIds;
  }

  async _scheduleNextAlarm() {
    const rows = this.ctx.storage.sql
      .exec('SELECT MIN(expires_at) AS next_exp FROM lobbies')
      .toArray();
    const nextExp = rows[0]?.next_exp;
    if (typeof nextExp === 'number' && Number.isFinite(nextExp)) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, nextExp));
    }
  }

  _listActiveLobbies(now = Date.now()) {
    this._pruneExpired(now);
    const rows = this.ctx.storage.sql
      .exec('SELECT payload, updated_at, expires_at FROM lobbies WHERE expires_at > ? ORDER BY updated_at DESC', now)
      .toArray();
    const lobbies = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        lobbies.push({ ...parsed, lastSeen: row.updated_at, expiresAt: row.expires_at });
      } catch {
        // ignore corrupted row
      }
    }
    return lobbies;
  }

  _broadcast(msg) {
    const raw = JSON.stringify(msg);
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      try {
        ws.send(raw);
      } catch {
        try { ws.close(1011, 'Send failed'); } catch { /* ignore */ }
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === 'GET' && pathname === '/ws/directory') {
      const upgrade = request.headers.get('Upgrade') || request.headers.get('upgrade') || '';
      if (upgrade.toLowerCase() !== 'websocket') {
        return jsonResponse({ ok: false, error: 'Expected WebSocket upgrade.' }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['directory']);
      const lobbies = this._listActiveLobbies();
      server.send(JSON.stringify({ type: 'snapshot', lobbies }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === 'GET' && pathname === '/api/lobbies') {
      const lobbies = this._listActiveLobbies();
      return jsonResponse({ ok: true, lobbies });
    }

    if (request.method === 'POST' && pathname === '/api/lobbies') {
      const contentLen = parseInt(request.headers.get('Content-Length') || '0', 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_LOBBY_BODY_BYTES) {
        return jsonResponse({ ok: false, error: 'Request body too large.' }, 413);
      }
      const text = await request.text();
      if (text.length > MAX_LOBBY_BODY_BYTES) {
        return jsonResponse({ ok: false, error: 'Request body too large.' }, 413);
      }
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
      }

      const { lobby, error } = validateLobbyPayload(body);
      if (error) {
        return jsonResponse({ ok: false, error }, 400);
      }

      const now = Date.now();
      this._pruneExpired(now);

      const existing = this.ctx.storage.sql
        .exec('SELECT host_token FROM lobbies WHERE id = ?', lobby.id)
        .toArray();

      const providedToken = extractBearerToken(request) || (typeof body.hostToken === 'string' ? body.hostToken.trim() : null);
      let hostToken;

      if (existing.length > 0) {
        const storedToken = existing[0].host_token;
        if (!providedToken || !constantTimeEqual(providedToken, storedToken)) {
          return jsonResponse({ ok: false, error: 'Invalid or missing hostToken for existing lobby.' }, 403);
        }
        hostToken = storedToken;
      } else {
        const countRows = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM lobbies').toArray();
        const activeCount = Number(countRows[0]?.c || 0);
        if (activeCount >= MAX_ACTIVE_LOBBIES) {
          return jsonResponse({ ok: false, error: `Directory full (max ${MAX_ACTIVE_LOBBIES} active lobbies).` }, 429);
        }
        hostToken = generateToken();
      }

      const expiresAt = now + LOBBY_TTL_MS;
      const storedPayload = JSON.stringify(lobby);
      this.ctx.storage.sql.exec(
        `INSERT INTO lobbies (id, host_token, payload, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           payload = excluded.payload,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
        lobby.id,
        hostToken,
        storedPayload,
        now,
        expiresAt
      );

      await this._scheduleNextAlarm();
      const publicLobby = { ...lobby, lastSeen: now, expiresAt };
      this._broadcast({ type: 'lobby_upsert', lobby: publicLobby });

      return jsonResponse({
        ok: true,
        lobbyId: lobby.id,
        hostToken,
        expiresAt,
      });
    }

    if (request.method === 'DELETE' && pathname.startsWith('/api/lobbies/')) {
      const lobbyId = decodeURIComponent(pathname.slice('/api/lobbies/'.length)).trim();
      if (!ID_RE.test(lobbyId)) {
        return jsonResponse({ ok: false, error: 'Invalid lobbyId.' }, 400);
      }

      const token = extractBearerToken(request);
      if (!token) {
        return jsonResponse({ ok: false, error: 'Authorization: Bearer <hostToken> required.' }, 401);
      }

      const existing = this.ctx.storage.sql
        .exec('SELECT host_token FROM lobbies WHERE id = ?', lobbyId)
        .toArray();
      if (!existing.length) {
        return jsonResponse({ ok: false, error: 'Lobby not found.' }, 404);
      }

      if (!constantTimeEqual(token, existing[0].host_token)) {
        return jsonResponse({ ok: false, error: 'Invalid hostToken.' }, 403);
      }

      this.ctx.storage.sql.exec('DELETE FROM lobbies WHERE id = ?', lobbyId);
      this._broadcast({ type: 'lobby_removed', lobbyId });
      await this._scheduleNextAlarm();
      return jsonResponse({ ok: true, lobbyId });
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    if (message === 'ping') {
      try { ws.send('pong'); } catch { /* ignore */ }
      return;
    }
    try {
      const msg = JSON.parse(message);
      if (msg && msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts ?? Date.now() }));
      }
    } catch {
      // ignore malformed messages from directory viewers
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* ignore */ }
  }

  async webSocketError(ws) {
    try { ws.close(); } catch { /* ignore */ }
  }

  async alarm() {
    this._pruneExpired(Date.now());
    await this._scheduleNextAlarm();
  }
}

/**
 * Per-room Durable Object keyed by roomId.
 * Provides instant WebSocket Hibernation signaling between NAT-bound Host and Peers, and mints
 * short-lived TURN credentials for sockets connected to the room.
 * Stores nothing: no SQLite rows and no alarms.
 */
export class RelayRoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // TURN requests of the last hour, as { peer, at }. Hibernation clears memory, so every socket's
    // attachment carries a copy (at most 10 short entries), which costs no storage rows.
    this._turnMints = [];
    for (const ws of this.ctx.getWebSockets()) {
      const mints = this._getSocketMeta(ws)?.mints;
      if (Array.isArray(mints) && mints.length > this._turnMints.length) this._turnMints = mints;
    }
  }

  _getSocketMeta(ws) {
    try {
      const meta = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
      if (meta && meta.role) return meta;
    } catch {
      // fallback below
    }
    return null;
  }

  _sendJson(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      try { ws.close(1011, 'Send failed'); } catch { /* ignore */ }
    }
  }

  _turnConfigured() {
    const { TURN_DISABLED, TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
    // A var set as a TOML boolean arrives as true, not 'true'.
    if (String(TURN_DISABLED).trim().toLowerCase() === 'true') return false;
    return Boolean(TURN_KEY_ID && TURN_KEY_API_TOKEN);
  }

  /** Counts the request against both limits, or returns false if one is used up. */
  _takeTurnMint(peerId, now = Date.now()) {
    this._turnMints = this._turnMints.filter((m) => now - m.at < TURN_ROOM_WINDOW_MS);
    if (this._turnMints.length >= TURN_MAX_PER_ROOM) return false;
    const byPeer = this._turnMints.filter((m) => m.peer === peerId && now - m.at < TURN_PEER_WINDOW_MS);
    if (byPeer.length >= TURN_MAX_PER_PEER) return false;

    this._turnMints.push({ peer: peerId, at: now });
    for (const ws of this.ctx.getWebSockets()) {
      const meta = this._getSocketMeta(ws);
      if (meta) ws.serializeAttachment({ ...meta, mints: this._turnMints });
    }
    return true;
  }

  /**
   * Answers only the socket that asked. Replies have no `from`: every message forwarded from another
   * member has one, so nobody in the room can forge them.
   */
  async _handleTurnRequest(ws, meta) {
    const unavailable = (reason) => this._sendJson(ws, { type: 'turn_unavailable', to: meta.peerId, reason });

    if (!this._turnConfigured()) return unavailable('disabled');
    if (!this.ctx.getWebSockets('role:host').length) return unavailable('no_host');
    // Counted before the call, so that parallel and failed requests use up the limit too.
    if (!this._takeTurnMint(meta.peerId)) return unavailable('rate_limited');

    let iceServers;
    try {
      const resp = await fetch(`${TURN_API_BASE}/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ttl: TURN_TTL_SECONDS,
          customIdentifier: String(meta.room || '').slice(0, 64),
        }),
        signal: AbortSignal.timeout(TURN_API_TIMEOUT_MS),
      });
      if (resp.ok) iceServers = (await resp.json())?.iceServers;
    } catch {
      // answered below
    }
    if (!Array.isArray(iceServers) || !iceServers.some((s) => s?.username && s?.credential)) {
      return unavailable('error');
    }
    return this._sendJson(ws, { type: 'turn_credentials', to: meta.peerId, ttl: TURN_TTL_SECONDS, iceServers });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // WebSocket room signaling: GET /ws/room/:roomId?role=host|peer&peerId=...
    if (request.method === 'GET' && pathname.startsWith('/ws/room/')) {
      const upgrade = request.headers.get('Upgrade') || request.headers.get('upgrade') || '';
      if (upgrade.toLowerCase() !== 'websocket') {
        return jsonResponse({ ok: false, error: 'Expected WebSocket upgrade.' }, 426);
      }

      const room = decodeURIComponent(pathname.slice('/ws/room/'.length)).trim();
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'peer';
      const peerId = role === 'host'
        ? 'host'
        : String(url.searchParams.get('peerId') || '').trim();

      if (role === 'peer' && !ID_RE.test(peerId)) {
        return jsonResponse({ ok: false, error: 'Valid peerId query parameter required for peer role.' }, 400);
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      if (role === 'host') {
        // Replace any stale host socket on reconnect
        for (const oldHost of this.ctx.getWebSockets('role:host')) {
          try { oldHost.close(1000, 'Host reconnected'); } catch { /* ignore */ }
        }
        this.ctx.acceptWebSocket(server, ['role:host']);
      } else {
        for (const oldPeer of this.ctx.getWebSockets(`peer:${peerId}`)) {
          try { oldPeer.close(1000, 'Peer reconnected'); } catch { /* ignore */ }
        }
        this.ctx.acceptWebSocket(server, ['role:peer', `peer:${peerId}`]);
      }
      server.serializeAttachment({ role, peerId, room, mints: this._turnMints });

      return new Response(null, { status: 101, webSocket: client });
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_WS_MESSAGE_BYTES) return;
    if (message === 'ping') {
      try { ws.send('pong'); } catch { /* ignore */ }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const meta = this._getSocketMeta(ws);
    if (!meta) return;

    if (msg.type === 'request_turn_credentials') {
      await this._handleTurnRequest(ws, meta);
      return;
    }

    // Forward every other field unchanged. Clients rely on `left: true` to tell a deliberate leave
    // from the plain 'bye' that webSocketClose sends for any closed socket.
    if (meta.role === 'host') {
      const target = msg.to;
      if (target === 'all' || target === '*') {
        for (const peerWs of this.ctx.getWebSockets('role:peer')) {
          const peerMeta = this._getSocketMeta(peerWs);
          this._sendJson(peerWs, { ...msg, from: 'host', to: peerMeta?.peerId || 'peer' });
        }
      } else if (typeof target === 'string' && ID_RE.test(target)) {
        for (const peerWs of this.ctx.getWebSockets(`peer:${target}`)) {
          this._sendJson(peerWs, { ...msg, from: 'host', to: target });
        }
      }
      return;
    }

    if (meta.role === 'peer') {
      const hostSockets = this.ctx.getWebSockets('role:host');
      const forward = { ...msg, from: meta.peerId, to: 'host' };
      for (const hostWs of hostSockets) {
        this._sendJson(hostWs, forward);
      }
    }
  }

  async webSocketClose(ws) {
    const meta = this._getSocketMeta(ws);
    if (meta?.role === 'peer' && meta.peerId) {
      for (const hostWs of this.ctx.getWebSockets('role:host')) {
        this._sendJson(hostWs, { from: meta.peerId, to: 'host', type: 'bye' });
      }
    } else if (meta?.role === 'host') {
      for (const peerWs of this.ctx.getWebSockets('role:peer')) {
        const peerMeta = this._getSocketMeta(peerWs);
        this._sendJson(peerWs, { from: 'host', to: peerMeta?.peerId || 'peer', type: 'bye' });
      }
    }
    try { ws.close(); } catch { /* ignore */ }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  /**
   * This class sets no alarms. Rooms from before Phase 4e may still have one pending, and their old
   * file tables; deleteAll() clears both (compatibility date 2026-02-24 or later).
   */
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === 'GET' && pathname === '/health') {
      return jsonResponse({ ok: true, service: SERVICE_NAME, version: SERVICE_VERSION });
    }

    if (
      pathname === '/api/lobbies' ||
      pathname.startsWith('/api/lobbies/') ||
      pathname === '/ws/directory'
    ) {
      const id = env.LOBBY_DIRECTORY.idFromName('global');
      const stub = env.LOBBY_DIRECTORY.get(id);
      return stub.fetch(request);
    }

    const wsRoomMatch = /^\/ws\/room\/([^/]+)$/.exec(pathname);
    if (wsRoomMatch) {
      const roomId = decodeURIComponent(wsRoomMatch[1]).trim();
      if (!ROOM_ID_RE.test(roomId)) {
        return jsonResponse({ ok: false, error: 'Invalid roomId.' }, 400);
      }
      const id = env.RELAY_ROOM.idFromName(roomId);
      const stub = env.RELAY_ROOM.get(id);
      return stub.fetch(request);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  },
};

export {
  LOBBY_TTL_MS,
  MAX_ACTIVE_LOBBIES,
  isValidIpv4,
  isPrivateOrNonPublicIp,
  isValidPort,
  validateLobbyPayload,
};
