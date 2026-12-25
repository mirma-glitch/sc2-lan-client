'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { SimpleWSServer } = require('../src/net/wsServer');
const { LocalAppDaemon, isLocalUiRequest } = require('../src/server');

/** A daemon behind a real loopback server, with every outside effect recorded in `log`. */
async function startDaemon(t) {
  const daemon = new LocalAppDaemon();
  const log = [];
  for (const name of ['discovery', 'directory', 'globalRelay']) {
    daemon[name].stop = () => log.push(`${name}.stop`);
    daemon[name].stopAdvertising = async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      log.push(`${name}.unlisted ${id}`);
    };
  }
  daemon.appWindow = {
    open: false,
    expect: async () => log.push('window.expect'),
    refresh: async () => false,
    close: async () => log.push('window.close'),
  };
  daemon._broadcastUi = (msg) => log.push(`ui ${msg.type}`);
  const exited = new Promise((resolve) => {
    daemon._exitProcess = (code) => { log.push(`exit ${code}`); resolve(code); };
  });
  daemon.httpServer = http.createServer((req, res) => daemon._handleHttp(req, res));
  await new Promise((resolve) => daemon.httpServer.listen(0, '127.0.0.1', resolve));
  const server = daemon.httpServer;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { daemon, log, exited, port: server.address().port };
}

function request(port, { method = 'POST', path = '/api/shutdown', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('isLocalUiRequest: loopback address, local Host and own Origin are all required', () => {
  const check = (remoteAddress, headers) => isLocalUiRequest({ socket: { remoteAddress, localPort: 7777 }, headers });
  const host = '127.0.0.1:7777';
  assert.equal(check('127.0.0.1', { host }), true);
  assert.equal(check('::ffff:127.0.0.1', { host, origin: `http://${host}` }), true);
  assert.equal(check('::1', { host: 'localhost:7777', origin: 'http://localhost:7777' }), true);

  assert.equal(check('192.168.1.20', { host }), false);
  assert.equal(check('::ffff:192.168.1.20', { host }), false);
  assert.equal(check('127.0.0.1.evil', { host }), false);
  assert.equal(check(undefined, { host }), false);
  assert.equal(check('127.0.0.1', {}), false);
  assert.equal(check('127.0.0.1', { host: 'evil.test:7777', origin: 'http://evil.test:7777' }), false, 'DNS rebinding');
  assert.equal(check('127.0.0.1', { host, origin: 'https://evil.test' }), false);
  assert.equal(check('127.0.0.1', { host, origin: 'null' }), false);
  assert.equal(check('127.0.0.1', { host, origin: 'http://127.0.0.1:3000' }), false, 'another local app');
});

test('POST /api/shutdown refuses websites and GET, and keeps running', async (t) => {
  const { daemon, log, port } = await startDaemon(t);
  assert.equal((await request(port, { headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.equal((await request(port, { headers: { Host: `evil.test:${port}` } })).status, 403);
  assert.equal((await request(port, { method: 'GET' })).status, 405);
  assert.equal(daemon._shutdownPromise, null);
  assert.deepEqual(log, []);
});

test('POST /api/shutdown ends SC2, then lobby and tunnels, waits for unlisting, and exits once', async (t) => {
  const { daemon, log, exited, port } = await startDaemon(t);
  daemon.role = 'host';
  daemon.lobbyHost = { id: 'L1', lanOnly: false, close: () => log.push('lobby.close') };
  daemon.guestTunnel = { stop: () => log.push('tunnel.stop') };
  daemon.matchRunner = {
    stop: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      log.push('sc2.stop');
    },
  };

  const headers = { Origin: `http://127.0.0.1:${port}` };
  const first = request(port, { headers });
  while (!daemon._shutdownPromise) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await request(port, { method: 'GET', path: '/api/state' })).status, 503, 'nothing new may start now');
  const [a, b] = await Promise.all([first, request(port, { headers })]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(a.body, { ok: true });
  assert.equal(await exited, 0);

  assert.equal(daemon.role, null);
  assert.equal(daemon.lobbyHost, null);
  assert.equal(daemon.matchRunner, null);
  assert.equal(daemon.guestTunnel, null);
  assert.equal(daemon.httpServer.listening, false);
  const at = (entry) => {
    assert.ok(log.includes(entry), `${entry} missing in ${log.join(', ')}`);
    return log.indexOf(entry);
  };
  assert.ok(at('sc2.stop') < at('lobby.close'));
  assert.ok(at('sc2.stop') < at('tunnel.stop'));
  for (const name of ['directory', 'globalRelay']) assert.ok(at(`${name}.unlisted L1`) < at('ui server_stopped'));
  assert.ok(at('ui server_stopped') < at('window.close'), 'the page must drop its leave question first');
  assert.ok(at('window.close') < at('exit 0'));
  assert.ok(at('discovery.stop') < at('exit 0'));
  assert.equal(log.filter((l) => l === 'sc2.stop').length, 1, 'both requests share one teardown');
});

test('POST /api/shutdown exits even if a part of the teardown fails', async (t) => {
  const { daemon, log, exited, port } = await startDaemon(t);
  t.mock.method(console, 'error', () => {});
  daemon.role = 'host';
  let failed = false;
  daemon.lobbyHost = { id: 'L1', lanOnly: true, close: () => { if (!failed) { failed = true; throw new Error('boom'); } } };
  daemon.matchRunner = { stop: async () => { throw new Error('SC2 is gone'); } };
  assert.equal((await request(port)).status, 200);
  assert.equal(await exited, 0);
  assert.ok(log.includes('ui server_stopped'));
});

test('closing the app window while idle quits the server', async (t) => {
  const { daemon, log, exited } = await startDaemon(t);
  await daemon._onAppWindowClosed(1);
  assert.equal(await exited, 0);
  assert.ok(log.indexOf('discovery.stop') < log.indexOf('exit 0'));
});

test('closing the app window in a waiting lobby unlists or leaves it and quits the server', async (t) => {
  t.mock.method(console, 'log', () => {});
  const host = await startDaemon(t);
  host.daemon.role = 'host';
  host.daemon.lobbyHost = { id: 'L1', lanOnly: false, status: 'waiting', close: () => host.log.push('lobby.close') };
  await host.daemon._onAppWindowClosed(1);
  assert.equal(await host.exited, 0);
  for (const entry of ['lobby.close', 'directory.unlisted L1', 'globalRelay.unlisted L1']) {
    assert.ok(host.log.includes(entry) && host.log.indexOf(entry) < host.log.indexOf('exit 0'), entry);
  }

  // A spectator who is not watching has no match on this PC, whatever the lobby's status.
  const guest = await startDaemon(t);
  const closedWith = [];
  Object.assign(guest.daemon, {
    role: 'guest', guestLobbyState: { status: 'in_game', slots: [] }, guestWs: { isRelay: true, close: (...args) => closedWith.push(args) },
  });
  await guest.daemon._onAppWindowClosed(1);
  assert.equal(await guest.exited, 0);
  assert.deepEqual(closedWith, [[]], 'closed once, as a deliberate leave');
});

test('closing the app window during a launch or match: the server quits only once it is over', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { daemon, log, exited } = await startDaemon(t);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  daemon.role = 'host';
  daemon.lobbyHost = { id: 'L1', lanOnly: true, status: 'launching', close: () => log.push('lobby.close') };
  daemon._onAppWindowClosed(1, 5);
  await settle();
  daemon.matchRunner = { running: true, stop: async () => log.push('sc2.stop') };
  daemon.lobbyHost.status = 'in_game';
  await settle();
  assert.equal(daemon._shutdownPromise, null);
  assert.deepEqual(log, []);
  daemon.matchRunner = null;
  daemon.lobbyHost.status = 'waiting';
  assert.equal(await exited, 0);
  assert.ok(log.includes('lobby.close') && !log.includes('sc2.stop'));
});

test('closing the app window during a match and opening it again keeps the server and the lobby', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { daemon, log } = await startDaemon(t);
  Object.assign(daemon, { role: 'guest', guestLobbyState: { status: 'in_game', slots: [] }, _guestTurn: { launchId: 1 } });
  const watching = daemon._onAppWindowClosed(1, 5);
  await new Promise((resolve) => setTimeout(resolve, 40));
  daemon.appWindow.open = true;
  await watching;
  daemon.guestLobbyState.status = 'waiting';
  assert.equal(daemon._shutdownPromise, null);
  assert.equal(daemon.role, 'guest');
  assert.deepEqual(log, []);
});

test('window closed: a page that reloads keeps the server; the wait starts when the last one is gone', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { daemon, exited } = await startDaemon(t);
  daemon.uiWs.attach(daemon.httpServer, '/ws');
  const { port } = daemon.httpServer.address();
  const clients = async (n) => { while (daemon.uiWs.clients.size !== n) await new Promise((resolve) => setTimeout(resolve, 2)); };
  const open = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await clients(1);
    return ws;
  };
  const graceMs = 400;
  daemon.role = 'guest';
  daemon.guestLobbyState = { status: 'waiting', slots: [] };
  let page = await open();
  daemon._onAppWindowClosed(graceMs, 10);
  await new Promise((resolve) => setTimeout(resolve, graceMs + 100));
  assert.equal(daemon._shutdownPromise, null, 'a page is open');
  page.close(); // F5
  await clients(0);
  page = await open();
  await new Promise((resolve) => setTimeout(resolve, graceMs + 100));
  assert.equal(daemon._shutdownPromise, null, 'it came back');
  assert.equal(daemon.role, 'guest');
  page.close();
  await clients(0);
  const goneAt = performance.now();
  assert.equal(await exited, 0);
  assert.ok(performance.now() - goneAt >= graceMs - 50);
  assert.equal(daemon.role, null);
});

test('closing the app window keeps the server when the window is back', async (t) => {
  const { daemon, log } = await startDaemon(t);
  const stays = async (why) => {
    await daemon._onAppWindowClosed(1);
    assert.equal(daemon._shutdownPromise, null, why);
    assert.equal(log.some((l) => l.startsWith('exit')), false, why);
  };
  daemon.role = 'guest';
  daemon.appWindow.open = true;
  await stays('the launcher announced a new window');
  daemon.appWindow.open = false;
  daemon.appWindow.refresh = async () => true;
  await stays('a new window was found');
});

test('POST /api/app-window: local callers only', async (t) => {
  const { log, port } = await startDaemon(t);
  const path = '/api/app-window';
  assert.equal((await request(port, { path, headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.deepEqual(log, []);
  assert.equal((await request(port, { path })).status, 200);
  assert.deepEqual(log, ['window.expect']);
});

test('a browser or Guest that resets its WebSocket does not crash the server', async (t) => {
  const server = http.createServer();
  const wss = new SimpleWSServer();
  wss.attach(server, '/ws');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\n\r\n');
  await new Promise((resolve) => socket.once('data', resolve));
  const [ws] = wss.clients;
  const gone = new Promise((resolve) => ws.once('close', resolve));
  socket.resetAndDestroy();
  await gone; // an unhandled 'error' would have failed this test first
  assert.equal(wss.clients.size, 0);
});
