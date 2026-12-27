'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  isScaledTurn, summarizeRtt, combineRtt, selectTurnInterval, describeTurn, checkTurnCapability, startTurnInterval, TurnCoordinator,
} = require('../src/sc2/turnInterval');
const { BUILD_PROFILES } = require('../src/sc2/guestInputUnlock');
const { LobbyHost } = require('../src/net/lobbyHost');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { SC2MatchRunner, buildPortConfig } = require('../src/sc2/launcher');
const { LocalAppDaemon } = require('../src/server');
const { ConfigStore } = require('../src/store/config');

const rtt = (medianMs, p90Ms = medianMs) => ({ medianMs, p90Ms });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('tiers: edges, jitter bump and RTT summary', () => {
  const pick = (...a) => selectTurnInterval(rtt(...a));
  assert.deepEqual([0, 50, 70].map((v) => pick(v)), [62, 62, 62]);
  assert.deepEqual([71, 80, 100, 165].map((v) => pick(v)), [100, 100, 100, 100]);
  assert.deepEqual([166, 250, 900].map((v) => pick(v)), [150, 150, 150]);
  assert.deepEqual([pick(50, 95), pick(50, 96), pick(150, 200), pick(150, 201), pick(250, 900)], [62, 100, 100, 150, 150]);
  assert.deepEqual([62, 100, 150, 125, undefined].map(isScaledTurn), [false, true, true, false, false]);
  assert.deepEqual(summarizeRtt([...Array(11).fill(100), 900]), { medianMs: 100, p90Ms: 100, count: 12 });
  assert.equal(summarizeRtt([]), null);
  assert.deepEqual(combineRtt(rtt(120, 130), rtt(110, 140)), rtt(120, 140));
  assert.deepEqual(combineRtt(null, rtt(110, 140)), rtt(110, 140));
  assert.equal(combineRtt(null, undefined, { medianMs: 'x', p90Ms: NaN }, rtt(-1)), null);
});

test('the choice is explained: ping, jitter, refusal and no measurement', async () => {
  const run = async (measured, opts = { answer: {} }) => {
    const k = coordinator(opts);
    await k.negotiate(measured);
    return describeTurn(k.c.view());
  };
  assert.equal(await run(rtt(20, 24)), '62 ms (default), RTT 20 ms, p90 24 ms; host\'s choice: Smoother; ping of 20 ms is within the 70 ms limit for 62 ms turns');
  assert.equal(await run(rtt(80, 84)), '100 ms (agreed), RTT 80 ms, p90 84 ms; host\'s choice: Smoother; ping of 80 ms is above the 70 ms limit for 62 ms turns');
  assert.match(await run(rtt(50, 120)), /^100 ms \(agreed\).*; unsteady ping: at least 1 in 10 test pings took 120 ms or longer, the limit for 62 ms turns is 95 ms$/);
  assert.match(await run(rtt(80), { answer: { ok: false, reason: 'blocked' } }), /^62 ms \(default\), RTT 80 ms.*; note: other player: blocked$/);
  assert.equal(await run(null), '62 ms (default), RTT not measured; host\'s choice: Smoother; note: RTT could not be measured');
  assert.equal(describeTurn(null), 'no launch in progress');

  const k = coordinator({ answer: {} });
  k.c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: rtt(75, 80) });
  assert.equal(await k.negotiate(rtt(60, 99)), 100, 'the worse measurement of the two PCs decides');
  assert.deepEqual(k.sent.filter((m) => m.turnMs).map((m) => [m.type, m.turnMs]), [['turn_propose', 100], ['turn_commit', 100]]);
  assert.deepEqual([k.c.view().rttMs, k.c.view().p90Ms], [75, 99]);
});

test('the host can keep the earlier limits; anything unknown means the default', () => {
  const before = (medianMs, p90Ms) => { // the rule before there was a choice
    const tiers = [[62, 100], [100, 165], [150, Infinity]];
    let i = tiers.findIndex(([, max]) => medianMs <= max);
    if (p90Ms > 2 * tiers[i][0] && i < 2) i++;
    return tiers[i][0];
  };
  for (let median = 0; median <= 320; median += 1) {
    for (const over of [0, 10, 24, 25, 50, 100, 200]) {
      const r = rtt(median, median + over);
      assert.equal(selectTurnInterval(r, 'responsive'), before(r.medianMs, r.p90Ms), `${median}+${over}`);
      assert.ok(selectTurnInterval(r, 'smooth') >= selectTurnInterval(r, 'responsive'));
      if (median > 100) assert.equal(selectTurnInterval(r, 'smooth'), selectTurnInterval(r, 'responsive'), 'only 62 ms turns differ');
    }
  }
  for (const bad of [undefined, null, '', 'nonsense', 'constructor', 5]) assert.equal(selectTurnInterval(rtt(80), bad), 100);
});

test('the host choice: one length for both, and every fallback as before', async () => {
  let k = coordinator({ answer: {} });
  assert.equal(await k.negotiate(rtt(80, 90), undefined, 'responsive'), 62);
  assert.deepEqual(k.sent, [{ type: 'turn_commit', launchId: 'L', turnMs: 62 }], 'an older peer sees nothing new');
  assert.deepEqual([k.c.view().policy, k.c.view().reason], ['Lower input delay', null]);
  assert.match(k.c.view().basis, /within the 100 ms limit/);

  for (const policy of ['smooth', 'responsive']) {
    for (const [opts, args, why] of [
      [{ answer: {} }, [null], /could not be measured/],
      [{ answer: {} }, [rtt(120), { ok: false, reason: 'no helper' }], /lobby host: no helper/],
      [{ answer: { ok: false, reason: 'blocked' } }, [rtt(120), undefined], /other player: blocked/],
      [{}, [rtt(120), undefined], /did not answer/],
    ]) {
      k = coordinator(opts);
      assert.equal(await k.negotiate(args[0], args[1], policy), 62);
      assert.match(k.c.view().reason, why);
    }
  }
  k = coordinator({ answer: {} });
  k.c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: rtt(80), policy: 'responsive' });
  assert.equal(await k.negotiate(rtt(80), undefined, 'smooth'), 100, 'a guest has no say');
  const off = new TurnCoordinator({ launchId: 'L', reason: 'G uses an older app version' });
  assert.equal(await off.negotiate({ policy: 'smooth' }), 62);
  assert.equal(off.view().policy, null);
});

test('the saved choice reaches the launch; a config without it gets the default', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'config.json'), JSON.stringify({ playerName: 'Old', hostMode: 'lan' }));
  const store = new ConfigStore(root);
  assert.deepEqual([store.get().turnPolicy, store.get().playerName, store.get().hostMode], ['smooth', 'Old', 'lan']);
  store.update({ turnPolicy: 'responsive' });
  assert.equal(new ConfigStore(root).get().turnPolicy, 'responsive');

  const { d } = guestDaemon();
  let asked;
  const lobby = { negotiateTurnInterval: async (_, o) => { asked = o; throw new Error('stop here'); } };
  await assert.rejects(d._hostStartSc2({ lobby, runner: new EventEmitter(), launchPayload: { negotiateTurn: true, slots: [] }, hostMySlot: {}, config: store.get(), launchFailed() {} }), /stop here/);
  assert.equal(asked.policy, 'responsive');
});

test('capability needs a working helper, a supported build and the pinned hash', () => {
  const base = { helperStatus: { canRunHelper: true }, baseBuild: 98745, sc2ExePath: 'x', computeHash: () => BUILD_PROFILES[98745].sha256 };
  assert.equal(checkTurnCapability(base).ok, true);
  assert.match(checkTurnCapability({ ...base, helperStatus: { canRunHelper: false } }).reason, /helper/);
  assert.match(checkTurnCapability({ ...base, baseBuild: 11111 }).reason, /11111/);
  assert.match(checkTurnCapability({ ...base, computeHash: () => 'bad' }).reason, /verified build/);
});

test('startTurnInterval reports armed, the result, and never rejects', async () => {
  const run = (runHelper, extra = {}) => startTurnInterval({
    pid: 1, baseBuild: 98745, turnMs: 150, logPath: null, ensureRuntime: async () => ({ pythonExe: 'py' }), runHelper, ...extra,
  });
  let args;
  const good = run(async (exe, cmd, a, { onEvent }) => {
    args = [cmd, ...a];
    onEvent({ event: 'armed' });
    await tick();
    return { ok: true, status: 'verified', turnMs: 150, turnFixed: 618 };
  });
  assert.equal(await good.armed, true);
  assert.deepEqual(await good.result, { ok: true, status: 'verified', turnMs: 150, turnFixed: 618, error: null });
  assert.deepEqual(args, ['turn-interval', '--pid', '1', '--build', '98745', '--turn-ms', '150']);

  const refused = run(async () => ({ ok: false, error: 'hash_mismatch' }));
  assert.equal(await refused.armed, false);
  assert.equal((await refused.result).error, 'hash_mismatch');
  assert.equal((await run(async () => { throw new Error('boom'); }).result).error, 'boom');
  assert.equal((await run(async () => ({ ok: true, status: 'verified', turnMs: 100 })).result).ok, false, 'wrong value');
  assert.equal(await run(() => new Promise(() => {}), { armTimeoutMs: 20 }).armed, false);
});

test('failed smoothing at 150 ms is a warning, not a failed launch', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const run = (turnMs, smoothing) => startTurnInterval({
    pid: 1, baseBuild: 98745, turnMs, logPath: null, ensureRuntime: async () => ({ pythonExe: 'py' }),
    runHelper: async () => ({ ok: true, status: 'verified', turnMs, turnFixed: 1, ...(smoothing ? { smoothing } : {}) }),
  }).result;
  assert.equal((await run(100)).ok, true);
  assert.equal((await run(150, { ok: true, value: 1024 })).ok, true);
  assert.equal(warn.mock.callCount(), 0);
  const res = await run(150, { ok: false, error: 'WriteProcessMemory failed' });
  assert.deepEqual([res.ok, res.turnMs, res.error, res.smoothing.ok], [true, 150, null, false]);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /match continues: WriteProcessMemory failed/);
});

/** A coordinator plus everything it sent and every abort. */
function coordinator(extra = {}) {
  const sent = [];
  const aborts = [];
  const c = new TurnCoordinator({
    launchId: 'L', peerId: 'p', negotiable: true, rttWaitMs: 40, acceptWaitMs: 40, peerVerifyWaitMs: 40,
    send: (m) => {
      sent.push(m);
      if (m.type === 'turn_propose' && extra.answer) setImmediate(() => c.handlePeer({ type: 'turn_accept', launchId: 'L', turnMs: m.turnMs, ok: true, ...extra.answer }));
    },
    onAbort: (a) => aborts.push(a),
  });
  const negotiate = (local = rtt(250), check = { ok: true }, policy) => c.negotiate({ measureLocal: async () => local, localCheck: async () => check, policy });
  return { c, sent, aborts, negotiate, types: () => sent.map((m) => m.type) };
}

test('negotiation agrees, and falls back to 62 ms on every doubt', async () => {
  let k = coordinator({ answer: {} });
  k.c.handlePeer({ type: 'turn_rtt', launchId: 'L', rtt: rtt(300) });
  assert.equal(await k.negotiate(), 150);
  assert.deepEqual(k.types(), ['turn_propose', 'turn_commit']);
  assert.deepEqual([k.c.view().phase, k.c.view().rttMs], ['agreed', 300]);
  assert.match(k.c.view().warning, /275 ms/);

  k = coordinator();
  assert.equal(await k.negotiate(rtt(60)), 62);
  assert.deepEqual(k.types(), ['turn_commit'], 'low ping needs no agreement');
  assert.equal(k.c.view().reason, null);

  for (const [opts, args, why] of [
    [{}, [null], /could not be measured/],
    [{}, [rtt(250), { ok: false, reason: 'no helper' }], /lobby host: no helper/],
    [{}, [], /did not answer/],
    [{ answer: { ok: false, reason: 'blocked' } }, [], /other player: blocked/],
    [{ answer: { turnMs: 100 } }, [], /refused/],
    [{ answer: { launchId: 'old' } }, [], /did not answer/],
  ]) {
    k = coordinator(opts);
    assert.equal(await k.negotiate(...args), 62);
    assert.match(k.c.view().reason, why);
    assert.deepEqual(k.sent.at(-1), { type: 'turn_commit', launchId: 'L', turnMs: 62 });
    k.c.report('peer', { ok: false });
    assert.equal(k.aborts.length, 0, 'nothing to verify for the default');
  }
  const off = new TurnCoordinator({ launchId: 'L' });
  assert.equal(await off.negotiate({}), 62);
});

test('after launch: both must verify the same value, otherwise both stop once', async () => {
  const agreed = async () => {
    const k = coordinator({ answer: {} });
    await k.negotiate();
    return k;
  };
  const good = { ok: true, turnMs: 150 };

  let k = await agreed();
  k.c.report('host', good);
  k.c.handlePeer({ type: 'turn_result', launchId: 'L', ...good });
  assert.equal(k.c.view().phase, 'verified');
  k.c.cancel('match over');
  await tick(60);
  assert.deepEqual([k.aborts.length, k.types().includes('launch_abort')], [0, false]);

  for (const [side, res, fallback] of [
    ['peer', { ok: false, error: 'window missed' }, true],
    ['host', { ok: false, error: 'window missed' }, true],
    ['peer', { ok: true, turnMs: 100 }, true],
    ['peer', { ok: false, cancelled: true }, false],
  ]) {
    k = await agreed();
    k.c.report(side === 'host' ? 'peer' : 'host', good);
    k.c.report(side, res);
    k.c.report(side, res);
    assert.equal(k.aborts.length, 1);
    assert.equal(k.aborts[0].fallback, fallback);
    assert.equal(k.types().filter((t) => t === 'launch_abort').length, 1);
  }

  k = await agreed();
  k.c.report('host', good);
  await tick(70);
  assert.match(k.aborts[0].reason, /did not confirm/);

  k = coordinator();
  const pending = k.negotiate(rtt(250));
  k.c.abort('left');
  await assert.rejects(pending, /cancelled/);
});

test('ping burst is pipelined, tolerates loss and gives up cleanly', async (t) => {
  const make = (over) => {
    const tun = new SC2Tunnel({ role: 'host', portConfig: buildPortConfig(), sendControl: () => {}, ...over });
    t.after(() => { tun.closed = true; });
    return tun;
  };
  // Lobby WebSocket path at 280 ms RTT, one reply lost and one duplicated.
  const ws = make({
    sendControl: (m) => {
      if (m.seq === 4) return;
      setTimeout(() => ws.handleMessage({ type: 'tunnel_rtt_pong', seq: m.seq }), 280);
      if (m.seq === 5) setTimeout(() => ws.handleMessage({ type: 'tunnel_rtt_pong', seq: m.seq }), 290);
    },
  });
  const t0 = Date.now();
  const s = summarizeRtt(await ws.measureRtt());
  assert.equal(s.count, 11);
  assert.ok(s.medianMs >= 270 && s.medianMs < 330, `median ${s.medianMs}`);
  assert.ok(Date.now() - t0 < 4000, 'inside the 4 s budget');
  assert.deepEqual(await make().measureRtt({ intervalMs: 5, graceMs: 30 }), []);
  assert.deepEqual(await make({ relayMode: true }).measureRtt({ pathTimeoutMs: 50 }), [], 'no direct UDP path');
});

function lobbyWithPeer({ turnScaling = 1, remoteAddress = '10.0.0.2', helperState = 'ok' } = {}) {
  const host = new LobbyHost({ name: 'L', hostName: 'H', hostIp: '127.0.0.1', map: { name: 'm', fileName: 'm.SC2Map', fullPath: __filename }, hostHelperStatus: { canRunHelper: true, checked: true } });
  host._addSystemChat = () => {};
  const ws = Object.assign(new EventEmitter(), { remoteAddress, sent: [], send(m) { this.sent.push(m); }, close() {} });
  host._handleWsConnection(ws);
  ws.emit('message', JSON.stringify({ type: 'hello', name: 'G', hasMap: true, turnScaling, guestHelperStatus: { helperState, checked: true } }));
  const guest = host.slots.find((s) => s.name === 'G');
  guest.ready = true;
  host.slots[0].ready = true;
  return { host, ws, guest };
}

test('LobbyHost: who negotiates, and the fallback lasts for this lobby only', async (t) => {
  const reasonFor = (opts, before = () => {}) => {
    const { host } = lobbyWithPeer(opts);
    t.after(() => host.stopTunnels());
    before(host);
    const lp = host.prepareLaunch();
    host.stopTunnels();
    return [lp.negotiateTurn, host.getState().turnInterval.reason];
  };
  assert.deepEqual(reasonFor({}), [true, null]);
  assert.deepEqual(reasonFor({ remoteAddress: '127.0.0.1' }), [false, null]);
  assert.match(reasonFor({ turnScaling: null })[1], /older app/);
  assert.match(reasonFor({ helperState: 'blocked_sac' })[1], /not available on G's PC/);

  const { host, ws } = lobbyWithPeer();
  t.after(() => host.stopTunnels());
  let stopped = null;
  host.on('turn_abort', (a) => { stopped = a.reason; });
  const lp = host.prepareLaunch();
  host.turn.phase = 'agreed';
  host.turn.turnMs = 150;
  ws.emit('message', JSON.stringify({ type: 'turn_result', launchId: lp.launchId, ok: false, error: 'missed' }));
  assert.match(stopped, /missed/);
  assert.equal(ws.sent.filter((m) => m.type === 'launch_abort').length, 1);
  host.resetToWaiting('stopped');
  assert.equal(host.getState().turnInterval.phase, 'aborted', 'the reason stays visible');
  const next = host.prepareLaunch();
  assert.equal(next.negotiateTurn, false);
  assert.match(host.getState().turnInterval.reason, /earlier launch in this lobby/);
  assert.equal(await host.negotiateTurnInterval(next, {}), 62);
  assert.deepEqual(reasonFor({}), [true, null], 'a new lobby starts fresh');

  const left = lobbyWithPeer();
  t.after(() => left.host.stopTunnels());
  const negotiation = left.host.negotiateTurnInterval(left.host.prepareLaunch(), {});
  left.ws.emit('close');
  await assert.rejects(negotiation, /cancelled/);
});

function guestDaemon() {
  const d = new LocalAppDaemon();
  const sent = [];
  const launched = [];
  d.guestWs = { readyState: 1, send: (m) => sent.push(JSON.parse(m)) };
  d._broadcastUi = () => {};
  d._setMatchStatus = (phase, message) => { d.matchStatus = { phase, message }; };
  d._checkTurnCapability = () => ({ ok: true });
  d._guestLaunchAsSc2Host = async (m) => { d._assertGuestLaunch(m); launched.push(m.turnMs); };
  d._guestTurn = { launchId: 'L', prepareMsg: { launchId: 'L', sc2Role: 'host' }, turnMs: 62, aborted: false };
  return { d, sent, launched };
}

test('guest side: remote SC2 Host waits for the commit, and never starts a mismatched or cancelled launch', async () => {
  let { d, sent, launched } = guestDaemon();
  d._guestAnswerTurnProposal({ launchId: 'L', turnMs: 125 });
  d._guestAnswerTurnProposal({ launchId: 'old', turnMs: 150 });
  d._guestAnswerTurnProposal({ launchId: 'L', turnMs: 150 });
  assert.deepEqual(sent.map((m) => [m.type, m.turnMs, m.ok]), [['turn_accept', 125, false], ['turn_accept', 150, true]]);
  assert.deepEqual(launched, [], 'nothing starts before turn_commit');
  d._guestCommitTurn({ launchId: 'old', turnMs: 150 });
  d._guestCommitTurn({ launchId: 'L', turnMs: 150 });
  d._guestCommitTurn({ launchId: 'L', turnMs: 150 });
  await tick();
  assert.deepEqual(launched, [150]);
  d._assertGuestLaunch({ launchId: 'L', turnMs: 150 });
  assert.throws(() => d._assertGuestLaunch({ launchId: 'L', turnMs: 100 }), /Unexpected turn length/);
  assert.throws(() => d._assertGuestLaunch({ turnMs: 150 }), /Unexpected turn length/);
  d._assertGuestLaunch({}); // older lobby host: SC2's default

  let killed = 0;
  d.matchRunner = { abortLaunch: async () => { killed++; } };
  d._guestAbortLaunch({ launchId: 'old', reason: 'x' });
  assert.equal(killed, 0);
  d._guestAbortLaunch({ launchId: 'L', reason: 'peer failed' });
  d._guestAbortLaunch({ launchId: 'L', reason: 'peer failed' });
  assert.equal(killed, 1);
  assert.match(d.matchStatus.message, /peer failed/);
  assert.throws(() => d._assertGuestLaunch({ launchId: 'L', turnMs: 150 }), /cancelled/);

  ({ d, sent, launched } = guestDaemon());
  d._guestAbortLaunch({ launchId: 'L', reason: 'x' });
  d._guestCommitTurn({ launchId: 'L', turnMs: 150 });
  await tick();
  assert.deepEqual(launched, [], 'a commit after an abort is ignored');
});

test('SC2MatchRunner: an aborted runner cannot start SC2, and the Guest unlock has to wait for the turn helper', async () => {
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  await runner.abortLaunch();
  await assert.rejects(runner.launchMatch({ slots: [] }), /cancelled/);

  const busy = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  let release;
  busy._turnResult = new Promise((r) => { release = r; });
  let finished = false;
  busy._confirmTurnInterval().then(() => { finished = true; });
  await tick();
  assert.equal(finished, false);
  release({ ok: true });
  await tick();
  assert.equal(finished, true);
});
