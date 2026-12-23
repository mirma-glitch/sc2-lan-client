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
  uploadMapToRelay,
} = require('../src/net/relayLobby');

/**
 * Lightweight Cloudflare Durable Object SQLite + WebSocket Hibernation harness
 * powered by Node.js v22 built-in `node:sqlite` (zero external dependencies).
 */
function createMockDOContext() {
  const db = new DatabaseSync(':memory:');
  const sockets = []; // { ws, tags: Set<string> }
  let scheduledAlarm = null;

  const sql = {
    exec(query, ...params) {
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
    storage: {
      sql,
      async setAlarm(ts) {
        scheduledAlarm = ts;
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
        hostIp: '86.100.12.199',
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
        hostIp: '86.100.12.199',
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
        hostIp: '86.100.12.199',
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
        hostIp: '86.100.12.199',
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

test('RelayRoomDO relays host <-> peer WebSocket JSON messages and stores/streams chunked binary blobs', async () => {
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

  // Host -> Peer signaling message (e.g. observer_camera / live_replay_ready)
  await roomDO.webSocketMessage(hostPair[1], JSON.stringify({ to: 'g_1234', batch: [{ type: 'live_replay_ready', seq: 3 }] }));
  assert.equal(peerPair[1].sent.length, 1);
  const toPeer = JSON.parse(peerPair[1].sent[0]);
  assert.equal(toPeer.from, 'host');
  assert.equal(toPeer.to, 'g_1234');
  assert.equal(toPeer.batch[0].type, 'live_replay_ready');

  // Peer close notifies host with 'bye'
  await roomDO.webSocketClose(peerPair[1]);
  const byeMsg = JSON.parse(hostPair[1].sent[hostPair[1].sent.length - 1]);
  assert.deepEqual(byeMsg, { from: 'g_1234', to: 'host', type: 'bye' });

  // 2. Binary blob PUT & GET spanning multiple 512 KB chunks (~1.1 MB)
  const payload = Buffer.alloc(1_150_000);
  for (let i = 0; i < payload.length; i += 4096) {
    payload[i] = (i / 4096) & 0xff;
  }
  const putResp = await roomDO.fetch(new Request('https://relay.example/api/room/room1/blob/test.SC2Map', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'test.SC2Map' },
    body: payload,
  }));
  assert.equal(putResp.status, 200);
  const putJson = await putResp.json();
  assert.equal(putJson.size, payload.length);

  const getResp = await roomDO.fetch(new Request('https://relay.example/api/room/room1/blob/test.SC2Map'));
  assert.equal(getResp.status, 200);
  const downloaded = Buffer.from(await getResp.arrayBuffer());
  assert.equal(Buffer.compare(downloaded, payload), 0);

  // 3. Enforce 20 MB cap via Content-Length
  const tooBigResp = await roomDO.fetch(new Request('https://relay.example/api/room/room1/blob/huge.bin', {
    method: 'PUT',
    headers: { 'Content-Length': String(workerMod.MAX_BLOB_BYTES + 1) },
    body: 'x',
  }));
  assert.equal(tooBigResp.status, 413);

  // 4. Alarm cleans up expired blobs
  ctx.storage.sql.exec('UPDATE blobs SET expires_at = ? WHERE key = ?', Date.now() - 1000, 'test.SC2Map');
  await roomDO.alarm();
  const missingResp = await roomDO.fetch(new Request('https://relay.example/api/room/room1/blob/test.SC2Map'));
  assert.equal(missingResp.status, 404);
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
    lobbies: [{ id: 'l1', name: 'Ladder 1v1', hostName: 'P1', hostIp: '86.100.12.199', lobbyPort: 7780 }],
  });
  assert.equal(relay.getLobbies().length, 1);

  relay._handleCloudflareMessage({
    type: 'lobby_upsert',
    lobby: { id: 'l2', name: 'Practice', hostName: 'P2', hostIp: '86.100.12.200', lobbyPort: 7781 },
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
    hostIp: '86.100.12.199',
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

test('RelayLobbyHost, RelayLobbyClient, and uploadMapToRelay work end-to-end over Cloudflare Relay URL', async () => {
  const blobs = new Map();
  let hostSocket = null;
  const peerSockets = new Map();

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/api\/room\/([^/]+)\/blob\/([^/]+)$/.exec(urlObj.pathname);
    if (m && req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        blobs.set(`${m[1]}:${m[2]}`, buf);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, size: buf.length }));
      });
      return;
    }
    if (m && req.method === 'GET') {
      const buf = blobs.get(`${m[1]}:${m[2]}`);
      if (!buf) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(buf);
      return;
    }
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

    // Test binary map/replay blob upload & download through Cloudflare Relay URL
    const sampleBuf = Buffer.from('SC2MAP_BINARY_PAYLOAD_123456');
    const uploadedUrl = await uploadMapToRelay('room_cf_1', 'Acropolis LE.SC2Map', sampleBuf, { relayUrl: baseUrl });
    assert.ok(uploadedUrl && uploadedUrl.startsWith(`${baseUrl}/api/room/room_cf_1/blob/`));

    const dlResp = await fetch(uploadedUrl);
    assert.equal(dlResp.status, 200);
    const dlBuf = Buffer.from(await dlResp.arrayBuffer());
    assert.equal(Buffer.compare(dlBuf, sampleBuf), 0);
  } finally {
    if (relayClient) relayClient.close(false);
    relayHost.close();
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
