'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalAppDaemon } = require('../src/server');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { Status } = require('../src/proto/sc2proto');
const { GlobalRelay } = require('../src/net/globalRelay');
const { RelayLobbyClient } = require('../src/net/relayLobby');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

// Nothing here reaches the network: a fake Worker answers every WebSocket and HTTP request, and the
// tunnels never open a socket. Only the lobby host's own port is real.
const RELAY = 'relay.test';
const DIRECTORY = 'http://directory.test';
const MIN = 60 * 1000;

/** The deployed Worker's behaviour, including the 'bye' it sends for every connection that ends. */
class FakeWorker {
  constructor() {
    this.sockets = new Set();
    this.messages = []; // sent by apps through a room, in either direction
    this.connects = []; // every WebSocket opened
    this.requests = []; // every HTTP request
    this.listed = new Map(); // lobby ID -> summary
    this.offline = false;
    const worker = this;
    this.WebSocket = class {
      constructor(url) {
        const { host, pathname, searchParams } = new URL(url);
        assert.equal(host, RELAY);
        Object.assign(this, { readyState: 0, listeners: {}, room: pathname.startsWith('/ws/room/') ? pathname : null });
        this.id = searchParams.get('role') === 'host' ? 'host' : searchParams.get('peerId');
        worker.connects.push(pathname);
        queueMicrotask(() => worker.accept(this));
      }

      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }

      emit(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }

      send(text) {
        assert.equal(this.readyState, 1);
        const msg = JSON.parse(text);
        worker.messages.push(msg);
        worker.forward(this, { ...msg, from: this.id });
      }

      close() { worker.end(this); }
    };
  }

  accept(ws) {
    if (ws.readyState !== 0) return;
    if (this.offline) {
      ws.readyState = 3;
      ws.emit('error');
      ws.emit('close');
      return;
    }
    const old = [...this.sockets].find((s) => ws.room && s.room === ws.room && s.id === ws.id);
    ws.readyState = 1;
    this.sockets.add(ws);
    ws.emit('open');
    if (old) this.end(old); // the 'bye' about the old connection comes after the new one works
  }

  forward(ws, msg) {
    const to = ws.id === 'host' ? msg.to : 'host';
    for (const s of this.sockets) if (s.room && s.room === ws.room && s.id === to) this.deliver(s, { ...msg, to });
  }

  deliver(ws, msg) {
    queueMicrotask(() => { if (ws.readyState === 1) ws.emit('message', { data: JSON.stringify(msg) }); });
  }

  end(ws) {
    if (ws.readyState === 3) return;
    ws.readyState = 3;
    this.sockets.delete(ws);
    if (ws.room) {
      for (const s of this.sockets) {
        if (s.room !== ws.room || (ws.id !== 'host' && s.id !== 'host') || s.id === ws.id) continue;
        this.deliver(s, { from: ws.id, to: s.id, type: 'bye' });
      }
    }
    queueMicrotask(() => ws.emit('close'));
  }

  /** The network cuts one app's room connection. */
  drop(id) { this.end([...this.sockets].find((s) => s.room && s.id === id)); }

  fetch = async (url, { method = 'GET', body } = {}) => {
    this.requests.push(`${method} ${url}`);
    let json = { ok: true, lobbies: [] };
    if (url === `https://${RELAY}/api/lobbies` && method === 'POST') {
      const lobby = JSON.parse(body);
      const known = this.listed.get(lobby.id);
      if (known && lobby.hostToken !== known.hostToken) return { ok: false, status: 403, json: async () => ({}) };
      json = { ok: true, hostToken: known?.hostToken || `token${this.requests.length}` };
      this.listed.set(lobby.id, { ...lobby, ...json });
    } else if (method === 'DELETE') {
      this.listed.delete(url.split('/').at(-1));
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => json };
  };
}

/** Lets mocked time pass in small steps, with real I/O and promises in between. */
async function pass(t, ms, step = 100) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(Math.min(step, ms - done));
    await new Promise(setImmediate);
  }
}

function makeApp(t, { sc2Root, name, worker }) {
  const app = new LocalAppDaemon();
  const config = {
    sc2Root, playerName: name, relayUrl: `https://${RELAY}`, hostMode: 'public', customPublicIp: '203.0.113.10', preferredIp: '127.0.0.1', lobbyPort: PORT, baseGamePort: PORT + 100,
  };
  app.configStore = { get: () => config, addMatchRecord() {} };
  app.globalRelay = new GlobalRelay(undefined, { relayUrl: config.relayUrl });
  app.globalRelay.on('publish_status', (st) => { if (app._globalListing?.listed !== false) app.globalPublishStatus = st; });
  app.directory.directoryUrl = DIRECTORY;
  app._getFullSnapshot = () => ({ type: 'snapshot' });
  app._setMatchStatus = (phase, message) => { app.matchStatus = { phase, message }; };
  app.ui = [];
  app._broadcastUi = (msg) => app.ui.push(msg);
  app._guestLaunchMatch = async () => { app.matchRunner = { running: true, stop: async () => {} }; }; // no SC2
  app.beacons = 0;
  app.discovery.socket = { send() { app.beacons += 1; }, close() {} };
  app.globalRelay.start();
  app.directory.start();
  t.after(() => app.stop());
  assert.ok(worker);
  return app;
}

/** Alice hosts a Global lobby; Bob (player) and Cara (spectator) joined it through the relay. */
async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  t.mock.method(console, 'log', () => {});
  t.mock.method(SC2Tunnel.prototype, 'start', async function start() { this.directUdpReady = true; });
  const worker = new FakeWorker();
  const real = globalThis.WebSocket;
  globalThis.WebSocket = worker.WebSocket;
  t.after(() => { globalThis.WebSocket = real; });
  t.mock.method(globalThis, 'fetch', worker.fetch);
  const sc2Root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-traffic-'));
  t.after(() => fs.rmSync(sc2Root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sc2Root, 'Maps'));
  fs.writeFileSync(path.join(sc2Root, 'Maps', 'AAA.SC2Map'), 'a map');

  const [alice, bob, cara] = ['Alice', 'Bob', 'Cara'].map((name) => makeApp(t, { sc2Root, name, worker }));
  await alice._hostLobby({ mapRelativePath: '' });
  const lobby = alice.lobbyHost;
  await pass(t, 500);
  for (const [app, preferRole] of [[bob, ''], [cara, 'observer']]) {
    const joined = app._joinLobby({ lobbyId: lobby.id, preferRole });
    await pass(t, 1000);
    await joined;
  }
  alice._handleLobbyAction({ action: 'set_ready', ready: true });
  bob._handleLobbyAction({ action: 'set_ready', ready: true });
  await pass(t, 1000);
  return { worker, alice, bob, cara, lobby };
}

async function launch(t, { alice, lobby }) {
  const payload = lobby.prepareLaunch();
  alice.matchRunner = { running: true, stop: async () => {} };
  await pass(t, 1000);
  lobby.signalJoinGame(payload);
  await pass(t, 2000);
}

/** As when SC2 closes: first on the guest's PC, then on the host's. */
async function finish(t, { alice, bob, lobby }) {
  const info = { reason: 'completed', results: [] };
  if (bob.role) {
    bob._stopGuestTunnels();
    bob._onMatchEnded('AAA', [], info);
  }
  alice._onMatchEnded('AAA', [], info);
  lobby.resetToWaiting('Match finished.');
  await pass(t, 1000);
}

const pinger = (app, lobby) => {
  const peerId = app.guestPeerId;
  return (pingMs) => {
    const stats = { mode: 'direct_udp_fec', pingMs, recoveredPackets: 0 };
    app.guestTunnel?.onStats(stats);
    lobby.tunnels.get(peerId)?.onStats(stats);
    app.liveViewer.path?._tunnel.onStats(stats);
    lobby._viewerPaths.get(peerId)?._tunnel.onStats(stats);
  };
};
const pingAtHost = (lobby, app) => lobby._findPeerEntry(app.guestPeerId).entry.pingMs;
const pingShown = (app) => {
  const { state } = app._getRoomView();
  return [...state.slots, ...state.spectators].find((s) => s.peerId === app.guestPeerId).pingMs;
};
const counts = (worker) => [worker.messages.length, worker.requests.length, worker.connects.length];

test('20 minutes in a relayed Global match: no relay message and no directory request, pings still shown', async (t) => {
  const s = await setup(t);
  const { worker, alice, bob, cara, lobby } = s;
  assert.ok(bob.guestWs.isRelay && cara.guestWs.isRelay);
  const pings = [bob, cara].map((app) => pinger(app, lobby));
  for (const ping of pings) ping(40);
  await pass(t, 20000);
  assert.ok(worker.messages.some((m) => m.batch?.some((b) => b.type === 'lobby_ping')), 'they ping while waiting');
  await launch(t, s);
  assert.equal(bob.matchRunner.running, true);
  assert.ok(bob.guestTunnel);
  const connecting = worker.messages.length;
  pings[0](45); // the players' tunnel is up: said once in the chat
  await pass(t, 500);
  assert.deepEqual(worker.messages.slice(connecting).map((m) => m.batch.map((b) => b.entry?.text)), Array(2).fill(['Direct UDP + Packet-Loss Recovery active with Bob!']));

  const before = counts(worker);
  const beacons = alice.beacons;
  for (let i = 1; i <= 20 * 60 / 5; i++) { // a jump of 30 ms or more every 5 s
    pings.forEach((ping) => ping(50 + (i % 2) * 30 + i));
    await pass(t, 5000, 500);
  }
  assert.deepEqual(counts(worker), before, 'messages, requests, connections');
  assert.ok(alice.beacons > beacons + 700, 'LAN discovery goes on');
  for (const app of [bob, cara]) {
    assert.equal(pingAtHost(lobby, app), 290);
    assert.equal(pingShown(app), 290);
  }
  assert.equal(lobby.status, 'in_game');
  assert.equal(bob.role, 'guest');

  await finish(t, s);
  await pass(t, 20000);
  assert.ok(worker.messages.slice(before[0]).some((m) => m.batch?.some((b) => b.type === 'lobby_ping')), 'they ping again');
  assert.equal(bob.guestLobbyState.status, 'waiting');
});

test('a lobby pong that arrives after the launch is not answered', async (t) => {
  const s = await setup(t);
  await launch(t, s);
  const before = s.worker.messages.length;
  s.bob.guestWs._emit('message', { data: JSON.stringify({ type: 'lobby_pong', ts: Date.now() - 30 }) });
  await pass(t, 1000);
  assert.equal(s.worker.messages.length, before);
});

test('a Global lobby leaves both lists at launch and returns afterwards; LAN discovery never stops', async (t) => {
  const s = await setup(t);
  const { worker, alice, lobby } = s;
  assert.equal(worker.listed.get(lobby.id).status, 'waiting');
  assert.equal(alice.globalPublishStatus.publishOk, true);
  await launch(t, s);
  assert.equal(worker.listed.has(lobby.id), false);
  assert.ok(worker.requests.includes(`POST ${DIRECTORY}/api/lobbies/remove`));
  assert.equal(alice.globalPublishStatus, null);
  const beacons = alice.beacons;
  await pass(t, 2 * MIN, 500);
  assert.ok(alice.beacons > beacons);
  assert.equal(worker.listed.has(lobby.id), false);

  await finish(t, s);
  assert.equal(worker.listed.get(lobby.id).status, 'waiting');
  assert.equal(alice.globalPublishStatus.publishOk, true);
  const posts = () => worker.requests.filter((r) => r === `POST https://${RELAY}/api/lobbies`).length;
  const listedAt = posts();
  await pass(t, MIN, 500);
  assert.equal(posts(), listedAt + 1, 'refreshed every 45 s again');

  await launch(t, s); // leaving during a match has nothing left to remove
  const requests = worker.requests.filter((r) => !r.startsWith('GET')).length;
  alice._leaveLobby();
  await pass(t, 500);
  assert.equal(worker.requests.filter((r) => !r.startsWith('GET')).length, requests);
});

test('GlobalRelay: a removal waits for the beacon under way, and a new listing waits for the removal', async () => {
  const calls = [];
  const answers = [];
  const relay = new GlobalRelay(undefined, {
    relayUrl: `https://${RELAY}`,
    fetchImpl: (url, { method, headers }) => {
      calls.push(`${method} ${headers.Authorization || '-'}`);
      return new Promise((resolve) => {
        answers.push((hostToken) => resolve({ ok: true, status: 200, json: async () => ({ hostToken }) }));
      });
    },
  });
  const summary = () => ({ id: 'l1', hostIp: '203.0.113.10', hostMode: 'public' });
  const flush = () => new Promise(setImmediate);
  relay.advertise(summary);
  const removed = relay.stopAdvertising('l1');
  relay.advertise(summary);
  await flush();
  assert.deepEqual(calls, ['POST -']);
  answers[0]('t1');
  await flush();
  assert.deepEqual(calls, ['POST -', 'DELETE Bearer t1']);
  answers[1]();
  await removed;
  await flush();
  assert.deepEqual(calls, ['POST -', 'DELETE Bearer t1', 'POST -'], 'listed anew, without the old token');
  answers[2]('t2');
  await flush();
  assert.equal(relay._hostToken, 't2');
  const stopped = relay.stopAdvertising('l1');
  await flush();
  answers[3]();
  await stopped;
});

test('a guest whose relay connection drops during a match keeps slot, tunnel and match, and returns with the same ID', async (t) => {
  const s = await setup(t);
  const { worker, bob, cara, lobby } = s;
  await launch(t, s);
  const { clientId } = bob.guestWs;
  const { guestPeerId, guestTunnel } = bob;
  const hostTunnel = lobby.tunnels.get(guestPeerId);
  const path = lobby._viewerPaths.get(cara.guestPeerId);

  worker.offline = true;
  worker.drop(clientId);
  worker.drop(cara.guestWs.clientId);
  await pass(t, 5 * MIN, 500);
  assert.equal(lobby.status, 'in_game');
  assert.equal(lobby.peers.get(guestPeerId).ws.dropped, true);
  assert.equal(lobby._findPeerEntry(guestPeerId).entry.name, 'Bob');
  assert.equal(lobby._findPeerEntry(cara.guestPeerId).entry.name, 'Cara');
  assert.equal(lobby.tunnels.get(guestPeerId), hostTunnel);
  assert.deepEqual([hostTunnel.closed, guestTunnel.closed, bob.guestTunnel === guestTunnel], [false, false, true]);
  assert.equal(lobby._viewerPaths.get(cara.guestPeerId), path);
  assert.deepEqual([bob.role, bob.matchRunner.running, cara.role], ['guest', true, 'guest']);

  bob._sendToHost({ type: 'unlock_result', ok: true, status: 'unlocked' }); // waits for the connection
  lobby.peers.get(guestPeerId).ws.send({ type: 'test_only' }); // so does this
  let got = 0;
  bob.guestWs.addEventListener('message', (ev) => { got += JSON.parse(ev.data).type === 'test_only'; });
  worker.offline = false;
  await pass(t, 31000, 500);
  assert.equal(bob.guestWs.clientId, clientId);
  assert.equal(worker.connects.at(-1).startsWith('/ws/room/'), true);
  assert.equal(lobby.peers.get(guestPeerId).ws.dropped, false);
  assert.equal(lobby._findPeerEntry(guestPeerId).entry.lastUnlockResult.status, 'unlocked');
  assert.equal(got, 1);
  const quiet = counts(worker);
  await pass(t, 5 * MIN, 500);
  assert.deepEqual(counts(worker), quiet, 'quiet again');

  await finish(t, s);
  assert.equal(bob.guestLobbyState.status, 'waiting');
  await pass(t, 3 * MIN, 500);
  assert.equal(lobby._findPeerEntry(guestPeerId).entry.name, 'Bob');
  assert.equal(lobby._findPeerEntry(cara.guestPeerId).entry.name, 'Cara');
  bob._handleLobbyAction({ action: 'chat', text: 'gg' });
  await pass(t, 500);
  assert.equal(lobby.chat.at(-1).text, 'gg');
  assert.equal(lobby.getLaunchReadiness().canLaunch, true);
});

test('a guest who does not return is removed 60 s after the match, not before', async (t) => {
  const s = await setup(t);
  const { worker, bob, lobby } = s;
  await launch(t, s);
  worker.offline = true;
  worker.drop(bob.guestWs.clientId);
  await pass(t, 3 * MIN, 500);
  await finish(t, s);
  assert.equal(lobby.getLaunchReadiness().blocker, 'Waiting for Bob to reconnect');
  await pass(t, 50000, 500);
  assert.ok(lobby.peers.has(bob.guestPeerId));
  await pass(t, 15000, 500);
  assert.equal(lobby.slots[1].type, 'open');
  assert.equal(bob.role, null, 'and the guest has given up too');
  assert.ok(bob.ui.some((m) => m.type === 'toast' && /Lost the connection to the lobby host/.test(m.message)));
});

test('the host\'s own relay connection drops during a match: nobody leaves, and the end is announced', async (t) => {
  const s = await setup(t);
  const { worker, bob, cara, lobby } = s;
  await launch(t, s);
  worker.offline = true;
  worker.drop('host');
  await pass(t, 2 * MIN, 500);
  assert.deepEqual([bob.role, cara.role, bob.guestTunnel.closed], ['guest', null, false], 'only an idle spectator gives up');
  await finish(t, s);
  worker.offline = false;
  await pass(t, 5000);
  assert.equal(bob.guestLobbyState.status, 'waiting');
  await pass(t, 2 * MIN, 500);
  assert.equal(bob.role, 'guest');
  assert.equal(lobby._findPeerEntry(bob.guestPeerId).entry.name, 'Bob');
});

test('a late report about a replaced connection does no harm', async (t) => {
  const s = await setup(t);
  const { worker, bob, lobby } = s;
  await launch(t, s);
  const { room } = [...worker.sockets].find((x) => x.id === 'host');
  const stale = (from, to) => worker.deliver([...worker.sockets].find((x) => x.room === room && x.id === to), { from, to, type: 'bye' });
  stale(bob.guestWs.clientId, 'host');
  stale('host', bob.guestWs.clientId);
  await pass(t, 2 * MIN, 500);
  assert.equal(lobby.peers.get(bob.guestPeerId).ws.dropped, false);
  assert.equal(bob.role, 'guest');
});

test('leaving on purpose takes effect at once, also during a match', async (t) => {
  const s = await setup(t);
  const { bob, cara, alice, lobby } = s;
  await launch(t, s);
  const { guestPeerId } = bob;
  const tunnel = lobby.tunnels.get(guestPeerId);
  bob.matchRunner = null;
  bob._leaveLobby();
  await pass(t, 200);
  assert.equal(lobby.peers.has(guestPeerId), false);
  assert.equal(tunnel.closed, true);

  alice._leaveLobby(); // and the host's goodbye reaches those behind the relay
  await pass(t, 200);
  assert.equal(cara.role, null);
  assert.ok(cara.ui.some((m) => m.type === 'toast' && /Host closed the lobby/.test(m.message)));
});

/** As when Windows or the user stops the app's process. Fails unless it exits within `ms`. */
async function signal(t, app, name, ms) {
  let exits = 0;
  app._exitProcess = () => { exits += 1; };
  app.exitOnSignal(name);
  app.exitOnSignal(name); // an impatient second Ctrl+C
  await pass(t, ms);
  assert.equal(exits, 1);
}
const goodbyes = (worker) => worker.messages.filter((m) => m.type === 'bye');

test('signal without a match: a guest leaves with left: true, also after an earlier match', async (t) => {
  const s = await setup(t);
  const { worker, bob, cara, lobby } = s;
  const { clientId } = cara.guestWs;
  await signal(t, cara, 'SIGTERM', 300);
  assert.deepEqual(goodbyes(worker), [{ from: clientId, to: 'host', type: 'bye', left: true }]);
  assert.equal(lobby.spectators.some((p) => p.name === 'Cara'), false);

  await launch(t, s);
  await finish(t, s);
  const { guestPeerId } = bob;
  await signal(t, bob, 'SIGINT', 300);
  assert.equal(goodbyes(worker).at(-1).left, true);
  assert.equal(lobby.peers.has(guestPeerId), false, 'not kept for 60 s as a lost connection');
});

test('signal without a match: a hosted lobby is taken off the lists and closed for its guests', async (t) => {
  const { worker, alice, bob, lobby } = await setup(t);
  assert.ok(worker.listed.has(lobby.id));
  await signal(t, alice, 'SIGHUP', 300);
  assert.equal(worker.listed.has(lobby.id), false);
  assert.ok(worker.requests.includes(`POST ${DIRECTORY}/api/lobbies/remove`));
  assert.equal(bob.role, null);
  assert.ok(bob.ui.some((m) => m.type === 'toast' && /Host closed the lobby/.test(m.message)));
});

test('signal without a match: a relay that does not answer cannot hold up the exit', async (t) => {
  const { alice } = await setup(t);
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  await signal(t, alice, 'SIGINT', 2000);
});

test('signal during a match: no left: true; the host keeps the guest as after a lost connection', async (t) => {
  const s = await setup(t);
  const { worker, bob, cara, lobby } = s;
  await launch(t, s);
  const { guestPeerId } = bob;
  const viewer = cara.guestPeerId;
  cara.liveViewer.session = { id: 1, feed: { stop() {} }, runner: { abortLaunch: async () => {} }, saveReplay() {} }; // Cara's SC2 is watching
  await signal(t, bob, 'SIGINT', 200);
  await signal(t, cara, 'SIGTERM', 200);
  assert.deepEqual(goodbyes(worker), []);
  assert.equal(lobby.status, 'in_game');
  for (const id of [guestPeerId, viewer]) assert.equal(lobby.peers.get(id).ws.dropped, true);
  assert.equal(lobby._findPeerEntry(guestPeerId).entry.name, 'Bob');
});

test('signal on the lobby host during a match: exits at once, and no left: true', async (t) => {
  const s = await setup(t);
  const { worker, alice, lobby } = s;
  await launch(t, s);
  await signal(t, alice, 'SIGHUP', 100);
  assert.deepEqual(goodbyes(worker).filter((m) => m.from === 'host'), []); // the guests' own goodbyes are real
  assert.equal(worker.listed.has(lobby.id), false, 'off the list since the launch');
});

test('ntfy.sh fallback: leaving waits until the goodbye is delivered', async () => {
  const sent = [];
  let deliver;
  const client = new RelayLobbyClient('L1', {
    wsFactory: () => ({ readyState: 1, addEventListener() {}, close() {} }),
    fetchImpl: (url, { body }) => { sent.push(JSON.parse(body)); return new Promise((resolve) => { deliver = () => resolve({ ok: true }); }); },
  });
  let done = false;
  const closing = client.close().then(() => { done = true; });
  await new Promise(setImmediate);
  assert.deepEqual([sent.length, sent[0].left, done], [1, true, false]);
  deliver();
  await closing;
});

test('before the first launch a dropped guest still leaves at once', async (t) => {
  const { worker, bob, lobby } = await setup(t);
  worker.drop(bob.guestWs.clientId);
  await pass(t, 200);
  assert.equal(lobby.slots[1].type, 'open');
  assert.equal(bob.role, null);
});

test('a guest lost during the launch itself stops it after 10 s', async (t) => {
  const s = await setup(t);
  const { worker, bob, lobby } = s;
  lobby.prepareLaunch();
  await pass(t, 500);
  worker.offline = true;
  worker.drop(bob.guestWs.clientId);
  await pass(t, 9000);
  assert.ok(lobby.peers.has(bob.guestPeerId));
  await pass(t, 2000);
  assert.equal(lobby.peers.has(bob.guestPeerId), false);
});

test('in a relayed match both PCs and a viewer can get TURN credentials from the Worker, each its own', async (t) => {
  const s = await setup(t);
  const { worker, bob, cara, lobby } = s;
  await launch(t, s);
  const before = worker.messages.length;
  const getters = {
    host: lobby.tunnels.get(bob.guestPeerId).getTurn,
    [bob.guestWs.clientId]: bob.guestTunnel.getTurn,
    [cara.guestWs.clientId]: cara.liveViewer.path._tunnel.getTurn,
  };
  const answers = Promise.all(Object.values(getters).map((get) => get()));
  assert.deepEqual(worker.messages.slice(before), Array(3).fill({ type: 'request_turn_credentials' }));
  for (const ws of worker.sockets) {
    if (ws.room) worker.deliver(ws, { type: 'turn_credentials', to: ws.id, ttl: 3600, iceServers: [{ urls: ['turn:t.test'], username: `for ${ws.id}`, credential: 'c' }] });
  }
  await pass(t, 200);
  assert.deepEqual((await answers).map((c) => c.username), Object.keys(getters).map((id) => `for ${id}`));

  bob.guestTunnel.onStats({ mode: 'turn_fec', path: 'Relayed (TURN)', pingMs: 80, recoveredPackets: 0 });
  assert.equal(bob.connectionPath, 'Relayed (TURN)');
  assert.ok(bob.ui.some((m) => m.type === 'connection_path' && m.connectionPath === 'Relayed (TURN)'));
  lobby.tunnels.get(bob.guestPeerId).onStats({ mode: 'turn_fec', path: 'Relayed (TURN)', pingMs: 80, recoveredPackets: 0 });
  assert.equal(lobby._findPeerEntry(bob.guestPeerId).entry.connectionPath, 'Relayed (TURN)');
  assert.ok(lobby.chat.some((c) => /goes through a TURN relay/.test(c.text)));
});

test('a connection that stays for the result screens costs the relay nothing', async (t) => {
  const s = await setup(t);
  const { worker, bob, lobby } = s;
  await launch(t, s);
  const tunnel = lobby.tunnels.get(bob.guestPeerId);
  lobby.turn = null; // without an SC2 nothing can verify it, and the launch would count as aborted
  lobby.endMatch(lobby.launchId, 'Match finished.');
  await pass(t, 1000);
  assert.deepEqual([lobby.status, tunnel.closed, lobby.tunnels.get(bob.guestPeerId)], ['waiting', false, tunnel]);
  const before = worker.messages.length;
  for (let i = 0; i < 20; i++) tunnel.onStats({ mode: 'direct_udp_fec', pingMs: 20 + 10 * (i % 2), recoveredPackets: 0 });
  await new Promise(setImmediate);
  assert.equal(worker.messages.length, before);
  lobby.sc2Closed('host', lobby.launchId);
  assert.equal(tunnel.closed, false);
  bob._sendToHost({ type: 'sc2_closed', launchId: lobby.launchId });
  await pass(t, 500);
  assert.equal(tunnel.closed, true, 'both SC2s are closed');
});

/** Real match runners on a fake SC2, whose game clock runs until the player leaves the result screen. */
function fakeSc2(t) {
  const games = [];
  t.mock.method(SC2MatchRunner.prototype, 'launchMatch', async function launchMatch({ isHost, mapName }) {
    const game = { runner: this, open: true, status: Status.in_game, onResultScreen: true, clock: 60 };
    game.openAtStart = games.filter((g) => g.open).map((g) => g.runner);
    this.running = true;
    this.client = {
      ping: async () => ({ status: game.status }),
      observation: async () => ({}),
      leaveGame: async () => {},
      quit: async () => { game.open = false; },
      close() { this.closed = true; },
    };
    this._readGameClock = async () => (game.onResultScreen ? game.clock++ : game.clock);
    games.push(game);
    if (isHost) this.emit('created', { mapName });
    this.emit('status', { phase: 'in_game', message: 'Match started!' });
    this._startMatchMonitor({ mapName, autoSaveReplay: false, myPlayerId: 1 });
  });
  const of = (app) => games.find((g) => g.runner === app.matchRunner);
  const start = async ({ alice, bob }) => {
    const launching = alice._hostLaunchMatch(); // may first wait for an old SC2 to close
    await pass(t, 2000);
    await launching;
    for (let i = 0; i < 300 && !(of(alice) && of(bob)); i++) await pass(t, 100);
    await pass(t, 1000);
  };
  return { of, start };
}

test('a rematch closes the result screen that the guest still has open, and works', async (t) => {
  const s = await setup(t);
  const { alice, bob, lobby } = s;
  const saved = [];
  bob.configStore.addMatchRecord = (record) => saved.push(record);
  delete bob._guestLaunchMatch; // the real one
  const sc2 = fakeSc2(t);
  await sc2.start(s);
  const [aliceFirst, bobFirst] = [sc2.of(alice), sc2.of(bob)];
  aliceFirst.status = bobFirst.status = Status.ended;
  await pass(t, 2000);
  aliceFirst.onResultScreen = false; // Bob stays
  await pass(t, 6000);
  assert.deepEqual([aliceFirst.open, bobFirst.open, lobby.status], [false, true, 'waiting']);

  await assert.rejects(alice._hostLaunchMatch(), /to click Ready/, 'nobody is pulled off their result unasked');
  assert.equal(bobFirst.open, true);
  alice._handleLobbyAction({ action: 'set_ready', ready: true });
  bob._handleLobbyAction({ action: 'set_ready', ready: true });
  await pass(t, 1000);
  await sc2.start(s);
  const second = sc2.of(bob);
  assert.notEqual(second, bobFirst);
  assert.equal(bobFirst.open, false);
  assert.ok(!second.openAtStart.includes(bobFirst.runner), 'never two SC2s on one PC');
  assert.equal(saved.length, 1, 'the first match is in the history');
  await pass(t, 6000);
  assert.ok(second.open && bob.matchRunner === second.runner && !bob.guestTunnel.closed);
  assert.equal(lobby.status, 'in_game');
});

test('hosting a new lobby from the result screen: launching closes it first, and the match works', async (t) => {
  const s = await setup(t);
  const { alice, bob } = s;
  delete bob._guestLaunchMatch;
  const sc2 = fakeSc2(t);
  await sc2.start(s);
  const [aliceFirst, bobFirst] = [sc2.of(alice), sc2.of(bob)];
  aliceFirst.status = bobFirst.status = Status.ended;
  await pass(t, 2000);
  alice._leaveLobby();
  await pass(t, 1000);
  await alice._hostLobby({ mapRelativePath: '' });
  await pass(t, 500);
  const joined = bob._joinLobby({ lobbyId: alice.lobbyHost.id, preferRole: '' });
  await pass(t, 1000);
  await joined;
  alice._handleLobbyAction({ action: 'set_ready', ready: true });
  bob._handleLobbyAction({ action: 'set_ready', ready: true });
  await pass(t, 1000);
  assert.ok(aliceFirst.open && bobFirst.open);

  await sc2.start(s);
  const second = sc2.of(alice);
  assert.notEqual(second, aliceFirst);
  assert.deepEqual([aliceFirst.open, bobFirst.open], [false, false]);
  assert.ok(!second.openAtStart.includes(aliceFirst.runner));
  await pass(t, 6000);
  assert.ok(second.open && alice.matchRunner === second.runner);
  assert.equal(alice.lobbyHost.status, 'in_game');
});
