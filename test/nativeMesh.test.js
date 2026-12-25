'use strict';

const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { TurnCoordinator, startObserverGate, startObserverAttach, fitsTurn } = require('../src/sc2/turnInterval');
const { meshPortSets, edgePorts, portConfigFor, LobbyAnnouncer, LocalMeshRelay } = require('../src/net/nativeMesh');
const { LobbyHost } = require('../src/net/lobbyHost');
const { StreamReader, streamBytes } = require('../src/net/observerStream');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { SC2MatchRunner, buildPortConfig } = require('../src/sc2/launcher');
const { LocalAppDaemon } = require('../src/server');

const rtt = (medianMs, p90Ms = medianMs) => ({ medianMs, p90Ms });
const tick = (ms = 5) => new Promise((r) => { setTimeout(r, ms); });
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await tick(10);
  }
}

// --- Agreement between three PCs ---

function trio({ gateSide = 'host', negotiable = true, peer = {}, observer = {}, edges = {}, ...extra } = {}) {
  const sent = [];
  const aborts = [];
  const e = { players: rtt(150), lo: rtt(120), po: rtt(140), ...edges };
  const answer = (side, over) => (m) => {
    sent.push([side, m]);
    if (m.type === 'turn_propose' && over) {
      setImmediate(() => c.handlePeer({ type: 'turn_accept', launchId: 'L', turnMs: m.turnMs, ok: true, ...over }, side));
    }
  };
  const c = new TurnCoordinator({
    launchId: 'L', peerId: 'p', observerId: 'o', negotiable, gateSide, rttWaitMs: 40, acceptWaitMs: 40, peerVerifyWaitMs: 40,
    send: answer('peer', peer), sendObserver: answer('observer', observer), onAbort: (a) => aborts.push(a), ...extra,
  });
  c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: e.players, meshRtt: e.po }, 'peer');
  c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: e.lo, meshRtt: e.po }, 'observer');
  const negotiate = (check = { ok: true }) => c.negotiate({
    measureLocal: async () => e.players, measureObserver: async () => e.lo, localCheck: async () => check,
  });
  const to = (side) => sent.filter(([s]) => s === side).map(([, m]) => m);
  return { c, aborts, negotiate, to };
}

test('three PCs: the players pick the turn length, the Observer has to fit it', async () => {
  let k = trio();
  assert.equal(await k.negotiate(), 100);
  assert.equal(k.c.observer, true);
  for (const side of ['peer', 'observer']) {
    assert.deepEqual(k.to(side).map((m) => m.type), ['turn_propose', 'turn_commit']);
    assert.deepEqual([k.to(side)[1].turnMs, k.to(side)[1].nativeObserver], [100, true]);
  }

  k = trio({ negotiable: false, edges: { players: rtt(0), lo: rtt(0), po: rtt(0) } });
  assert.equal(await k.negotiate(), 62);
  assert.equal(k.c.observer, true, 'the default turn length is fine too');

  assert.deepEqual([fitsTurn(rtt(100), 62), fitsTurn(rtt(101), 62), fitsTurn(rtt(275), 150), fitsTurn(rtt(276), 150)], [true, false, true, false]);
  const no = { ok: false, reason: 'blocked' };
  for (const [opts, check, turnMs, why] of [
    [{ edges: { lo: rtt(200) } }, undefined, 100, /too slow.*200 ms, limit 165 ms/],
    [{ edges: { po: rtt(200) } }, undefined, 100, /too slow/],
    [{ edges: { players: rtt(40) } }, undefined, 62, /limit 100 ms/],
    [{ edges: { po: null } }, undefined, 100, /no direct connection to both/],
    [{ edges: { players: null } }, undefined, 62, /between the players/],
    [{ observer: no }, undefined, 100, /their PC: blocked/],
    [{ observer: null }, undefined, 100, /their PC: did not answer/],
    [{ peer: no }, undefined, 62, /other player: blocked/],
    [{ peer: null }, undefined, 62, /other player did not answer/],
    [{}, no, 62, /lobby host: blocked/],
  ]) {
    k = trio(opts);
    assert.equal(await k.negotiate(check), turnMs, String(why));
    assert.equal(k.c.observer, false);
    assert.match(k.c.observerReason, why);
    const last = k.to('observer').at(-1);
    assert.deepEqual([last.type, last.nativeObserver], ['turn_commit', false]);
    assert.match(last.observerReason, why);
    k.c.handlePeer({ type: 'turn_result', launchId: 'L', ok: false }, 'observer');
    assert.equal(k.aborts.length, 0, 'a refused Observer cannot stop the match');
  }

  // At 62 ms a lobby host who plays as SC2 Guest needs no helper.
  k = trio({ negotiable: false, gateSide: 'peer', edges: { players: rtt(20), lo: rtt(20), po: rtt(20) } });
  assert.equal(await k.negotiate(no), 62);
  assert.equal(k.c.observer, true);
});

test('three PCs: every one confirms the same value, or all three stop once', async () => {
  const good = { ok: true, turnMs: 100 };
  const result = (k, side, r) => k.c.handlePeer({ type: 'turn_result', launchId: 'L', ...r }, side);

  let k = trio();
  await k.negotiate();
  k.c.report('host', good);
  result(k, 'peer', good);
  assert.equal(k.c.view().phase, 'agreed', 'still waiting for the Observer');
  result(k, 'observer', good);
  assert.equal(k.c.view().phase, 'verified');
  result(k, 'observer', { ok: false, error: 'closed later' });
  assert.equal(k.aborts.length, 0);

  // 62 ms: the start gate and the Observer report, the other player runs no helper.
  k = trio({ negotiable: false, gateSide: 'peer', edges: { players: rtt(9), lo: rtt(9), po: rtt(9) } });
  await k.negotiate();
  result(k, 'peer', { ok: true, turnMs: 62 });
  result(k, 'observer', { ok: true, turnMs: 62 });
  assert.equal(k.c.view().phase, 'verified');

  for (const [act, why] of [
    [(x) => result(x, 'observer', { ok: true, turnMs: 150 }), /observer's PC: value mismatch/],
    [(x) => result(x, 'peer', { ok: false, error: 'hold_missed' }), /other player's PC: hold_missed/],
    [(x) => { x.c.report('host', good); result(x, 'peer', good); }, /Not every PC/],
  ]) {
    k = trio();
    await k.negotiate();
    act(k);
    await tick(70);
    assert.equal(k.aborts.length, 1);
    assert.match(k.aborts[0].reason, why);
    assert.deepEqual([k.aborts[0].fallback, k.aborts[0].observer], [true, true]);
    for (const side of ['peer', 'observer']) {
      assert.equal(k.to(side).filter((m) => m.type === 'launch_abort').length, 1);
    }
  }
});

/** Two PCs plus the lobby host's own Virtual Observer. */
function virtualPair({ negotiable = true, players = rtt(150), gateSide = 'host', answer = {}, ...extra } = {}) {
  const sent = [];
  const aborts = [];
  const c = new TurnCoordinator({
    launchId: 'L', peerId: 'p', virtualObserver: true, negotiable, gateSide, rttWaitMs: 40, acceptWaitMs: 40, peerVerifyWaitMs: 40,
    send: (m) => {
      sent.push(m);
      if (m.type === 'turn_propose' && answer) setImmediate(() => c.handlePeer({ type: 'turn_accept', launchId: 'L', turnMs: m.turnMs, ok: true, ...answer }));
    },
    onAbort: (a) => aborts.push(a), ...extra,
  });
  if (players) c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: players });
  const negotiate = (opts) => c.negotiate({ measureLocal: async () => players, localCheck: async () => ({ ok: true }), ...opts });
  return { c, sent, aborts, negotiate };
}

test('Virtual Observer: the players alone pick the turn length, and it must have started too', async () => {
  for (const [ping, turnMs] of [[20, 62], [150, 100], [250, 150]]) {
    const k = virtualPair({ players: rtt(ping) });
    assert.equal(await k.negotiate(), turnMs);
    assert.equal(k.c.observer, true);
    assert.deepEqual(k.sent.map((m) => [m.type, m.nativeObserver]), [['turn_propose', true], ['turn_commit', true]]);
    k.c.report('host', { ok: true, turnMs });
    if (turnMs !== 62) k.c.handlePeer({ type: 'turn_result', launchId: 'L', ok: true, turnMs });
    assert.equal(k.c.view().phase, 'agreed', 'the match state is not out yet');
    k.c.handlePeer({ type: 'turn_result', launchId: 'L', ok: true, turnMs }, 'observer');
    assert.equal(k.c.view().phase, 'agreed', 'no peer can speak for it');
    k.c.report('observer', { ok: true, turnMs });
    assert.equal(k.c.view().phase, 'verified');
  }
  const unknown = virtualPair({ players: null });
  assert.equal(await unknown.negotiate(), 62);
  assert.equal(unknown.c.observer, true, 'an unknown RTT is no reason against it');

  for (const [opts, negotiation, why] of [
    [{}, { prepareObserver: async () => { throw new Error('port taken'); } }, /port taken/],
    [{ players: rtt(20) }, { localCheck: async () => ({ ok: false, reason: 'no helper' }) }, /lobby host: no helper/],
    [{ players: rtt(20), answer: { ok: false, reason: 'blocked' } }, {}, /other player: blocked/],
    [{ players: rtt(20), answer: null }, {}, /did not answer/],
  ]) {
    const k = virtualPair(opts);
    await k.negotiate(negotiation);
    assert.equal(k.c.observer, false);
    assert.match(k.c.observerReason, why);
    assert.equal(k.sent.at(-1).nativeObserver, false);
  }
  // The observer never reports: both PCs stop once.
  const k = virtualPair({ players: rtt(20) });
  await k.negotiate();
  k.c.report('host', { ok: true, turnMs: 62 });
  await tick(70);
  assert.deepEqual(k.aborts.map((a) => [a.fallback, a.observer]), [[true, true]]);
});

test('the helper starters pass the turn length and check the final status', async () => {
  const run = (start, res) => {
    let call;
    const h = start({
      pid: 7, baseBuild: 98745, turnMs: 62, logPath: null, ensureRuntime: async () => ({ pythonExe: 'py' }),
      runHelper: async (exe, cmd, args, { onEvent, timeoutMs }) => { call = [cmd, args.at(-1), timeoutMs]; onEvent({ event: 'armed' }); return res; },
    });
    return h.result.then((r) => ({ r, call }));
  };
  const gate = await run(startObserverGate, { ok: true, status: 'started', turnMs: 62 });
  assert.deepEqual([gate.r.ok, gate.call[0], gate.call[1]], [true, 'observer-gate', '62']);
  const attach = await run(startObserverAttach, { ok: true, status: 'exited' });
  assert.deepEqual([attach.r.ok, attach.call[0], attach.call[2]], [true, 'observer-attach', 0], 'no time limit: it stays for the whole match');
  assert.equal((await run(startObserverGate, { ok: true, status: 'exited' })).r.ok, false);
});

// --- Network ---

test('port sets: each SC2 gets only its own client set', () => {
  const cfg = buildPortConfig(6100, 2);
  const sets = meshPortSets(cfg);
  const all = Object.values(sets).flatMap((s) => [s.gamePort, s.basePort]);
  assert.equal(new Set(all).size, 6);
  assert.deepEqual(portConfigFor(cfg, 'host').clientPorts, [sets.guest]);
  assert.deepEqual(portConfigFor(cfg, 'observer').clientPorts, [sets.observer]);
  assert.deepEqual(edgePorts(sets, 'guest', 'observer'), { bind: sets.observer, target: sets.guest });
});

test('announcement copies repeat until the Observer answers, and stop when the lobby closes', async () => {
  const sent = [];
  const a = new LobbyAnnouncer((m) => sent.push(m[0]));
  a.handle(Buffer.from([0x05, 1]));
  a.handle(Buffer.from([0x01, 1]));
  await tick(900);
  assert.ok(sent.length >= 2 && sent.every((t) => t === 1), String(sent));
  a.answered();
  const n = sent.length;
  await tick(450);
  assert.equal(sent.length, n);
  const b = new LobbyAnnouncer((m) => sent.push(m[0]));
  b.handle(Buffer.from([0x01]));
  b.handle(Buffer.from([0x03]));
  await tick(450);
  assert.equal(sent.length, n + 1);
});

function udp(port) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const got = [];
    socket.on('message', (m, from) => got.push({ text: m.toString(), port: from.port }));
    socket.once('error', reject);
    socket.bind(port, '127.0.0.1', () => resolve({ socket, got, send: (text, to) => socket.send(text, to, '127.0.0.1') }));
  });
}

test('one-PC relay: both joiners reach Host, and the Observer hears the announcement', async (t) => {
  const cfg = buildPortConfig(6120, 2);
  const relay = new LocalMeshRelay(cfg);
  await relay.start();
  const sets = meshPortSets(cfg);
  const ends = { host: await udp(sets.host.gamePort), guest: await udp(sets.guest.gamePort), observer: await udp(sets.observer.gamePort) };
  t.after(() => { relay.stop(); Object.values(ends).forEach((e) => e.socket.close()); });
  const { host, guest, observer } = ends;

  host.send('\x01hello', relay.portConfigFor('host').clientPorts[0].gamePort);
  await until(() => guest.got.length && observer.got.length, 'announcement');
  assert.equal(guest.got[0].text, '\x01hello');
  assert.equal(guest.got[0].port, relay.portConfigFor('guest').serverPorts.gamePort);
  assert.equal(observer.got[0].port, relay.portConfigFor('observer').serverPorts.gamePort);
  observer.send('join', observer.got[0].port);
  await until(() => host.got.length, 'answer');
  host.send('welcome', host.got[0].port);
  await until(() => observer.got.some((m) => m.text === 'welcome'), 'reply');
  assert.equal(guest.got.length, 1, 'only for the Observer');
});

/** Three PCs on one: each has its own copy of the port sets, tunnels only meet over "WAN" UDP. */
async function meshOfThree(t, { base, loss = 0, silenceMs = 0 }) {
  const roles = ['host', 'guest', 'observer'];
  const pcs = Object.fromEntries(roles.map((r, i) => [r, { sets: meshPortSets(buildPortConfig(base + 20 * i, 2)), tunnels: {}, silent: [] }]));
  let wan = base + 70;
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  for (const [a, b] of [['host', 'guest'], ['host', 'observer'], ['guest', 'observer']]) {
    const make = (mine, other, role) => {
      const tun = new SC2Tunnel({
        role, ports: edgePorts(pcs[mine].sets, mine, other), wanUdpPort: wan++, relayMode: true, lanCandidates: true, silenceMs,
        onSilent: () => pcs[mine].silent.push(other),
        // As mesh_signal does; "LAN" is loopback here, so that no firewall is involved.
        sendControl: (m) => {
          if (m.type === 'tunnel_candidates') pcs[other].tunnels[mine].handleMessage({ ...m, list: [{ ip: '127.0.0.1', port: tun.wanUdp.address().port }, { ip: 'bad', port: 1 }] });
        },
      });
      pcs[mine].tunnels[other] = tun;
      t.after(() => tun.stop());
      return tun;
    };
    const pair = [make(a, b, 'host'), make(b, a, 'guest')];
    for (const tun of pair) {
      await tun.start();
      const send = tun.wanUdp.send.bind(tun.wanUdp);
      tun.wanUdp.send = (...args) => { if (random() >= loss) send(...args); };
    }
  }
  const edges = roles.flatMap((r) => Object.values(pcs[r].tunnels));
  await until(() => edges.every((e) => e.directUdpReady), 'hole punch');
  return pcs;
}

test('mesh of three: TCP and UDP on every edge survive 5% loss; a failed bind gives no RTT', async (t) => {
  const pcs = await meshOfThree(t, { base: 6200, loss: 0.05 });
  const payload = Buffer.alloc(60000, 'sc2');
  for (const [from, to] of [['guest', 'host'], ['observer', 'host'], ['observer', 'guest']]) {
    const server = net.createServer((s) => s.pipe(s));
    await new Promise((r) => { server.listen(pcs[to].sets[to].basePort, '127.0.0.1', r); });
    const client = net.connect(pcs[from].sets[to].basePort, '127.0.0.1');
    let got = 0;
    client.on('data', (d) => { got += d.length; });
    client.write(payload);
    await until(() => got === payload.length, `${from} -> ${to} TCP, got ${got}`, 20000);
    client.destroy();
    server.close();

    const a = await udp(pcs[from].sets[from].gamePort);
    const b = await udp(pcs[to].sets[to].gamePort);
    for (let i = 0; i < 60; i++) { a.send(`p${i}`, pcs[from].sets[to].gamePort); await tick(4); }
    await until(() => b.got.length >= 57, `${from} -> ${to} UDP, got ${b.got.length}`);
    assert.equal(b.got[0].port, pcs[to].sets[from].gamePort, 'looks like it came from the other SC2');
    a.socket.close();
    b.socket.close();
    assert.ok((await pcs[from].tunnels[to].measureRtt()).length >= 6);
  }

  const taken = new SC2Tunnel({
    role: 'host', ports: edgePorts(pcs.host.sets, 'host', 'guest'), wanUdpPort: 6299, relayMode: true, sendControl: () => {},
  });
  await assert.rejects(taken.start());
  assert.equal((await taken.measureRtt())?.length || 0, 0);
  taken.stop();
});

test('an Observer who vanishes is noticed by both players within seconds, once', async (t) => {
  const pcs = await meshOfThree(t, { base: 6320, silenceMs: 1200 });
  await tick(1500);
  assert.deepEqual([pcs.host.silent, pcs.guest.silent, pcs.observer.silent], [[], [], []], 'pings keep a quiet path alive');
  Object.values(pcs.observer.tunnels).forEach((e) => { e.wanUdp.send = () => {}; });
  await tick(3000);
  assert.deepEqual([pcs.host.silent, pcs.guest.silent], [['observer'], ['observer']]);
});

// --- Lobby and daemon ---

function wsFor(port, hello) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const got = [];
    ws.addEventListener('message', (e) => { if (typeof e.data === 'string') got.push(JSON.parse(e.data)); });
    ws.addEventListener('error', reject, { once: true });
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'hello', hasMap: true, guestHelperStatus: { helperState: 'ok' }, turnScaling: 1, nativeObserver: 2, viewerStream: 1, leadObserver: 1, ...hello }));
      resolve({ ws, got, send: (m) => ws.send(JSON.stringify(m)), last: (type) => got.filter((m) => m.type === type).at(-1) });
    }, { once: true });
  });
}

async function lobby(t, { lobbyPort, base, player = {}, observer = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-mesh-'));
  const fullPath = path.join(dir, 'm.SC2Map');
  fs.writeFileSync(fullPath, 'MAP');
  const host = new LobbyHost({
    name: 'N', hostName: 'H', hostIp: '127.0.0.1', lobbyPort, baseGamePort: base, maxPlayers: 2,
    map: { name: 'M', fileName: 'm.SC2Map', relativePath: 'm.SC2Map', fullPath, size: 3 },
  });
  const port = await host.start();
  host.setHostHelperStatus?.({ canRunHelper: true, helperState: 'ok' });
  host.slots[0].helperState = 'ok';
  host.hostHelperState = 'ok';
  const p = await wsFor(port, { name: 'P', race: 'Zerg', ...player });
  await until(() => p.last('welcome'), 'welcome P');
  const o = await wsFor(port, { name: 'O', preferRole: 'observer', ...observer });
  await until(() => o.last('welcome'), 'welcome O');
  p.send({ type: 'set_ready', ready: true });
  await until(() => host.getLaunchReadiness().canLaunch, 'ready');
  t.after(() => { p.ws.close(); o.ws.close(); host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { host, p, o };
}

/** The player's part of the agreement; the spectator has none. */
async function admit({ host, p }) {
  const payload = host.prepareLaunch();
  const { launchId } = payload;
  await until(() => p.last('launch_prepare')?.launchId === launchId, 'prepare');
  const done = host.negotiateTurnInterval(payload, { localCheck: async () => ({ ok: true }) });
  p.send({ type: 'turn_rtt', launchId, rtt: rtt(0) });
  await until(() => p.last('turn_propose')?.launchId === launchId, 'propose');
  p.send({ type: 'turn_accept', launchId, turnMs: 62, ok: true });
  assert.equal(await done, 62);
  return payload;
}

const view = (host) => host.spectators[0].view;
const canListen = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});
const readyAgain = async ({ host, p }) => {
  p.send({ type: 'set_ready', ready: true });
  await until(() => host.getLaunchReadiness().canLaunch, 'ready again');
};

test('LobbyHost: a launch with a spectator has a Virtual Observer, and the match end releases it', async (t) => {
  const l = await lobby(t, { lobbyPort: 7890, base: 6400 });
  const { host, p, o } = l;
  const voPort = 6400 + 6;
  const relayTcp = 6400 + 13;
  const payload = await admit(l);
  const first = host.virtual.observer;
  assert.equal(payload.native.role, 'host');
  assert.equal(host.turn.observer, true);
  const forPlayer = p.last('launch_prepare').native;
  assert.deepEqual([forPlayer.role, forPlayer.samePc, forPlayer.extraTcp], ['guest', true, null]);
  assert.equal(forPlayer.portConfig.serverPorts.basePort, relayTcp, 'the Guest goes through the relay');
  await until(() => p.last('turn_commit'), 'commit');
  assert.deepEqual([p.last('turn_propose').nativeObserver, p.last('turn_commit').nativeObserver], [true, true]);
  assert.deepEqual([await canListen(voPort), await canListen(relayTcp)], [false, false]);
  assert.equal(o.last('launch_prepare') || o.last('turn_commit'), undefined, 'the spectator is not part of the launch');

  assert.equal(view(host).mode, 'live');
  await until(() => o.last('observer_launch'), 'live view');
  assert.deepEqual([o.last('observer_launch').turnMs, o.last('observer_launch').map.name], [62, 'M']);
  host.signalJoinGame(payload);
  await until(() => p.last('launch_join'), 'start');

  // Verified needs the start gate and the observer.
  host.turn.report('host', { ok: true, turnMs: 62 });
  assert.equal(host.turn.view().phase, 'agreed');
  first.started = true;
  first.emit('started');
  assert.equal(host.turn.view().phase, 'verified');

  // The spectator leaves: nothing changes for the match.
  o.ws.close();
  await until(() => host.spectators.length === 0, 'spectator gone');
  assert.equal(host.virtual.observer, first);
  assert.equal(first.stopped, false);

  // The other player may still need its turns, so it stays until both SC2s are gone.
  host.resetToWaiting('Match finished');
  assert.deepEqual([host.virtual, first.stopped], [null, false]);
  host.resetToWaiting('again');
  assert.equal(first.stopped, false);
  first.emit('closed');
  assert.deepEqual([first.stopped, host._lingering], [true, null]);
  await tick();
  assert.deepEqual([await canListen(voPort), await canListen(relayTcp)], [true, true]);

  // Without spectators, the launch is as before.
  await readyAgain(l);
  const plain = host.prepareLaunch();
  assert.deepEqual([host.virtual, plain.negotiateTurn, plain.native], [null, false, undefined]);
  await until(() => p.last('launch_prepare').launchId === plain.launchId, 'prepare');
  assert.equal(p.last('launch_prepare').native, undefined);
});

test('LobbyHost: a new launch, an abort and closing the lobby release the observer at once', async (t) => {
  const l = await lobby(t, { lobbyPort: 7891, base: 6420 });
  const { host, p } = l;
  await admit(l);
  let { observer } = host.virtual;
  host.resetToWaiting('stopped before the start');
  assert.equal(observer.stopped, true, 'an unconfirmed launch does not linger');
  await until(() => p.last('launch_abort'), 'the other PC stops too');

  await readyAgain(l);
  await admit(l);
  ({ observer } = host.virtual);
  observer.started = true;
  observer.emit('started');
  host.turn.report('host', { ok: true, turnMs: 62 });
  host.resetToWaiting('Match finished');
  assert.equal(observer.stopped, false);
  await readyAgain(l);
  const next = await admit(l); // needs the same ports
  assert.equal(observer.stopped, true);
  assert.equal(next.native?.role, 'host');

  // The observer cannot join: every PC stops, and the next launch goes without one.
  const aborted = new Promise((r) => { host.once('turn_abort', r); });
  host.virtual.observer._fail('no lobby');
  assert.match((await aborted).reason, /Virtual Observer could not join: no lobby/);
  await until(() => p.last('launch_abort')?.launchId === next.launchId, 'abort to the player');
  host.resetToWaiting('stopped');
  await readyAgain(l);
  const plain = host.prepareLaunch();
  assert.deepEqual([host.virtual, plain.negotiateTurn], [null, false]);
  assert.match(view(host).reason, /earlier launch in this lobby failed.*no lobby/);

  host._nativeFallbackReason = null;
  host.resetToWaiting('stopped');
  await readyAgain(l);
  await admit(l);
  ({ observer } = host.virtual);
  host.close();
  assert.equal(observer.stopped, true);
});

test('LobbyHost: viewers join at the start or later, end alone, and get the whole match', async (t) => {
  const l = await lobby(t, { lobbyPort: 7893, base: 6480 });
  const { host, p, o } = l;
  assert.equal(host.getState().spectators[0].view.mode, 'live', 'shown before the launch');
  const listen = (who) => {
    who.ws.binaryType = 'arraybuffer';
    who.records = () => new StreamReader().push(Buffer.concat(who.bytes)).map((x) => x.record.type);
    who.bytes = [];
    who.ws.addEventListener('message', (e) => { if (typeof e.data !== 'string') who.bytes.push(streamBytes(Buffer.from(e.data))); });
    return who;
  };
  listen(o);
  const payload = await admit(l);
  const { observer } = host.virtual;
  const gone = (n) => ({ type: 'closed', member: 'guest', turn: n });
  observer.history.append(gone(1));
  await until(() => o.last('observer_launch'), 'launch');
  await tick(80);
  assert.equal(o.bytes.length, 0, 'nothing before they are ready');
  o.send({ type: 'observer_ready', stream: 999 });
  o.send({ type: 'observer_ready', stream: o.last('observer_launch').stream });
  await until(() => o.bytes.length === 1, 'first record');
  host.signalJoinGame(payload);
  host.turn.report('host', { ok: true, turnMs: 62 });
  observer.started = true;
  observer.emit('started');

  // One comes during the match, without the map at first.
  const late = listen(await wsFor(7893, { name: 'Late', preferRole: 'caster', hasMap: false }));
  t.after(() => late.ws.close());
  await until(() => host.spectators.length === 2, 'late');
  assert.deepEqual(host.spectators[1].view, { mode: 'checking', reason: 'getting the map' });
  late.send({ type: 'map_synced' });
  await until(() => late.last('observer_launch'), 'late launch');
  late.send({ type: 'observer_ready', stream: late.last('observer_launch').stream });
  await until(() => late.bytes.length === 1, 'from the first record');

  // The first one's SC2 fails: only their view ends, with the reason.
  o.send({ type: 'observer_left', stream: o.last('observer_launch').stream, failed: true, reason: 'no luck' });
  await until(() => view(host).mode === 'closed', 'ended');
  assert.deepEqual([view(host).reason, host.spectators[1].view.mode], ['no luck', 'live']);
  assert.match(host.chat.at(-1).text, /live view of O ended: no luck/);
  assert.equal(observer.stopped, false);
  host._syncViewers();
  assert.equal(host._viewers.size, 1, 'and they are not started again');

  // The match ends. The late one still gets the rest, then the end.
  host.resetToWaiting('Match finished');
  observer.history.append(gone(2));
  observer.emit('closed');
  await until(() => late.records().at(-1) === 'end', 'complete');
  assert.deepEqual(late.records(), ['closed', 'closed', 'end']);
  assert.equal(late.last('observer_stop'), undefined);
  assert.equal(host._viewers.size, 0);

  // A stopped launch tells the viewers; kicking one ends their stream.
  await readyAgain(l);
  await admit(l);
  host.assignPeerRole('host', host.spectators[1].peerId, 'kick');
  assert.equal(host._viewers.size, 1);
  host.resetToWaiting('stopped');
  await until(() => o.last('observer_stop')?.reason === 'stopped', 'told');
  assert.equal(host._viewers.size, 0);
});

test('LobbyHost: a spectator from the relay gets a direct path or UNAVAILABLE, never match data by relay', async (t) => {
  const l = await lobby(t, { lobbyPort: 7894, base: 6500 });
  const { host } = l;
  const [spec] = host.spectators;
  const peer = host.peers.get(spec.peerId);
  const sent = [];
  peer.ws = { isRelay: true, send: (m) => { assert.equal(Buffer.isBuffer(m), false, 'no binary data'); sent.push(m); } };
  const of = (type) => sent.filter((m) => m.type === type);
  host._syncViewers();
  assert.match(of('observer_path')[0].token, /^[0-9a-f]{32}$/);
  assert.deepEqual(host.getState().spectators[0].view, { mode: 'checking', reason: 'testing the direct connection' });

  // Still unknown at the launch: the players start anyway, and the viewer follows once it works.
  await admit(l);
  assert.equal(view(host).mode, 'checking');
  assert.equal(of('observer_launch').length, 0);
  const path = host._viewerPaths.get(spec.peerId);
  path._set('ok');
  assert.deepEqual([view(host).mode, of('observer_launch').length], ['live', 1]);
  path._set('blocked');
  assert.deepEqual([view(host).mode, host.virtual.observer.stopped], ['closed', false], 'ENDED, and the match goes on');
  assert.match(view(host).reason, /direct connection was lost/);
  assert.equal(of('observer_stop').length, 1);

  // Back in the lobby it is tried again, with another token. Blocked then means no observer.
  host.resetToWaiting('stopped');
  assert.equal(of('observer_path').length, 2);
  assert.notEqual(of('observer_path')[1].token, of('observer_path')[0].token);
  host._viewerPaths.get(spec.peerId)._set('blocked');
  const blocked = { mode: 'unavailable', reason: 'no direct connection to the lobby host' };
  assert.deepEqual(host.getState().spectators[0].view, blocked, 'shown before the launch');
  await readyAgain(l);
  assert.equal(host.prepareLaunch().launchId.length > 0 && host.virtual, null);
  assert.deepEqual(view(host), blocked);
  assert.equal(host.chat.filter((c) => /O cannot watch this match live: no direct connection/.test(c.text)).length, 1);
});

test('LobbyHost: a path that fails during the launch gives UNAVAILABLE, told once', async (t) => {
  const l = await lobby(t, { lobbyPort: 7889, base: 6620 });
  const { host, p } = l;
  const [spec] = host.spectators;
  const sent = [];
  host.peers.get(spec.peerId).ws = { isRelay: true, send: (m) => sent.push(m) };
  host._syncViewers();
  const admitted = admit(l);
  await until(() => p.last('turn_propose'), 'the launch goes on');
  assert.equal(view(host).mode, 'checking');
  host._viewerPaths.get(spec.peerId)._set('blocked');
  assert.equal((await admitted).native.role, 'host', 'the players start as agreed');
  assert.deepEqual(view(host), { mode: 'unavailable', reason: 'no direct connection to the lobby host' });
  assert.equal(host.chat.filter((c) => /cannot watch this match live/.test(c.text)).length, 1);
  assert.equal(sent.some((m) => m.type === 'observer_launch'), false);
});

test('LobbyHost: without a second player a spectator waits, unless they could not watch anyway', async (t) => {
  const { host, p } = await lobby(t, { lobbyPort: 7888, base: 6640 });
  p.ws.close();
  await until(() => host.slots[1].type === 'open', 'player gone');
  const shown = () => host.getState().spectators[0].view;
  assert.deepEqual(shown(), { mode: 'checking', reason: 'waiting for a second player' });
  host.spectators[0].helperState = 'blocked_sac';
  assert.equal(shown().mode, 'unavailable');
  assert.match(shown().reason, /helper is not available on their PC/);
});

test('LobbyHost: a taken observer port means no observer, not a failed launch', async (t) => {
  const l = await lobby(t, { lobbyPort: 7892, base: 6440 });
  const busy = net.createServer();
  await new Promise((r) => { busy.listen(6446, '127.0.0.1', r); });
  t.after(() => busy.close());
  const { host, p } = l;
  const payload = host.prepareLaunch();
  p.send({ type: 'turn_rtt', launchId: payload.launchId, rtt: rtt(0) });
  assert.equal(await host.negotiateTurnInterval(payload, { localCheck: async () => ({ ok: true }) }), 62);
  assert.deepEqual([host.virtual, payload.native], [null, undefined]);
  await until(() => p.last('turn_commit'), 'commit');
  assert.equal(p.last('turn_commit').nativeObserver, false);
  assert.match(view(host).reason, /EADDRINUSE/);
});

test('LobbyHost: who prevents the Virtual Observer, and why', async (t) => {
  let n = 0;
  for (const [opts, why] of [
    [{ player: { nativeObserver: 1 } }, /P uses an older app version/],
    [{ observer: { nativeObserver: undefined } }, /older app version/],
    [{ observer: { viewerStream: undefined } }, /older app version/],
    [{ observer: { guestHelperStatus: { helperState: 'blocked_sac' } } }, /helper is not available on their PC/],
  ]) {
    const { host, p, o } = await lobby(t, { lobbyPort: 7900 + n, base: 6460 + 20 * n, ...opts });
    n += 1;
    const payload = host.prepareLaunch();
    assert.equal(host.virtual, null);
    assert.equal(payload.negotiateTurn, false, 'the 1v1 launch is as before');
    assert.equal(view(host).mode, 'unavailable');
    assert.match(view(host).reason, why);
    host.signalJoinGame(payload);
    await until(() => p.last('launch_join'), 'start');
    assert.equal(o.last('launch_prepare') || o.last('observer_launch'), undefined);
    assert.equal(p.last('launch_prepare').native, undefined);
  }
  const { host } = await lobby(t, { lobbyPort: 7910, base: 6520 });
  host.spectators.push({ ...host.spectators[0], peerId: 'second' });
  host.peers.set('second', host.peers.get(host.spectators[0].peerId));
  assert.deepEqual([host._checkLiveViewing().needed, host._checkLiveViewing().reasons.size], [true, 0], 'any number of viewers');
  host.peers.get(host.spectators[0].peerId).nativeObserver = 1;
  host.peers.set('second', { ...host.peers.get('second'), nativeObserver: 2 });
  assert.equal(host._checkLiveViewing().needed, true, 'one who can watch is enough');
});

test('LobbyHost: players on two PCs, with either one as Match Host', async (t) => {
  for (const [swap, base] of [[false, 6540], [true, 6580]]) {
    const { host, p } = await lobby(t, { lobbyPort: 7911 + Number(swap), base });
    const peer = host.peers.get(host.slots[1].peerId);
    const { ws } = peer;
    peer.ws = { remoteAddress: '192.168.0.9', send: (m) => ws.send(m) };
    if (swap) {
      const real = host.computeSc2MatchHost.bind(host);
      host.computeSc2MatchHost = () => ({ ...real(), sc2MatchHostPeerId: host.slots[1].peerId, sc2MatchGuestPeerId: 'host' });
    }
    host.prepareLaunch();
    await until(() => p.last('launch_prepare'), 'prepare');
    const { native } = p.last('launch_prepare');
    const tunnel = host.tunnels.get(host.slots[1].peerId);
    const { virtual } = host;
    assert.equal(virtual.relay, null);
    assert.deepEqual([native.role, native.samePc, native.extraTcp], swap ? ['host', false, null] : ['guest', false, { bind: base + 6 }]);
    assert.deepEqual(tunnel.extraTcp, swap ? [] : [{ target: base + 6 }]);
    assert.equal(virtual.observer.hostPort, base + 2, 'this PC\'s SC2, or the tunnel to the other one');

    // The offer comes from the Match Host's side only, and so does the direction of the join request.
    const joined = [];
    virtual.observer.join = (offer) => joined.push(offer);
    const offer = Buffer.alloc(60, 0);
    offer[0] = 4;
    const wrong = swap ? tunnel.onLocalUdp : tunnel.onRemoteUdp;
    const right = swap ? tunnel.onRemoteUdp : tunnel.onLocalUdp;
    const { frames } = require('./fixtures/wire/frames.json');
    const request = Buffer.from(frames.hello + frames.join31, 'hex');
    wrong(offer);
    tunnel.onTcpData('g1', request, !swap);
    await tick(350);
    assert.equal(joined.length, 0);
    right(offer);
    await until(() => joined.length, 'join');
    host.resetToWaiting('done');
    assert.equal(virtual.observer.stopped, true);
  }
});

test('app as spectator: opens the live view, keeps it when the lobby closes, and closes it on leaving', async (t) => {
  const l = await lobby(t, { lobbyPort: 7895, base: 6600 });
  const { host } = l;
  const daemon = new LocalAppDaemon();
  const runners = [];
  daemon.guestHelperStatus = { helperState: 'ok', canRunHelper: true };
  daemon._syncGuestMap = async () => { daemon.guestWs.send(JSON.stringify({ type: 'map_synced' })); return 'C:/m'; };
  daemon.liveViewer.createRunner = () => {
    const r = Object.assign(new EventEmitter(), {
      nativeObserver: true, askToClose: () => false, launchMatch: async (o) => { r.options = o; }, abortLaunch: async () => { r.killed = true; },
    });
    runners.push(r);
    return r;
  };
  t.after(() => daemon._leaveLobby());
  const join = (port) => daemon._connectGuestTransport(() => Object.assign(new WebSocket(`ws://127.0.0.1:${port}`), { binaryType: 'arraybuffer' }), { playerName: 'App' }, 3000, '127.0.0.1', port, { preferRole: 'observer' });
  const start = async (h) => {
    await until(() => h.host.getLaunchReadiness().canLaunch, 'ready');
    await admit(h);
    h.host.virtual.observer.history.append({ type: 'relayed', frame: Buffer.from('x') });
    await until(() => daemon.liveViewer.session?.runner.options, 'SC2 started');
    await until(() => daemon.liveViewer.session.feed._relayed.length, 'stream arrives');
  };
  await join(7895);
  await start(l);
  assert.equal(daemon.matchRunner, runners[0]);
  assert.deepEqual([runners[0].options.native.role, runners[0].options.turnMs], ['observer', 62]);
  assert.equal(daemon.liveView.state, 'waiting');
  assert.equal(host._viewers.size, 2, 'this one and the other spectator');

  daemon._leaveLobby();
  assert.deepEqual([runners[0].killed, daemon.matchRunner, daemon.liveView, daemon.role], [true, null, null, null]);
  await until(() => host.spectators.length === 1 && host._viewers.size === 1, 'gone at the host');
  assert.equal(host.virtual.observer.stopped, false, 'the match does not notice');

  const second = await lobby(t, { lobbyPort: 7896, base: 6620 });
  await join(7896);
  await start(second);
  second.host.close();
  await until(() => daemon.role === null, 'lobby closed');
  assert.deepEqual([runners[1].killed, daemon.liveViewer.active], [undefined, true], 'plays what it has');
});

test('peer PC: answers, commits and closes the native view', async () => {
  const daemon = Object.create(LocalAppDaemon.prototype);
  const sent = [];
  const ran = [];
  Object.assign(daemon, {
    _pendingMeshMsgs: [], guestPendingTunnelMsgs: [], matchStatus: {}, guestSpectatorRole: 'observer',
    _sendTurn: (type, launchId, f) => sent.push({ type, launchId, ...f }),
    _setMatchStatus: (phase, text) => { daemon.matchStatus = { phase, text }; },
    _broadcastUi: () => {},
    _checkTurnCapability: () => ({ ok: false, reason: 'no helper' }),
    _guestLaunchAsSc2Host: async (m) => ran.push(m),
  });
  const prepare = (sc2Role) => { daemon._guestTurn = { launchId: 'L', aborted: false, prepareMsg: { sc2Role, launchId: 'L', native: { role: sc2Role } } }; };
  const ask = (role, turnMs, nativeObserver) => {
    prepare(role);
    daemon._guestAnswerTurnProposal({ launchId: 'L', turnMs, nativeObserver });
    return sent.pop().ok;
  };
  assert.deepEqual([ask('guest', 62, true), ask('host', 62, true), ask('observer', 62, true), ask('guest', 100, true), ask('guest', 62)],
    [true, false, false, false, false]);

  prepare('host');
  daemon._guestCommitTurn({ launchId: 'L', turnMs: 62, nativeObserver: true });
  assert.equal(ran.length, 1);
  assert.deepEqual(daemon._guestTurn.native, { role: 'host' });

  prepare('observer');
  daemon._guestCommitTurn({ launchId: 'L', turnMs: 62, nativeObserver: false, observerReason: 'too slow' });
  assert.equal(daemon._guestTurn, null);
  assert.match(daemon.matchStatus.text, /too slow/);

  let killed = 0;
  prepare('observer');
  daemon.matchRunner = { nativeObserver: true, abortLaunch: async () => { killed += 1; } };
  daemon._guestNativeStop({ launchId: 'old' });
  assert.equal(killed, 0);
  daemon._guestNativeStop({ launchId: 'L', reason: 'Match ended' });
  assert.deepEqual([killed, daemon.matchRunner, daemon.matchStatus.phase], [1, null, 'idle']);

  prepare('observer');
  daemon.matchRunner = { nativeObserver: true, abortLaunch: async () => { killed += 1; } };
  daemon._leaveNativeMatch('left');
  assert.equal(killed, 2);
  assert.deepEqual(sent.pop(), { type: 'native_left', launchId: 'L', failed: false, reason: 'left' });
});

test('SC2MatchRunner: a native Observer is never sent an API request to stop', async () => {
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  assert.equal(runner.askToClose(), false, 'nothing to close yet');
  const calls = [];
  runner.nativeObserver = true;
  runner.running = true;
  runner.client = { closed: false, close: () => calls.push('close'), leaveGame: () => calls.push('leave'), quit: () => calls.push('quit') };
  await runner.stop();
  assert.ok(!calls.includes('leave') && !calls.includes('quit'), calls.join());
  await assert.rejects(runner.launchMatch({}), /cancelled/);
});

test('LobbyHost: with a Caster there is a Lead Observer; losing the Caster disturbs nobody, coming back resumes', async (t) => {
  const { encodeCameraMessage } = require('../src/net/observerStream');
  const l = await lobby(t, { lobbyPort: 7920, base: 6620, observer: { name: 'Cast', preferRole: 'caster' } });
  const { host, p, o } = l;
  const fan = await wsFor(7920, { name: 'Fan', preferRole: 'observer' });
  t.after(() => fan.ws.close());
  await until(() => host.spectators.length === 2, 'fan');
  const payload = await admit(l);
  const { observer, lead } = host.virtual;
  assert.deepEqual([lead.name, lead.ready, lead.listenPort, lead.hostPort], ['LeadObs', null, 6626, 6622]);
  assert.deepEqual([observer.name, observer.ready.toString('hex'), observer.listenPort], ['Observer', '00230100', 6628]);

  // LeadObs joins first; the other one once LeadObs is in.
  const joins = [];
  lead.join = () => joins.push('lead');
  observer.join = () => joins.push('observer');
  host.virtual.watcher._onReady(Buffer.alloc(0));
  await tick(350);
  assert.deepEqual(joins, ['lead']);
  lead.emit('joined');
  await until(() => joins.length === 2, 'observer follows');

  // Its turns are part of the viewers' record.
  observer._joinTurn = 1;
  lead._onTurn(5, Buffer.from('x'));
  assert.deepEqual(observer.history.records.at(-1), { type: 'turn', member: 'lead', turn: 5, frame: Buffer.from('x') });

  // Verified needs both.
  host.signalJoinGame(payload);
  host.turn.report('host', { ok: true, turnMs: 62 });
  lead.started = true;
  lead.emit('started');
  assert.equal(host.turn.view().phase, 'agreed');
  observer.started = true;
  observer.emit('started');
  assert.equal(host.turn.view().phase, 'verified');

  await until(() => o.last('observer_steer') && fan.last('observer_launch'), 'the Caster steers');
  assert.equal(o.last('observer_launch').lead, true);
  assert.deepEqual([o.last('observer_steer').on, o.last('observer_steer').stream], [true, o.last('observer_launch').stream]);
  assert.equal(fan.last('observer_steer'), undefined);
  assert.deepEqual(host.spectators.map((s) => s.steersCamera), [true, false]);

  lead._next = 1000;
  const move = (who, x, turn = 990, stream = who.last('observer_launch').stream) => who.ws.send(encodeCameraMessage(stream, turn, { target: { x, y: 1 } }));
  move(fan, 1);
  move(o, 2, 990, 999);
  o.ws.send(Buffer.from('0300000001000003de100d', 'hex')); // not a camera
  await tick(40);
  assert.equal(lead._camera, null, 'only plain camera events of the Caster\'s own stream');
  move(o, 3);
  await until(() => lead._camera, 'camera');
  assert.deepEqual(lead._camera, { target: { x: 3, y: 1 } });

  // The Caster vanishes: the camera rests, both observers and the other viewer stay.
  o.ws.close();
  await until(() => host.spectators.length === 1, 'gone');
  assert.deepEqual([lead._camera, lead.stopped, observer.stopped, host._viewers.size, host._steering], [null, false, false, 1, null]);
  assert.match(host.chat.at(-1).text + host.chat.at(-2).text, /Nobody steers/);

  // Another Caster, or the same one again.
  const again = await wsFor(7920, { name: 'Cast', preferRole: 'caster' });
  t.after(() => again.ws.close());
  await until(() => again.last('observer_steer')?.on, 'steers again');
  move(again, 4);
  await until(() => lead._camera?.target.x === 4, 'camera again');
  // 162 turns of 62 ms are over 10 s: too old to follow, but the view goes on, and the next Caster takes over.
  host.assignPeerRole('host', host.spectators[0].peerId, 'caster');
  assert.equal(fan.last('observer_steer'), undefined, 'one at a time');
  move(again, 5, 1000 - 162);
  await until(() => again.last('observer_steer').on === false && fan.last('observer_steer')?.on, 'handed over');
  assert.deepEqual([host._viewers.size, lead._camera], [2, null]);
  move(again, 6);
  move(fan, 7);
  await until(() => lead._camera?.target.x === 7, 'the new one');
  // Losing the role is enough.
  host.assignPeerRole('host', host.spectators[0].peerId, 'observer');
  assert.equal(host._steering, null);

  host.resetToWaiting('Match finished');
  assert.deepEqual([lead.stopped, observer.stopped], [false, false], 'the other SC2 may still need both');
  observer.emit('closed');
  assert.deepEqual([lead.stopped, observer.stopped, await canListen(6626), await canListen(6628)], [true, true, true, true]);
  assert.equal(p.last('launch_abort'), undefined);
});

test('LobbyHost: without support, or after a failure, the match goes on without a Lead Observer', async (t) => {
  for (const [i, who] of [[0, 'player'], [1, 'observer']]) {
    const l = await lobby(t, { lobbyPort: 7921 + i, base: 6640 + 20 * i, observer: { preferRole: 'caster' }, ...{ [who]: { ...(who === 'observer' ? { preferRole: 'caster' } : {}), leadObserver: undefined } } });
    await admit(l);
    assert.equal(l.host.virtual.lead, null);
    assert.equal(l.host.virtual.observer.listenPort, 6640 + 20 * i + 6);
    await until(() => l.o.last('observer_launch'), 'the live view itself works');
    assert.equal(l.o.last('observer_launch').lead, false);
    assert.ok(l.host.chat.some((c) => /camera cannot be shared.*older app version/.test(c.text)));
  }
  const l = await lobby(t, { lobbyPort: 7923, base: 6690, observer: { preferRole: 'caster' } });
  const { host } = l;
  await admit(l);
  const aborted = new Promise((r) => { host.once('turn_abort', r); });
  const { observer, lead } = host.virtual;
  lead._fail('no slot');
  assert.match((await aborted).reason, /no slot/);
  host.resetToWaiting('stopped');
  assert.deepEqual([observer.stopped, lead.stopped], [true, true]);
  await readyAgain(l);
  await admit(l);
  assert.deepEqual([host.virtual.lead, host.virtual.observer.stopped, view(host).mode], [null, false, 'live']);
});

test('LobbyHost: a relayed Caster\'s camera is taken from the direct path only', async (t) => {
  const { encodeCameraMessage } = require('../src/net/observerStream');
  const l = await lobby(t, { lobbyPort: 7924, base: 6710, observer: { preferRole: 'caster' } });
  const { host } = l;
  const [spec] = host.spectators;
  const peer = host.peers.get(spec.peerId);
  const sent = [];
  const real = peer.ws;
  peer.ws = { isRelay: true, send: (m) => sent.push(m) };
  host._syncViewers();
  await admit(l);
  const path = host._viewerPaths.get(spec.peerId);
  path._set('ok');
  const { lead } = host.virtual;
  const stream = sent.find((m) => m.type === 'observer_launch').stream;
  const bytes = encodeCameraMessage(stream, 0, { yaw: 700 });
  assert.equal(sent.at(-1).type, 'observer_steer');
  real.isRelay = true;
  real.emit('message', bytes);
  assert.equal(lead._camera, null);
  path._tunnel.onStream(Buffer.from('junk'));
  path._tunnel.onStream(bytes);
  assert.deepEqual(lead._camera, { yaw: 700 });
  path._set('blocked');
  assert.deepEqual([host._steering, lead._camera, lead.stopped], [null, null, false]);
});
