'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { WaitingWindow } = require('../src/sc2/waitingWindow');
const { StallNotice } = require('../src/net/connectionHealth');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { checkReplay } = require('../src/replay/replayFile');
const { makeReplay } = require('./helper/replayFixture');
const { Status } = require('../src/proto/sc2proto');

const later = () => new Promise((resolve) => { setImmediate(resolve); });
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await later(); };

/** `answers`: what each helper run does, given its onEvent. */
function windowWith(answers, opts = {}) {
  const runs = [];
  const w = new WaitingWindow({
    pid: 7, baseBuild: 98745, logPath: null, ensureRuntime: async () => ({ pythonExe: 'python' }), ...opts,
    runHelper: async (exe, command, args, { onEvent }) => { runs.push(args.slice(4)); return answers.shift()(onEvent); },
  });
  return { w, runs };
}
const opened = async (say) => { say({ event: 'clearing', value: 57 }); return { ok: true, status: 'open', restored: true }; };
const killed = async (say) => { say({ event: 'clearing', value: 57 }); return { ok: false, error: 'killed' }; };

test('the window opens with one helper run, and two askers share it', async () => {
  const { w, runs } = windowWith([opened]);
  assert.deepEqual(await Promise.all([w.open(), w.open()]), ['open', 'open']);
  assert.deepEqual(runs, [[]]);
});

test('a helper that dies while the value is cleared is followed by one that only restores', async () => {
  const { w, runs } = windowWith([killed, async () => ({ ok: false }), async () => ({ ok: true, status: 'open' })]);
  assert.equal(await w.open(), 'open', 'it had opened before the helper died');
  assert.deepEqual(runs, [[], ['--restore', '57'], ['--restore', '57']]);

  const before = windowWith([async () => ({ ok: false, status: 'not_playing' })]);
  assert.equal(await before.w.open(), 'not_playing');
  assert.equal(before.runs.length, 1, 'nothing was cleared, nothing to restore');

  let alive = true;
  const gone = windowWith([async (say) => { alive = false; return killed(say); }], { alive: () => alive });
  await gone.w.open();
  assert.equal(gone.runs.length, 1, 'SC2 has exited');
});

test('settle waits until the value is back, recovery included, and lets no helper start after it', async () => {
  let die;
  let restored = false;
  const { w, runs } = windowWith([
    (say) => new Promise((resolve) => { say({ event: 'clearing', value: 57 }); die = () => resolve({ ok: false }); }),
    async () => { await ticks(); restored = true; return { ok: true }; },
  ]);
  w.open();
  await ticks();
  let settled = false;
  const done = w.settle().then(() => { settled = true; });
  await ticks();
  assert.equal(settled, false);
  die();
  await done;
  assert.equal(restored, true);
  assert.equal(await w.open(), 'closed');
  assert.equal(runs.length, 2);
});

test('an unknown build, or no Python, only means no window', async () => {
  assert.equal(await windowWith([], { baseBuild: 1 }).w.open(), 'unsupported_build');
  assert.equal(await windowWith([], { ensureRuntime: async () => { throw new Error('not installed'); } }).w.open(), 'failed');
});

function notice(openWindow) {
  const drawn = [];
  let result = null;
  const link = { directUdpReady: true, remoteUdpPeer: { address: '10.0.0.2', port: 1 }, health: { start() {}, tick: () => result } };
  const n = new StallNotice({ link, peerName: 'Bob', sc2Answers: () => true, route: async () => '10.0.0.1', draw: async (lines, { above }) => { drawn.push([above, ...lines]); }, openWindow });
  return { n, drawn, tick: async (r) => { result = r; n.tick(); await ticks(); } };
}

test('one notice only: with SC2\'s window no text, without it the text', async () => {
  let asked = 0;
  const native = notice(async () => { asked += 1; return 'open'; });
  for (const seconds of [4, 5, 6]) await native.tick({ kind: 'link', seconds });
  assert.deepEqual([native.drawn, asked], [[], 1]);
  await native.tick(null);
  await native.tick({ kind: 'link', seconds: 4 });
  assert.equal(asked, 2, 'the next interruption gets a window of its own');

  const text = notice(async () => 'window_unknown');
  await text.tick({ kind: 'link', seconds: 4 });
  assert.match(text.drawn[0][1], /CONNECTION LOST/);
  assert.equal(text.drawn[0][0], false);
});

test('while the window is being opened nothing is drawn, and a late answer does not touch the next stall', async () => {
  const answers = [];
  const { drawn, tick } = notice(() => new Promise((resolve) => { answers.push(resolve); }));
  await tick({ kind: 'peer_game', seconds: 4 });
  assert.deepEqual(drawn, []);
  await tick(null);
  await tick({ kind: 'peer_game', seconds: 4 });
  answers[0]('not_opened');
  await ticks();
  assert.deepEqual(drawn, []);
  answers[1]('not_opened');
  await ticks();
  assert.equal(drawn.length, 1);
});

test('a second try after 5 s replaces the text, and there is no third', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const results = ['not_opened', 'open'];
  let asked = 0;
  const { drawn, tick } = notice(async () => { asked += 1; return results.shift() ?? 'not_opened'; });
  await tick({ kind: 'link', seconds: 4 });
  now = 3000;
  await tick({ kind: 'link', seconds: 7 });
  assert.equal(asked, 1);
  now = 6000;
  await tick({ kind: 'link', seconds: 10 });
  await tick({ kind: 'link', seconds: 10 });
  assert.deepEqual([asked, drawn.at(-1)], [2, [true]], 'the text is cleared');

  const never = notice(async () => { asked += 1; return 'not_opened'; });
  asked = 0;
  for (let i = 0; i < 6; i++) { now += 6000; await never.tick({ kind: 'link', seconds: 4 + 6 * i }); }
  assert.equal(asked, 2);
});

test('a PC that is cut off itself says so next to SC2\'s window, which names the other player', async () => {
  const { drawn, tick } = notice(async () => 'open');
  await tick({ kind: 'own_network', seconds: 5 });
  await tick({ kind: 'own_network', seconds: 6 });
  assert.deepEqual(drawn, [[true, 'This PC has lost its network.', 'Check your cable or Wi-Fi.']]);
  await tick({ kind: 'link', seconds: 7 });
  assert.deepEqual(drawn.at(-1), [true]);
});

test('a frozen SC2 of our own is asked for no window', async () => {
  let asked = 0;
  const { drawn, tick } = notice(async () => { asked += 1; return 'open'; });
  await tick({ kind: 'own_game', seconds: 4 });
  assert.deepEqual([asked, drawn], [0, []]);
});

// --- The match runner ---

function running(t, { status = Status.in_game } = {}) {
  t.mock.method(console, 'log', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-ww-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = [];
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: dir, config: {} });
  const proc = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, kill() {} });
  const client = {
    closed: false, close() {}, drawText: async () => {},
    ping: async () => ({ status }),
    observation: async () => { log.push('observation'); return {}; },
    leaveGame: async () => { log.push('leave'); },
    quit: async () => { log.push('quit'); proc.exitCode = 0; },
  };
  let restore;
  runner._createWaitingWindow = () => ({ open: async () => 'open', settle: () => { log.push('settle'); return new Promise((resolve) => { restore = () => { log.push('restored'); resolve(); }; }); } });
  Object.assign(runner, { running: true, proc, client, link: { directUdpReady: true, health: { start() {}, tick: () => null } } });
  t.after(() => runner._cleanup());
  return { runner, log, restore: () => restore() };
}

test('Stop tells SC2 to leave only once the value is back', async (t) => {
  const { runner, log, restore } = running(t);
  runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: false, myPlayerId: 1 });
  const stopped = runner.stop();
  await ticks();
  assert.deepEqual(log, ['settle']);
  restore();
  await stopped;
  assert.deepEqual(log.slice(0, 4), ['settle', 'restored', 'leave', 'quit']);
});

test('the end of the match asks SC2 nothing before the value is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runner, log, restore } = running(t, { status: Status.ended });
  runner._readGameClock = async () => null;
  runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: false, myPlayerId: 1 });
  t.mock.timers.tick(800);
  await ticks();
  assert.deepEqual(log, ['settle']);
  restore();
  await ticks();
  assert.deepEqual(log.slice(0, 3), ['settle', 'restored', 'observation']);
});

// --- Replays right after the end ---

function saver(t, answers) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const { runner } = running(t);
  let asked = 0;
  const run = runner._saveReplay({ saveReplay: async () => { asked += 1; return answers.length > 1 ? answers.shift() : answers[0]; } }, 'Map').then((file) => ({ file }), (err) => ({ error: err.message }));
  return { result: async () => { for (let i = 0; i < 80; i++) { t.mock.timers.tick(250); await ticks(2); } return run; }, asked: () => asked };
}
const answer = (data) => ({ saveReplay: { data } });

test('an empty or cut-off replay is asked for again until it is whole', async (t) => {
  const whole = makeReplay();
  const { result, asked } = saver(t, [answer(Buffer.alloc(0)), {}, answer(whole.subarray(0, whole.length - 200)), answer(whole)]);
  const { file } = await result();
  assert.ok(fs.readFileSync(file).equals(whole));
  assert.equal(asked(), 4);
});

test('a replay that never comes ends in a reason after a few seconds, with no file', async (t) => {
  const { result, asked } = saver(t, [answer(Buffer.alloc(0))]);
  assert.deepEqual(await result(), { error: 'StarCraft II returned no replay' });
  assert.equal(asked(), 30);
});

test('when SC2 says that there is no replay, it is asked once', async (t) => {
  const { result, asked } = saver(t, [{ errors: ['Game not initialized.'] }]);
  assert.deepEqual([await result(), asked()], [{ error: 'Game not initialized.' }, 1]);
});

test('checkReplay: whole, cut off, damaged, empty, and formats it does not know', () => {
  const whole = makeReplay();
  assert.equal(checkReplay(whole), null);
  assert.match(checkReplay(whole.subarray(0, 1100)), /incomplete/);
  assert.match(checkReplay(Buffer.from('replay')), /not a StarCraft II replay/);
  const damaged = Buffer.from(whole);
  damaged[damaged.length - 5] ^= 0xff;
  assert.ok(checkReplay(damaged));
  assert.match(checkReplay(makeReplay({ loops: 0 })), /empty/);
  const other = Buffer.from(whole);
  other.writeUInt16LE(9, other.readUInt32LE(8) + 12);
  assert.equal(checkReplay(other), null);
});
