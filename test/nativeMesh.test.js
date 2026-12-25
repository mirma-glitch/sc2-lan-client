'use strict';

const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { TurnCoordinator, startObserverGate, startObserverAttach, fitsTurn } = require('../src/sc2/turnInterval');
const { meshPortSets, edgePorts, portConfigFor, LobbyAnnouncer, LocalMeshRelay } = require('../src/net/nativeMesh');
const { LobbyHost } = require('../src/net/lobbyHost');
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
      ws.send(JSON.stringify({ type: 'hello', hasMap: true, guestHelperStatus: { helperState: 'ok' }, turnScaling: 1, nativeObserver: 1, ...hello }));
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

/** The peers' part of the agreement. */
async function admit({ host, p, o }) {
  const payload = host.prepareLaunch();
  await until(() => p.last('launch_prepare')?.launchId === payload.launchId && o.last('launch_prepare')?.launchId === payload.launchId, 'prepare');
  const { launchId } = payload;
  const done = host.negotiateTurnInterval(payload, { localCheck: async () => ({ ok: true }) });
  for (const x of [p, o]) x.send({ type: 'turn_rtt', launchId, rtt: rtt(0), meshRtt: rtt(0) });
  await until(() => p.last('turn_propose')?.launchId === launchId && o.last('turn_propose')?.launchId === launchId, 'propose');
  for (const x of [p, o]) x.send({ type: 'turn_accept', launchId, turnMs: 62, ok: true });
  assert.equal(await done, 62);
  return payload;
}

const view = (host) => host.spectators[0].view;

test('LobbyHost: launch, leave and match end with a native Observer', async (t) => {
  const l = await lobby(t, { lobbyPort: 7890, base: 6400 });
  const { host, p, o } = l;
  assert.deepEqual(host.getState().spectators[0].view, { mode: 'native', reason: null }, 'shown before the launch');

  const payload = await admit(l);
  assert.equal(payload.native.role, 'host');
  assert.equal(view(host).mode, 'native');
  assert.equal(host.replayViewers().length, 0, 'no snapshots needed');
  assert.equal(o.last('launch_prepare').sc2Role, 'observer');
  assert.equal(o.last('launch_prepare').native.portConfig.clientPorts.length, 1);
  assert.equal(p.last('launch_prepare').native.role, 'guest');
  assert.equal(o.last('launch_join'), undefined, 'not before the lobby is held');
  host.signalJoinGame(payload);
  await until(() => o.last('launch_join') && p.last('launch_join'), 'join');
  assert.equal(o.last('observer_match_started'), undefined);

  const { launchId } = payload;
  host.turn.report('host', { ok: true, turnMs: 62 });
  o.send({ type: 'turn_result', launchId, ok: true, turnMs: 62 });
  await until(() => host.turn.done, 'verified');

  // Only the pair may exchange addresses, and only for this launch.
  p.send({ type: 'mesh_signal', launchId: 'old', m: { type: 'tunnel_stun', ip: '1.2.3.4', port: 5 } });
  p.send({ type: 'mesh_signal', launchId, m: { type: 'tunnel_udp', data: 'x' } });
  p.send({ type: 'mesh_signal', launchId, m: { type: 'tunnel_stun', ip: '1.2.3.4', port: 6 } });
  await until(() => o.last('mesh_signal'), 'signal');
  const signals = o.got.filter((m) => m.type === 'mesh_signal');
  assert.deepEqual(signals.map((m) => m.m.port), [6]);
  assert.equal(signals[0].from, host.slots[1].peerId);

  // Closed by the user: the match goes on, nobody needs a replay.
  p.send({ type: 'native_left', launchId: 'old', failed: true });
  o.send({ type: 'native_left', launchId, failed: false, reason: 'The observer closed SC2' });
  await until(() => p.last('native_stop'), 'stop');
  assert.equal(view(host).mode, 'closed');
  assert.equal(host.replayViewers().length, 0);
  assert.equal(host.status, 'in_game');
  host.resetToWaiting('done');
  assert.equal(host.native, null);

  // Failed view: switches to the replay. Match end: the Observer is told to close.
  p.send({ type: 'set_ready', ready: true });
  await until(() => host.getLaunchReadiness().canLaunch, 'ready again');
  let next = await admit(l);
  host.signalJoinGame(next);
  host.turn.report('host', { ok: true, turnMs: 62 });
  o.send({ type: 'turn_result', launchId: next.launchId, ok: true, turnMs: 62 });
  await until(() => host.turn.done, 'verified');
  o.send({ type: 'native_left', launchId: next.launchId, failed: true, reason: 'view failed' });
  await until(() => o.last('observer_match_started'), 'replay instead');
  assert.deepEqual([view(host).mode, host.replayViewers().length], ['replay', 1]);
  host.resetToWaiting('done');

  p.send({ type: 'set_ready', ready: true });
  await until(() => host.getLaunchReadiness().canLaunch, 'ready again');
  next = await admit(l);
  host.signalJoinGame(next);
  host.resetToWaiting('Match finished');
  await until(() => o.last('native_stop')?.launchId === next.launchId, 'native_stop at the end');

  // Disconnected before everyone confirmed: the launch stops, and is not tried natively again
  // only if it was a failure.
  p.send({ type: 'set_ready', ready: true });
  await until(() => host.getLaunchReadiness().canLaunch, 'ready again');
  next = await admit(l);
  const aborted = new Promise((r) => { host.once('turn_abort', r); });
  o.send({ type: 'turn_result', launchId: next.launchId, ok: false, error: 'role_missed' });
  assert.match((await aborted).reason, /role_missed/);
  await until(() => p.last('launch_abort')?.launchId === next.launchId, 'abort to the player');
  assert.match(host.getState().spectators[0].view?.reason || host._pickNativeObserver().reasons.values().next().value, /role_missed/);
});

test('LobbyHost: who falls back to the delayed replay, and why', async (t) => {
  let n = 0;
  for (const [opts, why] of [
    [{ player: { nativeObserver: undefined } }, /older app version/],
    [{ observer: { nativeObserver: undefined } }, /older app version/],
    [{ observer: { guestHelperStatus: { helperState: 'blocked_sac' } } }, /helper is not available on their PC/],
  ]) {
    const { host, p, o } = await lobby(t, { lobbyPort: 7900 + n, base: 6440 + 20 * n, ...opts });
    n += 1;
    const payload = host.prepareLaunch();
    assert.equal(host.native, null);
    assert.equal(payload.negotiateTurn, false, 'the 1v1 launch is as before');
    assert.match(view(host).reason, why);
    host.signalJoinGame(payload);
    await until(() => o.last('observer_match_started') && p.last('launch_join'), 'start');
    assert.equal(o.last('launch_prepare'), undefined);
    assert.equal(p.last('launch_prepare').native, undefined);
    assert.equal(host.replayViewers().length, 1);
  }
  const { host } = await lobby(t, { lobbyPort: 7910, base: 6500 });
  host.spectators.push({ ...host.spectators[0], peerId: 'second' });
  host.peers.set('second', host.peers.get(host.spectators[0].peerId));
  assert.match(host._pickNativeObserver().reasons.get('second'), /only one/);
  host.peers.get(host.spectators[0].peerId).ws = { remoteAddress: '192.168.0.9' };
  assert.match(host._pickNativeObserver().reasons.get(host.spectators[0].peerId), /two of the three/);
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
