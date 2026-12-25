'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const { SimpleWSServer } = require('../src/net/wsServer');
const {
  GlobalRelay,
  CF_HEARTBEAT_INTERVAL_MS,
  CF_LOBBY_TTL_MS,
  normalizeRelayUrl,
  toWsBaseUrl,
} = require('../src/net/globalRelay');
const {
  RelayLobbyHost,
  RelayLobbyClient,
} = require('../src/net/relayLobby');

/**
 * Lightweight Cloudflare Durable Object SQLite + WebSocket Hibernation harness
 * powered by Node.js v22 built-in `node:sqlite` (zero external dependencies).
 */
function createMockDOContext() {
  const db = new DatabaseSync(':memory:');
  const sockets = []; // { ws, tags: Set<string> }
  let scheduledAlarm = null;
  const storageCalls = []; // everything that touches storage

  const sql = {
    exec(query, ...params) {
      storageCalls.push(query);
      const trimmed = query.trim();
      const upper = trimmed.toUpperCase();
      if (upper.startsWith('SELECT')) {
        const stmt = db.prepare(trimmed);
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      if (params.length === 0 && trimmed.includes(';')) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };

  return {
    storageCalls,
    storage: {
      sql,
      async setAlarm(ts) {
        storageCalls.push('setAlarm');
        scheduledAlarm = ts;
      },
      async deleteAll() {
        storageCalls.push('deleteAll');
        for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
          db.exec(`DROP TABLE "${name}"`);
        }
        scheduledAlarm = null; // as with compatibility_date 2026-02-24 or later
      },
      getAlarm() {
        return scheduledAlarm;
      },
    },
    acceptWebSocket(ws, tags = []) {
      sockets.push({ ws, tags: new Set(tags) });
    },
    getWebSockets(tag) {
      const open = sockets.filter((s) => !s.ws._closed);
      if (!tag) return open.map((s) => s.ws);
      return open.filter((s) => s.tags.has(tag)).map((s) => s.ws);
    },
  };
}

function createMockWebSocketPair() {
  const makeSide = () => {
    const sent = [];
    let attachment = null;
    return {
      sent,
      _closed: false,
      send(data) {
        if (this._closed) throw new Error('Socket closed');
        sent.push(data);
      },
      close() {
        this._closed = true;
      },
      serializeAttachment(v) {
        attachment = JSON.parse(JSON.stringify(v));
      },
      deserializeAttachment() {
        return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
      },
    };
  };
  return { 0: makeSide(), 1: makeSide() };
}

async function loadWorkerModule() {
  const modPath = path.resolve(__dirname, '..', 'cloudflare-relay', 'src', 'index.js');
  return import(pathToFileURL(modPath).href);
}

test('Cloudflare Worker GET /health returns service metadata', async () => {
  const workerMod = await loadWorkerModule();
  const resp = await workerMod.default.fetch(new Request('https://relay.example.workers.dev/health'), {});
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.deepEqual(body, { ok: true, service: 'sc2-lan-relay', version: 1 });
});

test('LobbyDirectoryDO supports authenticated create/refresh/delete, private-IP rejection, WS push, and alarm pruning', async () => {
  const workerMod = await loadWorkerModule();
  const prevWebSocketPair = globalThis.WebSocketPair;
  globalThis.WebSocketPair = function MockPair() {
    return createMockWebSocketPair();
  };

  try {
    const ctx = createMockDOContext();
    const dirDO = new workerMod.LobbyDirectoryDO(ctx, {});

    // 1. Connect a directory viewer WebSocket via Hibernation API
    // Node's Response rejects status 101, so test acceptWebSocket directly via a stubbed Response or verify via ctx
    // Wait: we can intercept acceptWebSocket + verify snapshot sent on server socket!
    const viewerPair = createMockWebSocketPair();
    ctx.acceptWebSocket(viewerPair[1], ['directory']);

    // 2. Reject private IP in public mode without relayMode
    const badPrivResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'priv01',
        name: 'Private Lobby',
        hostName: 'Host',
        hostIp: '192.168.1.50',
        lobbyPort: 7780,
        hostMode: 'public',
        relayMode: false,
      }),
    }));
    assert.equal(badPrivResp.status, 400);

    // 3. Create valid public lobby -> returns hostToken & broadcasts lobby_upsert
    const createResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'pub01',
        name: '1v1 Acropolis',
        hostName: 'Raynor',
        hostIp: '203.0.113.10',
        lobbyPort: 7780,
        mapName: 'Acropolis LE',
        playerCount: 1,
        maxPlayers: 2,
        hostMode: 'public',
      }),
    }));
    assert.equal(createResp.status, 200);
    const created = await createResp.json();
    assert.equal(created.ok, true);
    assert.equal(created.lobbyId, 'pub01');
    assert.equal(typeof created.hostToken, 'string');
    assert.ok(created.hostToken.length >= 32);
    assert.ok(ctx.storage.getAlarm() > Date.now());

    // Viewer received lobby_upsert without hostToken leaked
    assert.equal(viewerPair[1].sent.length, 1);
    const upsertMsg = JSON.parse(viewerPair[1].sent[0]);
    assert.equal(upsertMsg.type, 'lobby_upsert');
    assert.equal(upsertMsg.lobby.id, 'pub01');
    assert.equal(upsertMsg.lobby.hostToken, undefined);

    // 4. Third-party spoof refresh without matching hostToken -> 403
    const spoofResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'pub01',
        name: 'Hijacked',
        hostName: 'Evil',
        hostIp: '203.0.113.10',
        lobbyPort: 7780,
        hostToken: 'wrong_token',
      }),
    }));
    assert.equal(spoofResp.status, 403);

    // 5. Authenticated refresh with matching hostToken -> 200
    const refreshResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${created.hostToken}`,
      },
      body: JSON.stringify({
        id: 'pub01',
        name: '1v1 Acropolis',
        hostName: 'Raynor',
        hostIp: '203.0.113.10',
        lobbyPort: 7780,
        mapName: 'Acropolis LE',
        playerCount: 2,
        maxPlayers: 2,
      }),
    }));
    assert.equal(refreshResp.status, 200);

    // 6. GET /api/lobbies returns updated lobby
    const listResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies'));
    const listJson = await listResp.json();
    assert.equal(listJson.lobbies.length, 1);
    assert.equal(listJson.lobbies[0].playerCount, 2);

    // 7. DELETE with wrong token -> 403, with right token -> 200 + broadcasts lobby_removed
    const badDelResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies/pub01', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer wrong_token' },
    }));
    assert.equal(badDelResp.status, 403);

    const delResp = await dirDO.fetch(new Request('https://relay.example/api/lobbies/pub01', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${created.hostToken}` },
    }));
    assert.equal(delResp.status, 200);
    const removedMsg = JSON.parse(viewerPair[1].sent[viewerPair[1].sent.length - 1]);
    assert.deepEqual(removedMsg, { type: 'lobby_removed', lobbyId: 'pub01' });

    // 8. Alarm prunes expired lobbies
    await dirDO.fetch(new Request('https://relay.example/api/lobbies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'exp01',
        hostIp: '203.0.113.10',
        lobbyPort: 7780,
      }),
    }));
    ctx.storage.sql.exec('UPDATE lobbies SET expires_at = ? WHERE id = ?', Date.now() - 1000, 'exp01');
    await dirDO.alarm();
    const afterAlarm = await (await dirDO.fetch(new Request('https://relay.example/api/lobbies'))).json();
    assert.equal(afterAlarm.lobbies.length, 0);
  } finally {
    globalThis.WebSocketPair = prevWebSocketPair;
  }
});

test('RelayRoomDO relays host <-> peer WebSocket JSON messages and reports closed sockets', async () => {
  const workerMod = await loadWorkerModule();
  const ctx = createMockDOContext();
  const roomDO = new workerMod.RelayRoomDO(ctx, {});

  // 1. Register hibernatable host and peer WebSockets
  const hostPair = createMockWebSocketPair();
  hostPair[1].serializeAttachment({ role: 'host', peerId: 'host' });
  ctx.acceptWebSocket(hostPair[1], ['role:host']);

  const peerPair = createMockWebSocketPair();
  peerPair[1].serializeAttachment({ role: 'peer', peerId: 'g_1234' });
  ctx.acceptWebSocket(peerPair[1], ['role:peer', 'peer:g_1234']);

  // Peer -> Host signaling message
  await roomDO.webSocketMessage(peerPair[1], JSON.stringify({ batch: [{ type: 'hello', name: 'Kerrigan' }] }));
  assert.equal(hostPair[1].sent.length, 1);
  const toHost = JSON.parse(hostPair[1].sent[0]);
  assert.equal(toHost.from, 'g_1234');
  assert.equal(toHost.to, 'host');
  assert.equal(toHost.batch[0].type, 'hello');

  // Host -> Peer signaling message (e.g. observer_path)
  await roomDO.webSocketMessage(hostPair[1], JSON.stringify({ to: 'g_1234', batch: [{ type: 'observer_path', token: 'ab' }] }));
  assert.equal(peerPair[1].sent.length, 1);
  const toPeer = JSON.parse(peerPair[1].sent[0]);
  assert.equal(toPeer.from, 'host');
  assert.equal(toPeer.to, 'g_1234');
  assert.equal(toPeer.batch[0].type, 'observer_path');

  // Peer close notifies host with 'bye'
  await roomDO.webSocketClose(peerPair[1]);
  const byeMsg = JSON.parse(hostPair[1].sent[hostPair[1].sent.length - 1]);
  assert.deepEqual(byeMsg, { from: 'g_1234', to: 'host', type: 'bye' });
});

const TURN_ENV = { TURN_KEY_ID: 'key1', TURN_KEY_API_TOKEN: 'secret1' };
const ICE_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'opaque.user', credential: 'pw' },
];

const AUTHORIZE_URL = 'https://directory.internal/internal/turn-mint';

/** The real LobbyDirectoryDO behind a namespace binding, as the Worker and the rooms see it. */
function makeDirectory(workerMod) {
  const ctx = createMockDOContext();
  const directory = {
    ctx,
    calls: 0,
    DO: new workerMod.LobbyDirectoryDO(ctx, {}),
    /** Hibernation or a restart: only the storage stays. */
    restart() { this.DO = new workerMod.LobbyDirectoryDO(ctx, {}); },
    async mint(ip) {
      const resp = await this.DO.fetch(new Request(AUTHORIZE_URL, { method: 'POST', body: JSON.stringify({ ip }) }));
      return resp.json();
    },
    binding: {
      idFromName: (name) => name,
      get(id) {
        assert.equal(id, 'global');
        return { fetch: (request) => { directory.calls++; return directory.DO.fetch(request); } };
      },
    },
  };
  return directory;
}

/**
 * A RelayRoomDO joined through its real /ws/room/ route, with the real directory and a fake Cloudflare
 * TURN API. Every member gets an address of its own unless `join` names one.
 */
async function withRoom(turnEnv, run, { room = 'room1', apiReply } = {}) {
  const workerMod = await loadWorkerModule();
  const directory = makeDirectory(workerMod);
  const env = { LOBBY_DIRECTORY: directory.binding, ...turnEnv };
  const addresses = new Map();
  const saved = { WebSocketPair: globalThis.WebSocketPair, Response: globalThis.Response, fetch: globalThis.fetch };
  const NodeResponse = globalThis.Response;
  let lastPair = null;
  globalThis.WebSocketPair = function MockPair() {
    lastPair = createMockWebSocketPair();
    return lastPair;
  };
  // Node's Response rejects status 101
  globalThis.Response = class extends NodeResponse {
    constructor(body, init) {
      if (init?.status === 101) return { status: 101, webSocket: init.webSocket };
      super(body, init);
    }
  };
  const apiCalls = [];
  globalThis.fetch = async (url, opts) => {
    apiCalls.push({ url, ...opts });
    return apiReply ? apiReply() : NodeResponse.json({ iceServers: ICE_SERVERS }, { status: 201 });
  };

  const ctx = createMockDOContext();
  const r = {
    ctx,
    apiCalls,
    directory,
    workerMod,
    roomDO: new workerMod.RelayRoomDO(ctx, env),
    /** Hibernation: memory is gone, sockets and their attachments stay. */
    hibernate() { this.roomDO = new workerMod.RelayRoomDO(ctx, env); },
    async join(query, ip) {
      if (!addresses.has(query)) addresses.set(query, `203.0.113.${addresses.size + 1}`);
      const resp = await this.roomDO.fetch(new Request(`https://relay.example/ws/room/${room}?${query}`, {
        headers: { Upgrade: 'websocket', 'CF-Connecting-IP': ip ?? addresses.get(query) },
      }));
      assert.equal(resp.status, 101);
      return lastPair[1];
    },
    say(ws, msg) { return this.roomDO.webSocketMessage(ws, JSON.stringify(msg)); },
    async askTurn(ws) {
      const before = ws.sent.length;
      await this.say(ws, { type: 'request_turn_credentials' });
      assert.equal(ws.sent.length, before + 1, 'exactly one reply');
      return JSON.parse(ws.sent.at(-1));
    },
  };
  try {
    await run(r);
  } finally {
    Object.assign(globalThis, saved);
  }
}

test('Worker: the blob routes are gone and there is no HTTP route for TURN credentials', async () => {
  await withRoom(TURN_ENV, async ({ workerMod, roomDO, apiCalls }) => {
    const env = {
      ...TURN_ENV,
      RELAY_ROOM: { idFromName: (n) => n, get: () => assert.fail('must not reach a room') },
      LOBBY_DIRECTORY: { idFromName: (n) => n, get: () => assert.fail('must not reach the directory') },
    };
    const cases = [
      ['PUT', '/api/room/room1/blob/a.SC2Map'], ['GET', '/api/room/room1/blob/a.SC2Map'],
      ['GET', '/turn'], ['POST', '/api/turn'], ['POST', '/api/room/room1/turn'], ['POST', '/internal/turn-mint'],
    ];
    for (const [method, route] of cases) {
      const request = () => new Request(`https://relay.example${route}`, { method, body: method === 'GET' ? undefined : 'x' });
      assert.equal((await workerMod.default.fetch(request(), env)).status, 404, `${method} ${route}`);
      assert.equal((await roomDO.fetch(request())).status, 404, `room: ${method} ${route}`);
    }
    assert.equal(apiCalls.length, 0);
  });
});

test('RelayRoomDO: a whole room lifetime, TURN included, never touches storage', async () => {
  await withRoom(TURN_ENV, async (r) => {
    const host = await r.join('role=host');
    const peer = await r.join('role=peer&peerId=g_1');
    await r.say(peer, { batch: [{ type: 'hello' }] });
    await r.say(host, { to: 'all', batch: [{ type: 'state' }] });
    assert.equal((await r.askTurn(peer)).type, 'turn_credentials');
    await r.roomDO.webSocketClose(peer);
    await r.roomDO.webSocketError(host);
    assert.deepEqual(r.ctx.storageCalls, []);
    assert.equal(r.ctx.storage.getAlarm(), null);
  });
});

test('RelayRoomDO: an alarm left from an older version clears the storage and is not set again', async () => {
  await withRoom({}, async (r) => {
    r.ctx.storage.sql.exec('CREATE TABLE blobs (key TEXT PRIMARY KEY)');
    r.ctx.storage.sql.exec('INSERT INTO blobs (key) VALUES (?)', 'old.SC2Map');
    await r.ctx.storage.setAlarm(1);
    await r.roomDO.alarm();
    assert.deepEqual(r.ctx.storage.sql.exec('SELECT name FROM sqlite_master').toArray(), []);
    assert.equal(r.ctx.storage.getAlarm(), null);
  });
});

test('RelayRoomDO: left: true survives a deliberate leave, and a dropped socket has none', async () => {
  await withRoom({}, async (r) => {
    const host = await r.join('role=host');
    const peer = await r.join('role=peer&peerId=g_1');
    const other = await r.join('role=peer&peerId=g_2');

    await r.say(peer, { from: 'g_1', to: 'host', type: 'bye', left: true });
    assert.deepEqual(JSON.parse(host.sent.at(-1)), { from: 'g_1', to: 'host', type: 'bye', left: true });
    await r.say(host, { from: 'host', to: 'g_2', type: 'bye', left: true });
    assert.deepEqual(JSON.parse(other.sent.at(-1)), { from: 'host', to: 'g_2', type: 'bye', left: true });

    await r.roomDO.webSocketClose(other);
    assert.deepEqual(JSON.parse(host.sent.at(-1)), { from: 'g_2', to: 'host', type: 'bye' });
  });
});

test('TURN: a connected member gets credentials, and only that member', async () => {
  const room = 'r'.repeat(80); // longer than the Worker allows, to check the cut
  await withRoom(TURN_ENV, async (r) => {
    const host = await r.join('role=host');
    const peer = await r.join('role=peer&peerId=g_1');
    const reply = await r.askTurn(peer);
    assert.deepEqual(reply, { type: 'turn_credentials', to: 'g_1', ttl: 3600, iceServers: ICE_SERVERS });
    assert.equal(host.sent.length, 0);

    const [call] = r.apiCalls;
    assert.equal(call.url, 'https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.Authorization, 'Bearer secret1');
    assert.deepEqual(JSON.parse(call.body), { ttl: 3600, customIdentifier: room.slice(0, 64) });

    assert.equal((await r.askTurn(host)).to, 'host');

    // A member's forged reply always carries 'from'; a real one never does.
    await r.say(host, { to: 'g_1', type: 'turn_credentials', iceServers: [] });
    assert.equal(JSON.parse(peer.sent.at(-1)).from, 'host');
  }, { room });
});

test('TURN: sockets outside the room, and rooms without a host, get nothing', async () => {
  await withRoom(TURN_ENV, async (r) => {
    const stranger = createMockWebSocketPair()[1]; // never joined, so no attachment
    await r.say(stranger, { type: 'request_turn_credentials' });
    assert.equal(stranger.sent.length, 0);

    const peer = await r.join('role=peer&peerId=g_1');
    assert.deepEqual(await r.askTurn(peer), { type: 'turn_unavailable', to: 'g_1', reason: 'no_host' });
    assert.equal(r.apiCalls.length, 0);
  });
});

test('TURN: the kill switch and missing secrets answer without calling the API', async () => {
  const envs = [
    { ...TURN_ENV, TURN_DISABLED: 'true' }, { ...TURN_ENV, TURN_DISABLED: true },
    { TURN_KEY_ID: 'key1' }, { TURN_KEY_API_TOKEN: 'secret1' }, {},
  ];
  for (const env of envs) {
    await withRoom(env, async (r) => {
      await r.join('role=host');
      const peer = await r.join('role=peer&peerId=g_1');
      assert.deepEqual(await r.askTurn(peer), { type: 'turn_unavailable', to: 'g_1', reason: 'disabled' });
      assert.equal(r.apiCalls.length, 0);
    });
  }
  await withRoom({ ...TURN_ENV, TURN_DISABLED: 'false' }, async (r) => {
    await r.join('role=peer&peerId=g_1');
    assert.equal((await r.askTurn(await r.join('role=host'))).type, 'turn_credentials');
  });
});

test('TURN: 2 per peer in 10 minutes, also after a reconnect, hibernation or a parallel burst', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
  await withRoom(TURN_ENV, async (r) => {
    await r.join('role=host');
    let peer = await r.join('role=peer&peerId=g_1');
    await Promise.all([1, 2, 3, 4].map(() => r.say(peer, { type: 'request_turn_credentials' })));
    assert.equal(r.apiCalls.length, 2);

    peer = await r.join('role=peer&peerId=g_1');
    assert.equal((await r.askTurn(peer)).reason, 'rate_limited');
    r.hibernate();
    assert.equal((await r.askTurn(peer)).reason, 'rate_limited');
    assert.equal((await r.askTurn(await r.join('role=peer&peerId=g_2'))).type, 'turn_credentials');

    t.mock.timers.tick(10 * 60 * 1000 - 1);
    assert.equal((await r.askTurn(peer)).reason, 'rate_limited');
    t.mock.timers.tick(1);
    assert.equal((await r.askTurn(peer)).type, 'turn_credentials');
    assert.equal(r.apiCalls.length, 4);
  });
});

test('TURN: 10 per room in an hour, whoever asks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
  await withRoom(TURN_ENV, async (r) => {
    const host = await r.join('role=host');
    for (let i = 0; i < 10; i++) {
      const peer = await r.join(`role=peer&peerId=g_${i}`);
      assert.equal((await r.askTurn(peer)).type, 'turn_credentials');
      await r.roomDO.webSocketClose(peer); // leaving does not give the request back
    }
    await r.join('role=peer&peerId=g_last');
    r.hibernate();
    assert.equal((await r.askTurn(host)).reason, 'rate_limited');
    t.mock.timers.tick(60 * 60 * 1000 - 1);
    assert.equal((await r.askTurn(host)).reason, 'rate_limited');
    assert.equal(r.apiCalls.length, 10);
    t.mock.timers.tick(1);
    assert.equal((await r.askTurn(host)).type, 'turn_credentials');
  });
});

test('TURN: a failing API gives turn_unavailable without details, and still counts', async () => {
  const replies = [
    () => new Response('token secret1 rejected', { status: 401 }),
    () => { throw new Error('network down: secret1'); },
    () => Response.json({ iceServers: [ICE_SERVERS[0]] }), // STUN only, no credentials
  ];
  for (const apiReply of replies) {
    await withRoom(TURN_ENV, async (r) => {
      const host = await r.join('role=host');
      await r.join('role=peer&peerId=g_1');
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await r.askTurn(host), { type: 'turn_unavailable', to: 'host', reason: 'error' });
      }
      assert.equal((await r.askTurn(host)).reason, 'rate_limited');
    }, { apiReply });
  }
});

test('TURN: a solo room, or one with a single IP, is refused before anything is counted', async () => {
  await withRoom(TURN_ENV, async (r) => {
    const refused = async (ws) => assert.equal((await r.askTurn(ws)).reason, 'not_enough_peers');
    const host = await r.join('role=host', '203.0.113.10');
    await refused(host);

    // The same member again from a new address, with its old socket still listed, is one member.
    host.close = () => {};
    const again = await r.join('role=host', '198.51.100.20');
    await refused(again);

    const same = await r.join('role=peer&peerId=g_1', '198.51.100.20');
    await refused(again);
    await refused(same);
    await refused(await r.join('role=peer&peerId=g_2', '')); // no address: never counts
    assert.equal(r.directory.calls, 0);
    assert.equal(r.apiCalls.length, 0);

    const other = await r.join('role=peer&peerId=g_3', '192.0.2.30');
    assert.equal((await r.askTurn(same)).type, 'turn_credentials');
    await r.roomDO.webSocketClose(other);
    await refused(same);
  });

  await withRoom(TURN_ENV, async (r) => { // one IPv6 /64 is one caller, however it is written
    const host = await r.join('role=host', '2001:db8:0:1::5');
    await r.join('role=peer&peerId=g_1', '2001:0db8::1:aaaa:bbbb:cccc:dddd');
    assert.equal((await r.askTurn(host)).reason, 'not_enough_peers');
    await r.join('role=peer&peerId=g_2', '2001:db8:0:2::5');
    assert.equal((await r.askTurn(host)).type, 'turn_credentials');
  });
});

test('TURN: mint 201 of a day is refused, for every room, until 00:00 UTC', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 25, 22, 30) });
  await withRoom(TURN_ENV, async (r) => {
    const host = await r.join('role=host');
    const peer = await r.join('role=peer&peerId=g_1');
    // 199 at once from 199 addresses, then the 200th through the room
    const early = await Promise.all(Array.from({ length: 199 }, (_, i) => r.directory.mint(`198.51.100.${i + 1}`)));
    assert.ok(early.every((a) => a.ok === true));
    assert.equal((await r.askTurn(peer)).type, 'turn_credentials');

    assert.deepEqual(await r.askTurn(host), { type: 'turn_unavailable', to: 'host', reason: 'daily_limit' });
    assert.equal(r.apiCalls.length, 1);
    r.directory.restart();
    assert.deepEqual(await r.directory.mint('192.0.2.1'), { ok: false, reason: 'daily_limit' });

    t.mock.timers.setTime(Date.UTC(2026, 11, 25, 23, 59, 59, 999));
    assert.equal((await r.directory.mint('192.0.2.1')).reason, 'daily_limit');
    t.mock.timers.tick(1);
    assert.equal((await r.askTurn(host)).type, 'turn_credentials');
    // A burst past the limit gets exactly what is left of the new day
    const burst = await Promise.all(Array.from({ length: 220 }, (_, i) => r.directory.mint(`192.0.2.${i + 1}`)));
    assert.equal(burst.filter((a) => a.ok).length, 199);
  });
});

test('TURN: daily_limit costs neither peer nor room budget, and does not flood the directory', async (t) => {
  const midnight = Date.UTC(2026, 11, 26);
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 5 * 60 * 1000 });
  await withRoom(TURN_ENV, async (r) => {
    const host = await r.join('role=host');
    const peer = await r.join('role=peer&peerId=g_1');
    const reasons = async (ws, n) => {
      const seen = [];
      for (let i = 0; i < n; i++) seen.push((await r.askTurn(ws)).reason ?? 'granted');
      return seen;
    };
    assert.deepEqual(await reasons(host, 1), ['granted']);
    for (let i = 0; i < 199; i++) await r.directory.mint(`198.51.100.${i + 1}`);

    r.directory.calls = 0;
    const daily = (n) => Array(n).fill('daily_limit');
    assert.deepEqual(await reasons(peer, 12), daily(12)); // more than the peer and the room may ask
    assert.equal(r.directory.calls, 1);
    r.hibernate();
    assert.deepEqual(await reasons(peer, 3), daily(3));
    assert.equal(r.directory.calls, 2);
    t.mock.timers.tick(60 * 1000);
    assert.deepEqual(await reasons(peer, 3), daily(3));
    assert.equal(r.directory.calls, 3);

    t.mock.timers.setTime(midnight - 1);
    assert.deepEqual(await reasons(host, 2), daily(2));
    r.hibernate(); // the budget given back must be gone from the attachments too
    assert.deepEqual(await reasons(host, 1), daily(1));
    t.mock.timers.tick(1);
    assert.deepEqual(await reasons(peer, 3), ['granted', 'granted', 'rate_limited']);
    assert.deepEqual(await reasons(host, 2), ['granted', 'rate_limited'], 'the mint before the refusals still counts');
  });
});

test('TURN: the 11th mint in an hour from one IP is refused, across rooms and restarts', async (t) => {
  const start = Date.UTC(2026, 11, 25, 12);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  await withRoom(TURN_ENV, async (r) => {
    const ip = '203.0.113.10';
    for (let i = 0; i < 10; i++) assert.deepEqual(await r.directory.mint(ip), { ok: true }); // from other rooms
    r.directory.restart();

    const host = await r.join('role=host', '198.51.100.20');
    const peer = await r.join('role=peer&peerId=g_1', ip);
    assert.deepEqual(await r.askTurn(peer), { type: 'turn_unavailable', to: 'g_1', reason: 'ip_limit' });
    assert.equal(r.apiCalls.length, 0);
    assert.equal((await r.askTurn(host)).type, 'turn_credentials'); // only that address is out

    t.mock.timers.setTime(start + 60 * 60 * 1000 - 1);
    assert.equal((await r.directory.mint(ip)).reason, 'ip_limit');
    t.mock.timers.tick(1);
    assert.deepEqual(await r.directory.mint(ip), { ok: true });

    // Addresses are deleted once their hour is over, without needing another request
    const { ctx } = r.directory;
    while (ctx.storage.getAlarm() > Date.now()) {
      t.mock.timers.setTime(ctx.storage.getAlarm());
      await r.directory.DO.alarm();
    }
    assert.deepEqual(ctx.storage.sql.exec('SELECT * FROM turn_callers').toArray(), []);
  });
});

test('TURN: no answer, or a broken one, from the directory means no credentials', async () => {
  const fetches = [
    async () => { throw new Error('down'); },
    async () => new Response('oops', { status: 500 }),
    async () => Response.json({ ok: false }, { status: 404 }),
  ];
  const bindings = [undefined, ...fetches.map((fetch) => ({ idFromName: (n) => n, get: () => ({ fetch }) }))];
  for (const LOBBY_DIRECTORY of bindings) {
    await withRoom({ ...TURN_ENV, LOBBY_DIRECTORY }, async (r) => {
      await r.join('role=host');
      const peer = await r.join('role=peer&peerId=g_1');
      assert.deepEqual(await r.askTurn(peer), { type: 'turn_unavailable', to: 'g_1', reason: 'error' });
      assert.equal(r.apiCalls.length, 0);
    });
  }
});

test('GlobalRelay in Cloudflare mode publishes with hostToken, handles WS push, and deletes cleanly', async () => {
  assert.equal(CF_HEARTBEAT_INTERVAL_MS, 45000);
  assert.equal(CF_LOBBY_TTL_MS, 120000);
  assert.equal(normalizeRelayUrl('https://sc2-lan-relay.test.workers.dev/'), 'https://sc2-lan-relay.test.workers.dev');
  assert.equal(toWsBaseUrl('https://sc2-lan-relay.test.workers.dev'), 'wss://sc2-lan-relay.test.workers.dev');

  const calls = [];
  const statuses = [];
  const relay = new GlobalRelay(undefined, {
    relayUrl: 'https://sc2-lan-relay.test.workers.dev/',
    fetchImpl: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
      if (opts.method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          async json() {
            return { ok: true, lobbyId: 'cf01', hostToken: 'tok_secret_123', expiresAt: Date.now() + 120000 };
          },
        };
      }
      if (opts.method === 'DELETE') {
        return { ok: true, status: 200, headers: { get: () => null }, async json() { return { ok: true }; } };
      }
      return { ok: true, status: 200, headers: { get: () => null }, async json() { return { ok: true, lobbies: [] }; } };
    },
  });

  assert.equal(relay.provider, 'cloudflare');
  relay.on('publish_status', (st) => statuses.push(st));

  // Simulate incoming Cloudflare WS snapshot + upsert + removed
  relay._handleCloudflareMessage({
    type: 'snapshot',
    lobbies: [{ id: 'l1', name: 'Ladder 1v1', hostName: 'P1', hostIp: '203.0.113.10', lobbyPort: 7780 }],
  });
  assert.equal(relay.getLobbies().length, 1);

  relay._handleCloudflareMessage({
    type: 'lobby_upsert',
    lobby: { id: 'l2', name: 'Practice', hostName: 'P2', hostIp: '198.51.100.20', lobbyPort: 7781 },
  });
  assert.equal(relay.getLobbies().length, 2);

  relay._handleCloudflareMessage({ type: 'lobby_removed', lobbyId: 'l1' });
  assert.equal(relay.getLobbies().length, 1);
  assert.equal(relay.getLobbies()[0].id, 'l2');

  // Advertise & refresh -> stores hostToken and sends Bearer token on 2nd publish & DELETE
  relay.getLobbySummaryFn = () => ({
    id: 'cf01',
    name: 'CF Test',
    hostName: 'Host',
    hostIp: '203.0.113.10',
    lobbyPort: 7780,
    hostMode: 'public',
  });
  const r1 = await relay._publishBeacon();
  assert.equal(r1.publishOk, true);
  assert.equal(r1.provider, 'cloudflare');
  assert.equal(statuses[0].provider, 'cloudflare');

  const r2 = await relay._publishBeacon();
  assert.equal(r2.publishOk, true);
  assert.equal(calls[1].headers.Authorization, 'Bearer tok_secret_123');

  await relay.stopAdvertising('cf01');
  const delCall = calls.find((c) => c.method === 'DELETE');
  assert.ok(delCall);
  assert.equal(delCall.url, 'https://sc2-lan-relay.test.workers.dev/api/lobbies/cf01');
  assert.equal(delCall.headers.Authorization, 'Bearer tok_secret_123');
});

test('RelayLobbyHost and RelayLobbyClient work end-to-end over Cloudflare Relay URL', async () => {
  let hostSocket = null;
  const peerSockets = new Map();

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  const wsServer = new SimpleWSServer();
  wsServer.attach(server);
  wsServer.on('connection', (ws, req) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const role = urlObj.searchParams.get('role');
    const peerId = urlObj.searchParams.get('peerId');
    if (role === 'host') {
      hostSocket = ws;
    } else if (peerId) {
      peerSockets.set(peerId, ws);
    }
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (role === 'peer' && hostSocket) {
        hostSocket.send({ ...msg, from: peerId, to: 'host' });
      } else if (role === 'host' && msg.to && peerSockets.has(msg.to)) {
        peerSockets.get(msg.to).send({ ...msg, from: 'host', to: msg.to });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const relayHost = new RelayLobbyHost('room_cf_1', { relayUrl: baseUrl });
  let relayClient = null;

  try {
    relayHost.start();
    const hostHelloPromise = new Promise((resolve) => {
      relayHost.once('connection', (virtualPeer) => {
        virtualPeer.once('message', (raw) => {
          resolve({ virtualPeer, msg: JSON.parse(raw) });
        });
      });
    });

    // Wait briefly for host WS to register
    await new Promise((r) => setTimeout(r, 80));

    relayClient = new RelayLobbyClient('room_cf_1', { relayUrl: baseUrl });
    await new Promise((resolve, reject) => {
      relayClient.addEventListener('open', resolve);
      relayClient.addEventListener('error', reject);
    });

    const clientRecvPromise = new Promise((resolve) => {
      relayClient.addEventListener('message', (ev) => resolve(JSON.parse(ev.data)));
    });

    relayClient.send(JSON.stringify({ type: 'hello', name: 'Zeratul' }));
    const { virtualPeer, msg: hostGotHello } = await hostHelloPromise;
    assert.equal(hostGotHello.type, 'hello');
    assert.equal(hostGotHello.name, 'Zeratul');

    virtualPeer.send({ type: 'welcome', peerId: 'p2' });
    const clientGotWelcome = await clientRecvPromise;
    assert.equal(clientGotWelcome.type, 'welcome');
    assert.equal(clientGotWelcome.peerId, 'p2');
  } finally {
    if (relayClient) relayClient.close(false);
    relayHost.close();
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
