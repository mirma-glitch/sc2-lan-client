'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const wire = require('../src/net/sc2Wire');
const { TimingController } = require('../src/net/timingController');
const { FrameTime } = require('../src/net/playerShadow');
const { turnSettings, chooseTurn, selectResumeTurn, REHOST_TIERS, TURN_POLICIES } = require('../src/sc2/turnSettings');
const { LobbyHost } = require('../src/net/lobbyHost');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { TurnBarrier } = require('../src/net/turnBarrier');
const { ViewerFeed } = require('../src/net/viewerFeed');
const { ResumePlayer } = require('../src/sc2/resumePlayer');
const { SC2MatchRunner, buildPortConfig } = require('../src/sc2/launcher');

const turnFrame = (n, payload = '') => wire.buildTurn({ seq: n & 0xffff, ack: 0, sender: 7, hash: 0, payload: Buffer.from(payload, 'hex') });

// --- One table for everything ----------------------------------------------------------------------

test('settings: what a turn is worth, for every length of both kinds, and nothing for others', () => {
  const row = (kind, ms) => { const s = turnSettings(kind, ms); return [s.units, s.buffer]; };
  assert.deepEqual([62, 100, 150].map((ms) => row('normal', ms)), [[258, 0], [413, 0], [618, 1024]]);
  assert.deepEqual([65, 78, 91, 143].map((ms) => row('rehost', ms)), [[265, 512], [318, 0], [371, 0], [583, 1024]]);
  assert.ok(Math.abs(turnSettings('normal', 62).gameMs - 63.28) < 0.01);
  for (const [kind, ms] of [['normal', 65], ['rehost', 62], ['normal', 22], ['toString', 62], ['normal', null]]) assert.equal(turnSettings(kind, ms), null);
  for (const { tiers } of Object.values(TURN_POLICIES)) for (const t of tiers) assert.ok(turnSettings('normal', t.turnMs));
  for (const t of REHOST_TIERS) assert.ok(turnSettings('rehost', t.turnMs));
});

test('settings: the memory helper writes the same values', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../src/sc2/helper', f), 'utf8');
  const dict = (text, name) => Object.fromEntries([...text.match(new RegExp(`^${name} = \\{(.*)\\}`, 'm'))[1].matchAll(/(\d+): (\d+)/g)].map((m) => [m[1], Number(m[2])]));
  const rehost = Object.fromEntries(REHOST_TIERS.map(({ turnMs }) => [turnMs, turnSettings('rehost', turnMs).buffer]));
  assert.deepEqual(dict(read('resume_match.py'), 'PLAYER_TURN_BUFFER'), rehost);
  assert.deepEqual(dict(read('turn_interval.py'), 'TURN_BUFFER'), { 150: turnSettings('normal', 150).buffer });
  assert.match(read('resume_match.py'), /UNITS_PER_MS = 182 \* 22\.4 \/ 1000/);
  const [profile] = Object.values(JSON.parse(read('profiles.json')));
  assert.deepEqual([profile.resumeTurnMs, profile.resumeLoopUnits], [REHOST_TIERS.map((t) => t.turnMs), 182]);
});

// --- Two SC2s in lockstep, in simulated time ---------------------------------------------------------

/**
 * Two players, each with SC2 and tunnel. SC2 looks for its next turn once per frame, takes it when
 * its turn timer allows, and then sends its turn after it. `frame`: ms per frame of a player at a
 * time. `transit(at, from)`: ms on the way. `stalls`: [player, from, to], when its tunnel does nothing.
 */
function lockstep({ kind = 'normal', turnMs = 62, frame = () => 8, transit = () => 10, stalls = [], seconds = 30, shadow = true, pings = () => true, rtt = 20, lose = () => false, done = 73, ahead = 0, policy } = {}) {
  let clock = 0;
  const players = [0, 1].map((id) => {
    const timing = new TimingController({ side: 'player', kind, turnMs, shadow, policy, now: () => clock });
    timing._startWatch = () => {}; // stalls are told below, on the simulated clock
    if (kind === 'rehost') timing.go();
    return { id, timing, sent: new Map([[1, 0]]), got: new Map(), next: 1, slot: 0, at: 0.3 + id * 1.7, taken: [], decisions: [] };
  });
  const events = []; // [at, order, fn]
  let order = 0;
  const later = (at, fn) => { events.push([at, order++, fn]); };
  const awake = (id, at) => stalls.reduce((t, [p, from, to]) => (p === id && t >= from && t < to ? to : t), at);
  const payload = (id, n) => {
    if (kind === 'rehost') return id === 1 && n === 5 ? wire.COUNTDOWN.toString('hex') : id === 0 && n === done ? '100d' : '';
    return n === 3 ? '04' : id === 0 && n === done ? '100d' : '';
  };
  const send = (p, n, at) => {
    const other = players[1 - p.id];
    const out = awake(p.id, at);
    later(out, () => {
      if (!lose(p.id, n)) p.timing.sent('h1', turnFrame(n, payload(p.id, n)));
      const due = out + transit(out, p.id) + (ahead && p.id ? ahead : 0) * (n === 1);
      later(awake(other.id, due), () => {
        other.got.set(n, clock); // SC2 has it, then the shadow looks
        other.timing.received('h1', turnFrame(n, payload(p.id, n)));
        if (other.timing.shadow?.last) other.decisions.push(other.timing.shadow.last);
      });
    });
  };
  const frames = (p) => later(p.at, () => {
    if (p.got.has(p.next) && clock >= p.slot + turnMs) {
      p.slot = clock - p.slot > 2 * turnMs ? clock : p.slot + turnMs;
      p.taken.push(clock);
      p.next += 1;
      send(p, p.next, clock);
    }
    p.at += frame(p.id, clock);
    if (p.at < seconds * 1000) frames(p);
  });
  for (const [id, from, to] of stalls) later(to, () => players[id].timing.stall(from, to));
  for (const p of players) {
    send(p, 1, p.id ? ahead : 0);
    frames(p);
    for (let at = 100; at < seconds * 1000; at += 750) if (pings(at, p.id)) for (let i = 1; i <= 3; i++) later(at + i * frame(p.id, at), () => p.timing.frameGap(frame(p.id, clock)));
    if (rtt !== null) for (let at = 50; at < seconds * 1000; at += 400) later(at, () => p.timing.rtt(typeof rtt === 'function' ? rtt(at) : rtt));
  }
  while (events.length) {
    let first = 0;
    for (let i = 1; i < events.length; i++) if (events[i][0] < events[first][0] || (events[i][0] === events[first][0] && events[i][1] < events[first][1])) first = i;
    const [at, , fn] = events.splice(first, 1)[0];
    clock = at;
    fn();
  }
  return { players, reports: players.map((p) => p.timing.shadow?.report(p.timing.settings, clock)), taken: players.map((p) => p.taken) };
}

test('players: the shadow changes nothing, in normal and resumed matches, at different frame rates and pings', () => {
  for (const o of [
    { turnMs: 62 }, { turnMs: 100, transit: () => 60, frame: (id) => (id ? 16.7 : 4) }, { turnMs: 150, transit: () => 125 },
    { kind: 'rehost', turnMs: 91, transit: () => 45, frame: (id, at) => (id ? 11 : 6 + 5 * (at % 9000 > 5000)) },
  ]) {
    assert.deepEqual(lockstep({ ...o, seconds: 12 }).taken, lockstep({ ...o, seconds: 12, shadow: false }).taken);
  }
});

test('players: phases follow the turns, in normal and resumed matches', () => {
  for (const kind of ['normal', 'rehost']) {
    const turnMs = kind === 'normal' ? 62 : 65;
    const phase = (seconds) => lockstep({ kind, turnMs, seconds }).players.map((p) => p.timing.phase);
    assert.deepEqual([phase(2), phase(8)], [['countdown', 'countdown'], ['live', 'live']], kind);
  }
});

test('shadow: 62 ms turns run about 2% fast, and it finds what an even pace would take back', () => {
  for (const f of [2, 8, 12.5, 16.7]) {
    const { reports } = lockstep({ frame: () => f, transit: () => 5, seconds: 40 });
    for (const r of reports) {
      assert.ok(Math.abs(r.pacePercent - 102.07) < 0.3, `${f} ms: pace ${r.pacePercent}`);
      assert.ok(r.held > 0, `${f} ms frames: holds`);
      assert.ok(Math.abs(r.frameMs - f) < 0.01);
      const gained = (r.pacePercent / 100 - 1) * 35000;
      assert.ok(r.heldMs > 0 && r.heldMs < 1.4 * gained, `${f} ms: ${r.heldMs} of about ${gained} ms`);
      assert.deepEqual(r.late, { link: 0, cpu: 0, sc2: 0 });
    }
  }
});

test('shadow: no decision makes SC2 more than an eighth of a turn slower', () => {
  const { players } = lockstep({ frame: (id, at) => (id ? 6 + (at % 11) : 16 - (at % 7)), transit: (at) => 10 + (at % 17), seconds: 40 });
  for (const p of players) {
    assert.ok(p.decisions.length > 300);
    for (const d of p.decisions) {
      assert.ok(d.ms >= 0 && (d.action === 'now' || d.release <= d.own + 62 * 1.125 + 1e-6));
      assert.equal(d.action === 'hold', d.ms > 0);
    }
  }
});

test('shadow: without a frame time it would do nothing, and does not take back later what SC2 gained meanwhile', () => {
  const none = lockstep({ pings: () => false }).reports[0];
  assert.deepEqual([none.held, none.frameMs, none.fallback['frame time unknown']], [0, null, none.turns]);
  const { players, reports: [r] } = lockstep({ pings: (at) => at < 9000 || at > 25000, seconds: 40 });
  assert.ok(r.fallback['frame time unknown'] > 150);
  const after = players[0].decisions.filter((d) => d.own > 26000).map((d) => d.release - d.own - 62);
  assert.ok(Math.max(...after) < 5, `no large hold after the gap: ${Math.max(...after)}`);
});

test('shadow: tells a late connection, a stall of this PC and a slow SC2 apart', () => {
  const link = lockstep({ transit: (at, from) => (from === 1 && at > 15000 && at < 15130 ? 180 : 10) }).reports;
  assert.ok(link[0].late.link >= 1 && link[0].late.cpu === 0, JSON.stringify(link[0].late));
  assert.ok(link[0].longestLateMs > 100);

  const cpu = lockstep({ stalls: [[0, 15000, 15200]] }).reports;
  assert.ok(cpu[0].late.cpu >= 1 && cpu[0].late.link === 0, JSON.stringify(cpu[0].late));
  assert.ok(cpu[1].late.link >= 1 && cpu[1].late.cpu === 0, 'to the other PC it looks like the connection');
  assert.ok(cpu[0].fallback['this PC stalled'] > 5, 'nothing is held right after it');

  const sc2 = lockstep({ frame: (id, at) => (id === 0 && at > 15000 && at < 15010 ? 250 : 8) }).reports;
  assert.ok(sc2[0].late.sc2 === 1 && sc2[0].late.link + sc2[0].late.cpu === 0, JSON.stringify(sc2[0].late));
});

test('shadow: pings that a stall of this PC made longer do not ask for longer turns', () => {
  const slow = (at) => (at > 29000 ? 160 : 20);
  assert.equal(lockstep({ rtt: () => 120 }).reports[0].wantedTurnMs, 100);
  assert.equal(lockstep({ kind: 'rehost', turnMs: 65, rtt: () => 120 }).reports[0].wantedTurnMs, 143);
  assert.equal(lockstep({ rtt: () => 80, policy: 'responsive' }).reports[0].wantedTurnMs, 62);
  assert.equal(lockstep({ rtt: slow }).reports[0].wantedTurnMs, 100);
  const during = lockstep({ rtt: slow, stalls: [[0, 28900, 29990]] }).reports[0];
  assert.deepEqual([during.wantedTurnMs, during.rtt.p90Ms], [62, 20]);
  assert.equal(lockstep({ rtt: null }).reports[0].wantedTurnMs, null, 'no ping: no opinion');
});

test('shadow: missing turns are counted, and it goes on from there', () => {
  const { players: [p], reports: [r] } = lockstep({ lose: (id, n) => id === 0 && [200, 201].includes(n) });
  assert.equal(r.missing, 2);
  assert.equal(p.timing.phase, 'live');
  assert.ok(p.decisions.some((d) => d.turn > 230));
});

/** The wait for the other player's turn in the 3-2-1, seen from one PC. */
function countdownWaits(waitMs, rtt) {
  let clock = 0;
  const timing = new TimingController({ side: 'player', turnMs: 62, shadow: true, now: () => clock });
  timing._startWatch = () => {};
  if (rtt !== null) timing.rtt(rtt);
  for (let n = 1; n < 40; n++) {
    clock = 1000 + n * 62;
    timing.sent('h1', turnFrame(n, n === 2 ? '04' : ''));
    clock += waitMs;
    timing.received('h1', turnFrame(n, n === 2 ? '04' : ''));
  }
  assert.equal(timing.phase, 'countdown');
  return timing.shadow.align;
}

test('shadow: in the 3-2-1 only the player who is ahead would move back, by what both PCs find alone', () => {
  const [ahead, behind] = [countdownWaits(10 + 14, 20), countdownWaits(10 - 9, 20)];
  assert.deepEqual([Math.round(ahead.aheadMs), Math.round(ahead.shiftMs)], [14, 14]);
  assert.deepEqual([Math.round(behind.aheadMs), behind.shiftMs], [-9, 0]);
  assert.equal(countdownWaits(11, 20).shiftMs, 0, 'too little to matter');
  assert.equal(countdownWaits(24, null), null, 'no ping: nothing is concluded');
});

test('frame time: a mean without steps or limits; stale or too little means unknown', () => {
  for (const ms of [1.6, 2, 8.33, 11.1, 13.3, 20]) {
    const f = new FrameTime();
    for (let at = 0; at < 3000; at += 250) f.add(at, ms);
    assert.ok(Math.abs(f.value(3000) - ms) < 1e-9);
    assert.equal(f.value(9000), null);
  }
  const f = new FrameTime();
  for (const bad of [NaN, -1, 0, 9999]) f.add(0, bad);
  f.add(0, 8); f.add(1, 8);
  assert.equal(f.value(2), null);
  for (let at = 0; at < 5000; at += 250) f.add(at, at < 2500 ? 5 : 15);
  assert.ok(f.value(5000) > 13.5, 'follows a drop in FPS');
});

// --- Nothing gets from the shadow into the match -------------------------------------------------------

function tunnelWith(timing, options = {}) {
  const out = [];
  const tunnel = new SC2Tunnel({ role: 'host', portConfig: buildPortConfig(5677), sendControl() {}, sendBinary: (b) => out.push(Buffer.from(b)), timing, ...options });
  const connect = (id) => {
    const sock = Object.assign(new EventEmitter(), { written: [], destroyed: false, setNoDelay() {}, write(b) { this.written.push(Buffer.from(b)); }, destroy() {} });
    tunnel._attachTcpConn(id, sock);
    return sock;
  };
  return { tunnel, out, connect };
}

test('tunnel: every byte passes unchanged, whatever the shadow meets', (t) => {
  t.mock.method(console, 'warn', () => {});
  const stream = [turnFrame(1), turnFrame(2, '04'), Buffer.alloc(30, 0x3f), turnFrame(3), turnFrame(3).subarray(0, 5)];
  const run = (timing, options) => {
    const s = tunnelWith(timing, options);
    const sock = s.connect('h1');
    const extra = s.connect('xh1');
    for (const b of stream) { sock.emit('data', b); extra.emit('data', b); s.tunnel.handleBinaryTcpData('h1', b); }
    s.tunnel.stop();
    return [s.out, sock.written];
  };
  const make = (shadow) => new TimingController({ side: 'player', turnMs: 62, shadow });
  const broken = make(true);
  broken.shadow.bytes = () => { throw new Error('broken'); };
  for (const barrier of [false, true]) {
    const options = () => (barrier ? { barrier: new TurnBarrier() } : {});
    const plain = run(null, options());
    for (const timing of [make(false), make(true), broken]) assert.deepEqual(run(timing, options()), plain);
  }
  assert.deepEqual([broken.shadow, broken.shadowError, broken.watching], [null, 'broken', false]);
  assert.match(broken.describe(), /report stopped: broken/);
});

test('tunnel: the shadow sees the players\' own link only, and only if it is asked for', () => {
  const seen = [];
  const timing = new TimingController({ side: 'player', turnMs: 62, shadow: true });
  timing.shadow.bytes = (way, id) => seen.push(`${way} ${id}`);
  const s = tunnelWith(timing);
  for (const id of ['h1', 'xh1', 'yh1']) { s.connect(id).emit('data', turnFrame(1)); s.tunnel.handleBinaryTcpData(id, turnFrame(1)); }
  s.tunnel.stop();
  assert.deepEqual(seen, ['sent h1', 'received h1']);
  assert.equal(timing._watch, null, 'no timer is left');

  for (const shadow of [undefined, false, 'yes', 1]) assert.equal(new TimingController({ side: 'player', shadow }).watching, false);
  assert.equal(new TimingController({ side: 'viewer', shadow: true }).watching, false);
});

test('a player can never be held: pacing exists for spectators only', () => {
  const player = new TimingController({ side: 'player', turnMs: 62, shadow: true });
  player.startPacing({ turnMs: 62, perTurn: 258, buffer: 0, turn: 1 });
  for (let n = 2; n < 40; n++) assert.equal(player.viewerTook(n, () => 50), null);
  assert.equal(player.lastTurn, Infinity);
  assert.throws(() => new TimingController({ side: 'both' }));
});

// --- Spectators, on time and late ------------------------------------------------------------------------

/** A spectator's feed in front of a fake SC2. `behind`: how many turns it is late all the time. */
function watch(t, { behind, resumed = false, turnMs = 100, turns = 120 }) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const sent = [];
  const feed = new ViewerFeed({ turnMs, resumed, now: () => clock });
  feed._start = { joinTurn: 0 };
  feed._next = 1;
  for (const m of feed._all()) {
    m.link = { sender: 5, closed: false, socket: { end() {}, destroy() {} }, sendLeave() {}, send: (f) => { if (m.name === 'host') sent.push(wire.parseTurn(f)); } };
  }
  feed.limit = Infinity;
  if (resumed) feed.startPacing({ turnMs, perTurn: 371, buffer: 1472, turn: 1 });
  const push = (n) => {
    if (n > turns) return;
    for (const member of ['host', 'guest']) {
      const payload = resumed ? (n === 5 && member === 'guest' ? '0f0f100f' : n === 40 ? '100d' : '') : n === 3 ? '04' : n === 40 ? '100d' : '';
      feed.push({ type: 'turn', member, turn: n, frame: turnFrame(n, payload) });
    }
  };
  const phases = [];
  let arrived = 0;
  const arrive = (n) => { while (arrived < n) push(++arrived); };
  arrive(behind);
  for (let n = 1; n <= turns; n++) {
    if (behind) arrive(n + behind);
    feed._viewerFinished(turnFrame(n));
    arrive(n + behind); // on time: just after this SC2 is ready for it
    phases.push(feed.timing.phase);
    for (let i = 0; i < turnMs; i++) { clock += 1; t.mock.timers.tick(1); }
  }
  const { held } = feed.timing;
  feed.stop();
  return { sent, phases, held, timing: feed.timing };
}

test('spectators: on time or minutes behind, the same turns, bytes and phases; only a late one is held', (t) => {
  for (const [resumed, turnMs] of [[false, 62], [false, 100], [false, 150], [true, 91]]) {
    const onTime = watch(t, { behind: 0, resumed, turnMs });
    const late = watch(t, { behind: 30, resumed, turnMs });
    const veryLate = watch(t, { behind: 115, resumed, turnMs });
    const label = `${turnMs} ms, resumed: ${resumed}`;
    assert.equal(onTime.held, 0, label);
    assert.ok(late.held > 0 && veryLate.held > 0, label);
    assert.deepEqual(late.sent, veryLate.sent, label);
    assert.deepEqual(late.sent.slice(0, onTime.sent.length), onTime.sent, label);
    assert.deepEqual([...new Set(late.phases)], resumed ? ['live', 'countdown', 'live'].slice(0, 2) : ['loading', 'countdown', 'live'], label);
    assert.equal(late.phases.at(-1), 'live', label);
    for (const v of [late, veryLate]) assert.equal(v.phases.indexOf('countdown'), late.phases.indexOf('countdown'), 'by the turn, not the clock');
    assert.deepEqual([late.timing.phase, late.timing.lastTurn], ['ended', Infinity]);
  }
});

test('spectators: the 3-2-1 lock is still there, and an unclear one stops the view', () => {
  const v = new TimingController({ side: 'viewer', turnMs: 62 });
  const turn = (n, a = '', b = '') => v.turn(n, [{ name: 'host', payload: Buffer.from(a, 'hex') }, { name: 'guest', payload: Buffer.from(b, 'hex') }]);
  assert.deepEqual([turn(1, '04', '04'), v.phase], [null, 'countdown']);
  assert.equal(turn(2).toString('hex'), '0f00');
  assert.equal(turn(3), null);
  assert.equal(turn(4, '', '100d').toString('hex'), '1000');
  assert.equal(v.phase, 'live');

  const odd = new TimingController({ side: 'viewer', turnMs: 62 });
  const players = (hex) => ['host', 'guest'].map((name) => ({ name, payload: Buffer.from(hex, 'hex') }));
  odd.turn(1, players('04'));
  assert.throws(() => odd.turn(2, players('ff100d')), /unclear/);
  assert.equal(odd.phase, 'unclear');
});

// --- Call sites ------------------------------------------------------------------------------------------

test('resumed match: the controller has what SC2 really has, and starts over with new SC2s', async () => {
  const timing = new TimingController({ side: 'player', kind: 'rehost', shadow: true });
  const { tunnel } = tunnelWith(timing, { barrier: new TurnBarrier() });
  const player = new ResumePlayer({ createRunner: () => null, tunnel, playerId: 1, targetLoop: 1000 });
  player._helper = { ask: async (cmd) => (cmd === 'live' ? { perTurn: 371, buffer: 0 } : {}), close() {} };
  player._runner = { running: true, monitorResumed() {} };
  assert.match(timing.describe(), /not agreed yet/);
  await player.call('setLive', { turnMs: 91 });
  assert.deepEqual([timing.settings.units, timing.settings.buffer, timing.phase], [371, 0, 'loading']);
  await player.call('go');
  assert.equal(timing.phase, 'live');
  assert.equal(player._runner.timing, timing);
  tunnel.resetBarrier();
  assert.deepEqual([timing.phase, timing.settings], ['loading', null]);
  tunnel.stop();
  assert.equal(timing.phase, 'ended');
});

test('SC2 is asked for its frame time only for the report, and a failing ping ends nothing', async () => {
  const runner = new SC2MatchRunner({ sc2Root: '', projectRoot: '', config: {} });
  let pings = 0;
  runner.client = { ping: async () => { pings += 1; if (pings > 4) throw new Error('closed'); } };
  await runner._timeFrames();
  runner.timing = new TimingController({ side: 'player', turnMs: 62 });
  await runner._timeFrames();
  assert.equal(pings, 0);
  const gaps = [];
  runner.timing = { watching: true, frameGap: (ms) => gaps.push(ms) };
  await runner._timeFrames();
  await runner._timeFrames();
  assert.deepEqual([pings, gaps.length], [3, 3], 'not more often than every 750 ms, however often the end is asked for');
  runner._framesAt = -Infinity;
  await runner._timeFrames();
  assert.deepEqual([pings, gaps.length], [5, 4]);
});

test('the report comes once, at the end, and only if there was something to count', () => {
  const texts = [];
  const make = () => new TimingController({ side: 'player', turnMs: 62, shadow: true, onReport: (x) => texts.push(x) });
  make().end();
  const timing = make();
  timing.shadow.count.turns = 5;
  timing.end();
  timing.end();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /^player, normal match, 62 ms turns worth 63\.3 ms of game.*every turn passed on at once; report only: 5 turns/);
});

test('selection is the same one everywhere', () => {
  assert.equal(chooseTurn({ medianMs: 80, p90Ms: 84 }).turnMs, 100);
  assert.equal(selectResumeTurn({ medianMs: 80, p90Ms: 84 }), 91);
  assert.equal(require('../src/sc2/resumeCoordinator').selectResumeTurn, selectResumeTurn);
});

test('lobby host: only a match over a connection has a controller, with the agreed length and no report by default', async (t) => {
  const make = (remoteAddress) => {
    const host = new LobbyHost({ name: 'L', lanOnly: true, hostName: 'H', hostIp: '127.0.0.1', map: { name: 'm', fileName: 'm.SC2Map', fullPath: __filename }, hostHelperStatus: { canRunHelper: true, checked: true } });
    host._addSystemChat = () => {};
    const ws = Object.assign(new EventEmitter(), { remoteAddress, send() {}, close() {} });
    host._handleWsConnection(ws);
    ws.emit('message', JSON.stringify({ type: 'hello', name: 'G', hasMap: true, turnScaling: null, guestHelperStatus: { helperState: 'ok', checked: true } }));
    host.slots.find((s) => s.name === 'G').ready = true;
    host.slots[0].ready = true;
    t.after(() => host.stopTunnels());
    return host;
  };
  const host = make('10.0.0.2');
  const payload = host.prepareLaunch();
  assert.deepEqual([host.timing.watching, host.timing.turnMs, host.timing.kind], [false, null, 'normal']);
  assert.equal([...host.tunnels.values()][0].timing, host.timing);
  assert.equal([...host.tunnels.values()][0].stun, null, 'a LAN lobby');
  await host.negotiateTurnInterval(payload, {});
  assert.equal(host.timing.settings.turnMs, 62);
  const first = host.timing;
  host.resetToWaiting('stopped');
  assert.equal(first.phase, 'ended');
  host.slots[0].ready = true;
  host.slots.find((s) => s.name === 'G').ready = true;
  host.prepareLaunch({ timingShadow: true });
  assert.ok(host.timing !== first && host.timing.watching);
  const same = make('127.0.0.1');
  same.prepareLaunch({ timingShadow: true });
  assert.equal(same.timing, null);
});

test('a broken report cannot stop the tunnel from closing or a resumed match from starting over', (t) => {
  t.mock.method(console, 'warn', () => {});
  const fail = () => { throw new Error('broken'); };
  for (const breakIt of [
    (timing) => { timing.shadow.describe = fail; },
    (timing) => { timing._onReport = fail; },
    (timing) => { timing.shadow.reset = () => { throw null; }; },
  ]) {
    const timing = new TimingController({ side: 'player', turnMs: 62, shadow: true });
    timing.shadow.count.turns = 5;
    const s = tunnelWith(timing, { barrier: new TurnBarrier() });
    const sock = s.connect('h1');
    let closed = false;
    sock.destroy = () => { closed = true; };
    sock.emit('data', turnFrame(1));
    breakIt(timing);
    s.tunnel.resetBarrier();
    if (timing.shadow) timing.shadow.count.turns = 5;
    assert.match(timing.describe(), /every turn passed on at once/);
    s.tunnel.stop();
    assert.deepEqual([closed, timing.phase, timing._watch, timing.watching], [true, 'ended', null, false]);
  }
});

test('frame times: one series at a time, none once the match is over', async () => {
  const runner = new SC2MatchRunner({ sc2Root: '', projectRoot: '', config: {} });
  let pings = 0;
  let answer;
  runner.client = { ping: () => { pings += 1; return new Promise((r) => { answer = r; }); } };
  runner.timing = { watching: true, frameGap() {} };
  const first = runner._timeFrames();
  await runner._timeFrames();
  assert.equal(pings, 1, 'SC2 has not answered the first one yet');
  runner._endedEmitted = true;
  answer();
  await first;
  assert.equal(pings, 1);
});

test('LAN lobbies: the tunnel asks no STUN server', async (t) => {
  const run = async (stun) => {
    let asked = 0;
    const s = tunnelWith(null, { wanUdpPort: 0, stun: stun && (async () => { asked += 1; return null; }) });
    t.after(() => s.tunnel.stop());
    await s.tunnel._startWanUdp();
    const { udpBlocked } = s.tunnel;
    s.tunnel.stop();
    return [asked, udpBlocked];
  };
  assert.deepEqual((await run(null)), [0, false]);
  assert.equal((await run(true))[0], 1);
});
