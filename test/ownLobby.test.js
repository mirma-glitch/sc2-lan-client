'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalAppDaemon } = require('../src/server');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

const MESSAGE = 'You are already hosting this lobby.';
const PUBLIC_IP = '203.0.113.10';

/** An app hosting a real LAN-only lobby. Joins are recorded in `tried` and never connect. */
async function hostingApp(t, lobbyPort) {
  const sc2Root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-own-'));
  t.after(() => fs.rmSync(sc2Root, { recursive: true, force: true }));
  const app = new LocalAppDaemon();
  app.configStore = { get: () => ({ sc2Root, playerName: 'Alice', preferredIp: '127.0.0.1', lobbyPort }) };
  app._broadcastUi = () => {};
  app.discovery.advertise = () => {};
  app.closed = [];
  app.discovery.stopAdvertising = (id) => app.closed.push(id);
  app.tried = [];
  app._connectGuestTransport = async (_create, _config, _timeout, ip, port) => { app.tried.push(`${ip}:${port}`); };
  t.after(() => app._leaveLobby());
  await app._hostLobby({ name: 'Mine', hostMode: 'lan' });
  app.closed.length = 0;
  return app;
}

async function assertUntouched(app, lobby) {
  assert.equal(app.role, 'host');
  assert.equal(app.lobbyHost, lobby);
  assert.deepEqual(app.closed, [], 'still advertised');
  assert.deepEqual(app.tried, [], 'no connection was tried');
  const info = await (await fetch(`http://127.0.0.1:${lobby.port}/info`)).json();
  assert.equal(info.id, lobby.id, 'still listening');
}

test('joining your own lobby is refused and leaves it untouched', async (t) => {
  const app = await hostingApp(t, PORT);
  const lobby = app.lobbyHost;
  lobby.hostIp = PUBLIC_IP; // as in a Global lobby
  const { id, port } = lobby;
  for (const request of [
    { lobbyId: id },
    { lobbyId: ` ${id} `, preferRole: 'observer' },
    { hostIp: PUBLIC_IP, lobbyPort: port, lobbyId: id },
    { hostIp: '127.0.0.1', lobbyPort: String(port) },
    { hostIp: 'localhost', lobbyPort: port },
    { hostIp: PUBLIC_IP, lobbyPort: port },
  ]) {
    await assert.rejects(app._joinLobby(request), { message: MESSAGE }, JSON.stringify(request));
    await assertUntouched(app, lobby);
  }
});

test('POST /api/lobby/join answers with the message, also for a double click', async (t) => {
  const app = await hostingApp(t, PORT + 2);
  const lobby = app.lobbyHost;
  const server = http.createServer((req, res) => app._handleHttp(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const join = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/lobby/join`, {
      method: 'POST', body: JSON.stringify({ lobbyId: lobby.id }),
    });
    return { status: res.status, body: await res.json() };
  };
  const refused = { status: 400, body: { error: MESSAGE } };
  assert.deepEqual(await Promise.all([join(), join()]), [refused, refused]);
  await assertUntouched(app, lobby);
});

test('other lobbies can still be joined while hosting', async (t) => {
  for (const [name, request] of [
    ['second instance on this PC, by address', (port) => ({ hostIp: '127.0.0.1', lobbyPort: port + 1 })],
    ['second instance on this PC, from the list', (port) => ({ hostIp: '127.0.0.1', lobbyPort: port + 1, lobbyId: 'other' })],
    ['another PC that advertises the same address', (port) => ({ hostIp: '127.0.0.1', lobbyPort: port, lobbyId: 'other' })],
    ['another PC on the same port', (port) => ({ hostIp: '198.51.100.7', lobbyPort: port })],
  ]) {
    await t.test(name, async (st) => {
      const app = await hostingApp(st, PORT + 4);
      const { id, port } = app.lobbyHost;
      const target = request(port);
      await app._joinLobby(target);
      assert.deepEqual(app.tried, [`${target.hostIp}:${target.lobbyPort}`]);
      assert.deepEqual(app.closed, [id], 'the hosted lobby was left, as before');
    });
  }
});
