'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const { ResumeRecorder, lobbyWithGuest } = require('../src/net/resumeRecorder');
const { TurnBarrier } = require('../src/net/turnBarrier');
const { ViewerFeed } = require('../src/net/viewerFeed');
const { LiveViewer } = require('../src/liveViewer');
const { ResumeCoordinator } = require('../src/sc2/resumeCoordinator');
const { ResumeViewer, readMark } = require('../src/sc2/resumeViewer');
const { getBuildProfile } = require('../src/sc2/guestInputUnlock');
const { makeReplay } = require('./helper/replayFixture');
const { frames } = require('./fixtures/wire/frames.json');
const resumed = require('./fixtures/wire/resumed.json');

const hex = (s) => Buffer.from(s, 'hex');
const LOBBY = hex(resumed.lobby.toGuest);
const ROSTER = hex(resumed.lobby.guestRoster);
const ROSTER_TURN = wire.turnHeader(ROSTER).seq;
const J = ROSTER_TURN + 1; // the viewer is announced one turn after the Guest
const HOST = wire.senderOf(ROSTER);
const GUEST = 0x1234567;
const turnOf = (sender, n, payload) => wire.buildTurn({ seq: n & 0xffff, ack: (n - 1) & 0xffff, sender, hash: (n * 7) & 0xffff, payload });
const tick = () => new Promise((r) => { setImmediate(r); });
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };

function offer() {
  const b = Buffer.alloc(120);
  b[0] = 0x04;
  b.writeUInt16BE(1111, 42);
  return b;
}

/** What the tunnel of Host's PC sees up to the Guest's place in the lobby. */
function openLobby(recorder) {
  recorder.hostUdp(offer());
  recorder.frame(hex(frames.helloReply), false);
  recorder.frame(LOBBY, false);
  recorder.frame(ROSTER, false);
}

function recording(last = J + 3) {
  const recorder = new ResumeRecorder({ side: 'host' });
  openLobby(recorder);
  for (let n = J; n <= last; n++) {
    recorder.frame(turnOf(GUEST, n), true);
    recorder.frame(turnOf(HOST, n), false);
  }
  return recorder;
}
const turnsOf = (recorder, member) => recorder.history.records.filter((r) => r.type === 'turn' && r.member === member);

// --- The recorder -----------------------------------------------------------------------------------

test('recorder: the lobby for a third member is the one SC2 itself sent', () => {
  const real = hex(resumed.lobby.toObserver);
  const joinTurn = real.at(-4) * 32 + real.at(-3) + 1; // in that capture
  const made = lobbyWithGuest(LOBBY, ROSTER, joinTurn);
  const differs = [...real.keys()].filter((i) => made[i] !== real[i]);
  assert.deepEqual([made.length, differs], [real.length, []]);
  assert.equal(wire.parseLobbySeed(made), wire.parseLobbySeed(real), 'the seed is calculated, not copied');
});

test('recorder: the history starts with the made-up announcement and has every turn once, in order', () => {
  const recorder = recording();
  const { records } = recorder.history;
  assert.equal(recorder.error, null);
  assert.deepEqual([records[0].type, records[0].joinTurn], ['start', J]);
  assert.deepEqual(new Set(records.map((r) => r.type)), new Set(['start', 'turn']), 'no record type that other apps do not know');
  for (const member of ['host', 'guest']) assert.deepEqual(turnsOf(recorder, member).map((r) => r.turn), [J - 1, J, J + 1, J + 2, J + 3]);
  const [before, roster, next] = turnsOf(recorder, 'host').map((r) => r.frame);
  assert.equal(wire.parseRoster(before), null, 'the Guest is in the lobby frame already');
  assert.ok(wire.parseRoster(roster));
  assert.equal(wire.turnHeader(next).ack, J + 1, "acknowledges the viewer's own turns");
  assert.equal(wire.turnHeader(next).hash, wire.turnHeader(turnOf(HOST, J + 1)).hash);
});

test('recorder: the same history on the PC of either player; repeats and the wrong sender change nothing', () => {
  const other = new ResumeRecorder({ side: 'guest' });
  other.hostUdp(offer());
  other.frame(LOBBY, false); // not from Host
  for (const f of [hex(frames.helloReply), LOBBY, ROSTER, ROSTER]) other.frame(f, true);
  for (let n = J; n <= J + 3; n++) {
    other.frame(turnOf(GUEST, n), false);
    other.frame(turnOf(HOST, n), true);
    other.frame(turnOf(HOST, n), true);
  }
  assert.equal(other.error, null);
  assert.deepEqual(other.history.records, recording().history.records);
});

test('recorder: a missing turn or an unseen lobby ends the recording, never the match', () => {
  const recorder = recording();
  recorder.frame(turnOf(HOST, J + 5), false);
  assert.match(recorder.error.message, /turn \d+ is missing/);
  assert.equal(recorder.history.ended, true);
  recorder.frame(turnOf(HOST, J + 6), false); // still quiet
  const late = new ResumeRecorder({ side: 'host' });
  late.frame(ROSTER, false);
  late.frame(turnOf(GUEST, J), true);
  assert.doesNotThrow(() => late.frame(turnOf(HOST, J), false));
  assert.match(late.error.message, /was not seen/);
});

/** What a recording says after its last turn, as [type, member, via, turn, reason]. */
const endOf = (recorder) => recorder.history.records.filter((r) => !['start', 'turn'].includes(r.type))
  .map((r) => [r.type, r.member, r.via, r.turn, r.reason].filter((x) => x !== undefined));

test('recorder: a player whose SC2 vanished is dropped once the survivor\'s SC2 says Victory, on either PC', () => {
  const N = J + 3;
  for (const side of ['host', 'guest']) {
    for (const lost of ['host', 'guest']) {
      const survivor = lost === 'host' ? 'guest' : 'host';
      const recorder = new ResumeRecorder({ side });
      const from = (who) => who !== side; // inbound
      recorder.hostUdp(offer());
      for (const f of [hex(frames.helloReply), LOBBY, ROSTER]) recorder.frame(f, from('host'));
      for (let n = J; n <= N; n++) {
        recorder.frame(turnOf(GUEST, n), from('guest'));
        recorder.frame(turnOf(HOST, n), from('host'));
      }
      recorder.frame(turnOf(survivor === 'host' ? HOST : GUEST, N + 1), from(survivor)); // it waits with this one
      recorder.closed(lost === side);
      assert.deepEqual(endOf(recorder), [], 'nothing is decided yet');
      recorder.won(survivor === side);
      assert.deepEqual(endOf(recorder), [['closed', lost, N], ['leave', lost, survivor, N, wire.LEAVE_REASON.DROPPED], ['end']]);
      const leave = wire.parseLeave(recorder.history.records.at(-2).frame);
      assert.deepEqual([leave.member, leave.memberCode, leave.lastTurn, leave.reason], [...(lost === 'host' ? [1, 1] : [2, 3]), N, 12]);
      recorder.closed(survivor === side);
      assert.equal(endOf(recorder).length, 3);
    }
  }
});

test('recorder: no result is made up when both SC2s are gone or both claim the victory', () => {
  const both = recording();
  both.closed(true);
  both.closed(false);
  both.end();
  assert.deepEqual(endOf(both), [['end']]);

  const split = recording(); // the connection broke, and each SC2 dropped the other one
  split.won(true);
  split.won(false);
  split.closed(true);
  assert.deepEqual(endOf(split), [['end']]);

  const early = new ResumeRecorder({ side: 'host' }); // before the lobby was complete
  early.closed(true);
  early.won(false);
  assert.deepEqual(early.history.records, []);
});

test('recorder: a proper goodbye stays the only one; a winner whose opponent is killed on the result gets one', () => {
  const N = J + 3;
  const recorder = recording();
  recorder.frame(wire.buildLeave({ seq: 1, ack: 1, sender: GUEST, memberCode: 3, member: 2, lastTurn: N & 0xffff }), true);
  recorder.won(true);
  recorder.closed(false);
  recorder.closed(true);
  assert.deepEqual(endOf(recorder), [['leave', 'guest', 'guest', N, 0]]);

  const killed = recording();
  killed.won(true);
  assert.deepEqual(endOf(killed), [], 'both still look at the result');
  killed.closed(false);
  assert.deepEqual(endOf(killed).map(([type]) => type), ['closed', 'leave', 'end']);

  // New SC2s after a retry start without the old reports.
  const retried = recording();
  retried.closed(false);
  retried.reset();
  openLobby(retried);
  for (let n = J; n <= N; n++) { retried.frame(turnOf(GUEST, n), true); retried.frame(turnOf(HOST, n), false); }
  retried.won(true);
  assert.deepEqual(endOf(retried), []);
});

test('barrier: gives the recorder every frame, also those it holds back, and starts it anew with new SC2s', () => {
  const recorder = new ResumeRecorder({ side: 'host' });
  const barrier = new TurnBarrier({ recorder });
  recorder.hostUdp(offer());
  barrier.outgoing('1', Buffer.concat([hex(frames.helloReply), LOBBY, ROSTER]));
  barrier.incoming('1', turnOf(GUEST, J));
  barrier.outgoing('1', turnOf(HOST, J));
  barrier.hold(J);
  assert.deepEqual(barrier.outgoing('1', turnOf(HOST, J + 1)), []);
  assert.equal(turnsOf(recorder, 'host').at(-1).turn, J + 1);
  const old = recorder.history;
  barrier.reset();
  assert.equal(old.ended, true);
  assert.deepEqual(recorder.history.records, []);
});

test('recorder: a viewer gets the 3-2-1 once, with the same turn as the players, on either PC', () => {
  for (const side of ['host', 'guest']) {
    const recorder = new ResumeRecorder({ side });
    const barrier = new TurnBarrier({ recorder });
    const from = (who, bytes) => (who === side ? barrier.outgoing('1', bytes) : barrier.incoming('1', bytes));
    recorder.hostUdp(offer());
    from('host', Buffer.concat([hex(frames.helloReply), LOBBY, ROSTER]));
    for (let n = J; n <= J + 6; n++) {
      if (n === J + 4) barrier.countdown(J + 4);
      from('guest', turnOf(GUEST, n, hex('ab')));
      from('host', turnOf(HOST, n, hex('ab')));
    }
    assert.equal(recorder.error, null);
    const withIt = recorder.history.records.filter((r) => r.type === 'turn' && wire.parseTurn(r.frame)?.payload.toString('hex') === '0f0f100fab');
    assert.deepEqual(withIt.map((r) => [r.member, r.turn]), [['host', J + 4]]);
    const { hash } = wire.parseTurn(withIt[0].frame);
    assert.equal(hash, wire.parseTurn(turnOf(HOST, J + 4)).hash, "the players' hash stays");
  }
});

// --- The feed ---------------------------------------------------------------------------------------

test('feed: a resumed match has a limit, other matches have none', async () => {
  assert.equal(new ViewerFeed({ turnMs: 62 }).limit, Infinity);
  const feed = new ViewerFeed({ turnMs: 62, resumed: true });
  feed.limit = 5;
  assert.equal(feed.limit, 5);
  const waiting = feed.whenPlaying();
  feed.stop();
  await assert.rejects(waiting, /stopped/);
  await assert.rejects(feed.whenReceived(3), /stopped/);
});

// --- The marks --------------------------------------------------------------------------------------

const MARKS = [
  { kind: 'bulk', turn: 32, loop: 9, loops: 128 },
  { kind: 'bulkEnd', turn: 42, loop: 1289 },
  { kind: 'takeover', turn: 50, loop: 1344 },
  { kind: 'live', turn: 58, loop: 1352, turnMs: 91 },
];

test('marks: only complete ones with sane numbers are read', () => {
  for (const m of MARKS) assert.equal(readMark(m).kind, m.kind);
  for (const bad of [null, {}, { ...MARKS[0], loops: 1 }, { ...MARKS[0], loops: 129 }, { ...MARKS[1], turn: -1 }, { ...MARKS[1], loop: 1.5 },
    { ...MARKS[3], turnMs: undefined }, { kind: 'other', turn: 1, loop: 1 }]) assert.equal(readMark(bad), null);
});

/** Two players in perfect lockstep. */
function coordinator(opts, { failFirst = false } = {}) {
  let tries = 0;
  const s = { loop: 0, sent: 2, held: 0, bulk: 1 };
  const side = (first) => ({
    async call(step, args) {
      if (step === 'start' && first) tries++;
      if (step === 'reset' && first) Object.assign(s, { loop: 0, sent: 2, bulk: 1 });
      if (first && step === 'step') { s.loop += args.count; s.sent += args.count; }
      if (first && step === 'hold') s.held = args.stopTurn;
      if (first && step === 'waitStop') { s.loop = args.loop; s.sent = s.held + 1; }
      const wrong = failFirst && tries === 1 ? 1 : 0;
      await null;
      return { loop: s.loop, left: 0, sent: s.sent, received: s.sent, recent: Array.from({ length: Math.min(20, s.sent) }, (_, i) => [s.sent - i, 1, 1 + wrong]).reverse() };
    },
  });
  return new ResumeCoordinator({
    players: [side(true), side(false)], targetLoop: 6000, countdown: false, wait: async () => {}, measureRtt: async () => ({ medianMs: 90, p90Ms: 95 }), ...opts,
  });
}

test('coordinator: marks fit together, so that turns and loops add up from one to the next', async () => {
  const marks = [];
  await coordinator({ onMark: (m) => marks.push(m) }).run();
  assert.deepEqual(marks.map((m) => m.kind), ['bulk', 'bulkEnd', 'bulk', 'bulkEnd', 'takeover', 'live']);
  assert.ok(marks.every((m) => readMark(m)));
  let worth = 1;
  marks.reduce((a, b) => {
    worth = a.kind === 'bulk' ? a.loops : 1;
    assert.equal(b.loop - a.loop, (b.turn - a.turn) * worth, `${a.kind} to ${b.kind}`);
    return b;
  });
  assert.deepEqual([marks[4].loop, marks[5].turnMs], [6000, 91]);
});

test('coordinator: says when a try is void, and a failing viewer side never stops the players', async () => {
  const seen = [];
  const log = [];
  await coordinator({
    onMark: (m) => { seen.push(m.kind); throw new Error('viewer trouble'); }, onRetry: () => seen.push('retry'), log: (m) => log.push(m),
  }, { failFirst: true }).run();
  assert.equal(seen.filter((x) => x === 'retry').length, 1);
  assert.equal(seen.at(-1), 'live');
  assert.ok(log.some((l) => /viewer trouble/.test(l)));
});

// --- The viewer's PC -------------------------------------------------------------------------------

/** A ResumeViewer with a real order of steps but no SC2: `steps` is what happened. */
function setup(t, { hash = true, helperStep = () => {}, warm = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, data) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return p; };
  const steps = [];
  const runner = Object.assign(new EventEmitter(), {
    running: true, exePath: 'SC2_x64.exe',
    async startForResume(o) { steps.push('sc2'); assert.equal(o.observer, true); return { pid: 1, baseBuild: 98745, client }; },
    async abortLaunch() { steps.push('sc2 closed'); runner.running = false; },
  });
  const client = {
    async warmstartGame(o) { steps.push(`warmstart ${o.playerId}`); return { warmstartGame: warm }; },
    async joinGame() { steps.push('join'); return { joinGame: {} }; },
  };
  let options;
  const viewer = new ResumeViewer({
    createRunner: () => runner,
    verifyHash: () => ({ ok: hash }),
    createHelper: (o) => {
      options = o;
      return {
        async start() { steps.push('helper'); },
        async ask(cmd, args = {}) {
          if (cmd === 'arm') o.onEvent({ event: 'armed' });
          steps.push([cmd, ...Object.values(args), `up to turn ${feed.limit}`].join(' '));
          await helperStep(cmd);
          return { perTurn: 371, buffer: 1472 };
        },
        close() { steps.push('helper closed'); },
      };
    },
  });
  const feed = { ready: Promise.resolve(), whenPlaying: async () => {}, whenReceived: async () => {}, limit: null, turnMs: 62, startPacing: (o) => steps.push(`pacing ${JSON.stringify(o)} up to turn ${feed.limit}`) };
  const log = { status: [], ended: [] };
  viewer.on('status', (s) => log.status.push(`${s.phase}: ${s.message}`));
  viewer.on('ended', (info) => log.ended.push(info));
  const opts = {
    feed, portConfig: {}, playerName: 'Observer', replayPath: file('a.SC2Replay', makeReplay()), mapPath: file('a.SC2Map', 'map'), mapName: 'M', targetLoop: 1344,
  };
  return { viewer, runner, feed, steps, log, watch: () => viewer.watch(opts), helper: () => options };
}

test('viewer: every step in order; player_id 0; turns are passed on only up to the next mark', async (t) => {
  assert.ok(getBuildProfile(98745).resumeViewerTurnBuffer);
  const s = setup(t);
  const done = s.watch();
  await settle();
  assert.equal(s.steps.at(-1), 'run up to turn null', 'waits for the first mark');
  for (const m of MARKS) s.viewer.mark(m); // the players were much faster
  await done;
  assert.deepEqual(s.steps, [
    'sc2', 'helper', 'warmstart 0', 'arm up to turn null', 'join', 'run up to turn null',
    'wait-stop 9 up to turn 31', 'pace 128 up to turn 31',
    'wait-stop 1289 up to turn 41', 'pace 1 up to turn 41',
    'wait-stop 1344 up to turn 49', 'wait-stop 1345 up to turn 50', 'stop-replay 1345 up to turn 50',
    'wait-stop 1352 up to turn 57', 'live 91 up to turn 57',
    'pacing {"turnMs":91,"perTurn":371,"buffer":1472,"turn":58} up to turn 57',
  ]);
  assert.deepEqual([s.viewer.live, s.viewer.complete, s.feed.limit, s.feed.turnMs], [true, true, Infinity, 91]);
  assert.equal(s.log.status.at(-1), 'in_game: Observing M live, resumed at 1:00');
});

test('viewer: a wrong SC2_x64.exe never gets a helper; SC2 errors are named', async (t) => {
  const wrong = setup(t, { hash: false });
  await assert.rejects(wrong.watch(), /does not match the verified build/);
  assert.deepEqual(wrong.steps, ['sc2']);
  await assert.rejects(setup(t, { warm: { error: 3, errorDetails: 'bad map' } }).watch(), /could not load the replay: 3 bad map/);
});

test('viewer: stopping while it waits ends SC2 before the helper, and reports nothing more', async (t) => {
  const s = setup(t);
  const done = s.watch();
  await settle();
  await Promise.all([assert.rejects(done, /cancelled/), s.viewer.stop()]);
  assert.deepEqual(s.steps.slice(-2), ['sc2 closed', 'helper closed']);
  s.runner.emit('ended', { reason: 'x' });
  assert.deepEqual(s.log.ended, []);
});

test('viewer: SC2 closed or the match over during the live view is one clean end', async (t) => {
  const s = setup(t);
  for (const m of MARKS) s.viewer.mark(m);
  await s.watch();
  s.runner.emit('ended', { reason: 'observer_closed' });
  s.runner.emit('ended', { reason: 'observer_closed' });
  await settle();
  assert.deepEqual(s.log.ended, [{ reason: 'observer_closed' }]);
  assert.equal(s.runner.running, false);
});

test('viewer: a mark from another app version is refused', (t) => {
  assert.throws(() => setup(t).viewer.mark({ kind: 'new', turn: 1, loop: 1 }), /another app version/);
});

/** The spectator's app around it, in a resumed match. */
function spectator(t) {
  const made = [];
  const failed = [];
  const v = new LiveViewer({
    send() {}, createRunner: () => assert.fail('not for a resumed match'), onView() {}, prepareFiles: async () => ({ mapFullPath: 'm', replayPath: 'r' }),
    onRunner: (r, message, isError) => { if (isError) failed.push(message); },
    createResumeViewer: () => {
      const r = Object.assign(new EventEmitter(), { live: false, complete: false, marks: [], mark(m) { r.marks.push(m.kind); }, watch: (o) => { r.options = o; return new Promise(() => {}); }, async abortLaunch() { r.killed = true; } });
      made.push(r);
      return r;
    },
  });
  t.after(() => v.close());
  const launch = (stream, marks) => { v.launch({ type: 'observer_launch', stream, turnMs: 62, map: { name: 'M' }, slots: [], resume: { loop: 1344 }, marks }); };
  return { v, made, failed, launch };
}

test('spectator: a match without a result says so at once, then the view closes; one with a result stays open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { v, made, failed, launch } = spectator(t);
  const told = [];
  const closed = [];
  v.onInterrupted = (m) => told.push(m);
  v.onRunner = (r, message) => { if (!r) closed.push(message); };
  launch(1, []);
  await settle();
  made[0].options.feed.emit('finished', { cut: true });
  assert.match(told[0], /^Match interrupted: .*before there was a result/);
  assert.deepEqual([v.active, closed], [true, []]);
  t.mock.timers.tick(5000);
  assert.deepEqual([v.active, made[0].killed, closed, failed], [false, true, told, []]);

  launch(2, []);
  await settle();
  made[1].options.feed.emit('finished', { cut: false });
  t.mock.timers.tick(60000);
  assert.deepEqual([v.active, told.length], [true, 1]);
});

test('spectator: gets earlier and later marks of its own stream; a retry starts a new viewer', async (t) => {
  const { v, made, launch } = spectator(t);
  launch(1, MARKS.slice(0, 2));
  await settle();
  v.mark({ stream: 1, mark: MARKS[2] });
  v.mark({ stream: 7, mark: MARKS[3] });
  assert.deepEqual(made[0].marks, ['bulk', 'bulkEnd', 'takeover']);
  assert.deepEqual([made[0].options.targetLoop, made[0].options.replayPath], [1344, 'r']);
  const first = made[0].options.feed;
  first.startPacing({ turnMs: 91, perTurn: 371, buffer: 1472, turn: 58 });
  first._pacer.take = () => 50;
  first._pace(59);
  assert.ok(first._holdTimer);
  launch(2, []);
  await settle();
  assert.deepEqual([first._holdTimer, first._pacer, made[1].options.feed._pacer], [null, null, null], 'nothing of the old view is left');
  assert.deepEqual([made.length, made[0].killed, made[1].marks.length], [2, true, 0]);
});
