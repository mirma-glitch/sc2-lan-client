'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { ResumeCoordinator, selectResumeTurn, loopBlocker } = require('../src/sc2/resumeCoordinator');
const { ResumePlayer } = require('../src/sc2/resumePlayer');
const { RemoteResumePlayer, answerResumeCall } = require('../src/net/resumeLink');
const { TurnBarrier } = require('../src/net/turnBarrier');

/** Two SC2s in lockstep, as far as the coordinator can see them. `wrong(name, args, side)` can interfere. */
function fakeMatch({ wrong = () => {} } = {}) {
  const log = [];
  let sides;
  const fresh = () => { sides = [0, 1].map(() => ({ loop: 0, sent: 2, held: null, bulk: 1, hash: 0 })); };
  fresh();
  const step = {
    reset: () => fresh(),
    step: (s, { count }) => { s.loop += count; s.sent += count; },
    report: (s, _, side) => {
      const other = sides[1 - side];
      const common = Math.min(s.sent, other.sent);
      const recent = Array.from({ length: Math.min(20, common) }, (_x, i) => common - i).reverse().map((n) => [n, n + s.hash, n + other.hash]);
      return { loop: s.loop, left: 0, sent: s.sent, received: other.sent, recent };
    },
    hold: (s, { stopTurn }) => { s.held = stopTurn; },
    bulkOn: (s, { loops }) => { assert.ok(sides.every((x) => x.held !== null), 'bulk before both sides hold'); s.bulk = loops; },
    waitStop: (s, { loop }) => {
      assert.ok(s.held !== null && s.bulk > 1);
      assert.strictEqual(s.loop + s.bulk * (s.held - s.sent + 1), loop, 'the stop turn and the stop loop belong together');
      s.sent = s.held + 1;
      s.loop = loop;
    },
    bulkOff: (s) => { s.bulk = 1; },
    release: (s) => { assert.ok(sides.every((x) => x.bulk === 1), 'released before both sides are back to normal'); s.held = null; },
  };
  const players = [0, 1].map((side) => ({
    async call(name, args) {
      log.push(`${side}:${name}`);
      await null;
      const other = wrong(name, args, side, sides);
      if (other !== undefined) return other;
      return step[name]?.(sides[side], args, side);
    },
  }));
  return { players, log, order: () => log.filter((x) => x.startsWith('0:')).map((x) => x.slice(2)), state: () => sides };
}

const coordinate = (match, opts = {}) => new ResumeCoordinator({
  players: match.players, targetLoop: 6000, countdown: false, wait: async () => {}, measureRtt: async () => ({ medianMs: 90, p90Ms: 95 }), ...opts,
});

test('resume: both players go through every step in order and stand on the same loop at the takeover', async () => {
  const m = fakeMatch();
  let atTakeover;
  const inner = m.players[0].call;
  m.players[0].call = (name, args) => { if (name === 'takeOver') atTakeover = m.state().map((s) => [s.loop, s.sent]); return inner(name, args); };
  await coordinate(m, { countdown: true }).run();
  assert.deepStrictEqual(m.order().filter((x) => x !== 'report'), [
    'start', 'load', 'join', 'step',
    'hold', 'bulkOn', 'waitStop', 'bulkOff', 'release', // turns of 128 loops
    'hold', 'bulkOn', 'waitStop', 'bulkOff', 'release', // the rest in one turn
    'step', 'takeOver', 'step', 'step', 'step', 'unlock', 'setLive', 'countdown', 'go',
  ]);
  assert.strictEqual(atTakeover[0][0], 6000);
  assert.deepStrictEqual(atTakeover[0], atTakeover[1]);
  assert.strictEqual(m.log.filter((x) => x.endsWith(':go')).length, 2);
});

test('resume: both SC2s get the 3-2-1 with the same turn, one that neither has sent; none if it is off', async () => {
  for (const countdown of [true, false]) {
    const m = fakeMatch();
    const turns = [];
    let sent;
    for (const p of m.players) {
      const inner = p.call;
      p.call = (name, args) => {
        if (name === 'countdown') { turns.push(args.turn); sent = m.state().map((s) => s.sent); }
        return inner(name, args);
      };
    }
    await coordinate(m, { countdown }).run();
    assert.deepStrictEqual(turns, countdown ? [sent[0] + 1, sent[1] + 1] : []);
  }
});

test('resume: if one PC cannot add the countdown, neither goes live and both start over', async () => {
  let failed = false;
  const m = fakeMatch({ wrong: (name, args, side) => { if (name === 'countdown' && side === 1 && !failed) { failed = true; throw new Error('sent already'); } } });
  await coordinate(m, { countdown: true }).run();
  const order = m.order();
  assert.ok(order.indexOf('reset') < order.indexOf('go'));
  assert.strictEqual(order.filter((x) => x === 'go').length, 1);
});

test('resume: input is unlocked and the turn length set before the match runs', async () => {
  const m = fakeMatch();
  const seen = [];
  const c = coordinate(m);
  for (const p of m.players) { const inner = p.call; p.call = (n, a) => { if (['unlock', 'setLive', 'go'].includes(n)) seen.push(n + (a?.turnMs || '')); return inner(n, a); }; }
  await c.run();
  assert.deepStrictEqual(seen, ['unlock', 'unlock', 'setLive91', 'setLive91', 'go', 'go']);
});

test('resume: a player who has sent a turn more is caught up with before the takeover', async () => {
  let done = false;
  const m = fakeMatch({
    wrong: (name, args, side, sides) => {
      if (name === 'step' && sides[0].loop === 5992 && !done) { done = true; sides[1].sent += 1; }
      if (name === 'takeOver') assert.strictEqual(sides[0].sent, sides[1].sent);
      if (name === 'step' && args.count === 1 && side === 0 && sides[0].sent < sides[1].sent && sides[0].loop === 6000) { sides[0].sent += 1; return null; }
      return undefined;
    },
  });
  await coordinate(m).run();
  assert.ok(done);
});

test('resume: the turn before loop 0 always differs and is not compared, also at the earliest moment', async () => {
  const m = fakeMatch({ wrong: () => undefined });
  for (const p of m.players) {
    const inner = p.call;
    p.call = async (name, args) => {
      const value = await inner(name, args);
      if (name === 'report') value.recent = value.recent.map(([n, a, b]) => (n <= 6 ? [n, a, 0] : [n, a, b]));
      return value;
    };
  }
  await coordinate(m, { targetLoop: 448 }).run();
  assert.ok(!m.log.includes('0:reset'));
});

for (const [name, spoil] of [
  ['after the playback', (sides) => sides[0].loop >= 5000],
  ['after the takeover', (sides) => sides[0].loop > 6000],
]) {
  test(`resume: games that differ ${name} are closed and started again, never continued`, async () => {
    let tries = 0;
    const m = fakeMatch({
      wrong: (step, _, side, sides) => {
        if (step === 'start' && side === 0) tries++;
        if (tries < 3 && step === 'report' && spoil(sides)) sides[1].hash = 1;
      },
    });
    await coordinate(m).run();
    assert.strictEqual(tries, 3);
    assert.strictEqual(m.log.filter((x) => x === '1:reset').length, 2);
    assert.strictEqual(m.log.filter((x) => x === '1:go').length, 1);
  });
}

test('resume: gives up after 3 tries, and never goes live', async () => {
  const m = fakeMatch({ wrong: (step, _, side, sides) => { if (step === 'join') sides[1].hash = 1; } });
  await assert.rejects(coordinate(m).run(), /3 tries.*the two games differ after the playback/);
  assert.ok(!m.log.some((x) => /unlock|setLive|go$/.test(x)));
});

test('resume: turns are held until both PCs are back to normal; a failed one means a new try', async () => {
  let failed = false;
  const m = fakeMatch({ wrong: (step, _, side) => { if (step === 'bulkOff' && side === 1 && !failed) { failed = true; throw new Error('a write did not stay'); } } });
  await coordinate(m).run();
  const first = m.order().slice(0, m.order().indexOf('reset'));
  assert.ok(first.includes('bulkOff') && !first.includes('release'));
});

test('resume: a fatal error or a cancel ends it at once, without another try', async () => {
  const fatal = fakeMatch({ wrong: (step, _, side) => { if (step === 'load' && side === 1) throw Object.assign(new Error('not on this PC'), { fatal: true }); } });
  await assert.rejects(coordinate(fatal).run(), /not on this PC/);
  assert.ok(!fatal.log.includes('0:reset'));

  const m = fakeMatch({ wrong: (step) => (step === 'waitStop' ? new Promise(() => {}) : undefined) });
  const c = coordinate(m);
  const run = c.run();
  setTimeout(() => c.cancel(new Error('Bob disconnected')), 20);
  await assert.rejects(run, /Bob disconnected/);
});

test('resume: once one SC2 may be running, a failure is final', async () => {
  const m = fakeMatch({ wrong: (step, _, side) => { if (step === 'go' && side === 1) throw new Error('no answer'); } });
  await assert.rejects(coordinate(m).run(), /no answer/);
  assert.ok(!m.log.includes('0:reset'));
});

test('resume: turn length by round trip, and which moments are possible', () => {
  const turn = (medianMs, p90Ms = medianMs) => selectResumeTurn({ medianMs, p90Ms });
  assert.deepStrictEqual([turn(0), turn(45), turn(90), turn(90, 100), turn(90, 150), turn(180), selectResumeTurn(null)], [65, 78, 91, 91, 143, 143, 143]);
  assert.strictEqual(loopBlocker(6000, 22561), null);
  assert.match(loopBlocker(100, 22561), /earliest/);
  assert.match(loopBlocker(22500, 22561), /end of the replay/);
  assert.match(loopBlocker(NaN, 22561), /earliest/);
});

// --- Over the lobby connection --------------------------------------------------------------------

function linked(player, opts = {}) {
  const lost = [];
  const wire = (m) => JSON.parse(JSON.stringify(m));
  const remote = new RemoteResumePlayer({
    launchId: 'a', name: 'Bob', onLost: (e) => lost.push(e.message), replyMs: 50, send: (m) => answerResumeCall(player, wire(m), (r) => remote.handle(wire(r))), ...opts,
  });
  return { remote, lost };
}

test('resume link: results and errors come back from the other PC, with its name', async () => {
  const { remote } = linked({ call: async (step, args) => { if (step === 'bad') throw Object.assign(new Error('no'), { fatal: true }); return { step, args }; } });
  assert.deepStrictEqual(await remote.call('step', { count: 8 }), { step: 'step', args: { count: 8 } });
  await assert.rejects(remote.call('bad'), (e) => e.fatal && e.message === 'Bob: no');
});

test('resume link: silence, a lost PC and messages of another launch', async () => {
  const { remote, lost } = linked(null, { send: () => {} });
  await assert.rejects(remote.call('report'), /did not answer \(report\)/);
  const open = remote.call('waitStop');
  remote.handle({ type: 'resume_reply', launchId: 'old', id: 2, ok: true });
  remote.handle({ type: 'resume_lost', launchId: 'a', reason: 'StarCraft II was closed' });
  await assert.rejects(open, /Bob: StarCraft II was closed/);
  await assert.rejects(remote.call('step'), (e) => e.fatal);
  assert.deepStrictEqual(lost, ['Bob: StarCraft II was closed']);
});

// --- One PC ---------------------------------------------------------------------------------------

function fakePlayer({ hashOk = true, unlock = () => ({ ok: true, status: 'unlocked', exitCode: 0 }) } = {}) {
  const events = [];
  const runner = Object.assign(new EventEmitter(), {
    running: true,
    exePath: 'SC2_x64.exe',
    async startForResume() { return { pid: 42, baseBuild: 98745, client }; },
    async abortLaunch() { events.push('killed'); this.running = false; },
    async stop() { events.push('left'); },
    monitorResumed() { events.push('monitored'); },
  });
  const client = {
    takeOver: async () => ({ takeOver: {}, errors: [] }),
    step: async () => ({ step: {}, errors: [] }),
    warmstartGame: async () => ({ warmstartGame: { error: 1, errorDetails: 'bad file' }, errors: [] }),
  };
  let busy = 0;
  const alone = async (name) => {
    assert.strictEqual(++busy, 1, `${name} while another memory operation runs`);
    await new Promise((r) => { setTimeout(r, 2); });
    busy--;
    events.push(name);
  };
  const helper = { start: async () => events.push('checked'), ask: async (cmd) => { await alone(cmd); return { loop: 5, left: 0 }; }, close: () => events.push('helper closed') };
  const player = new ResumePlayer({
    createRunner: () => runner, createHelper: () => helper, verifyHash: () => ({ ok: hashOk }),
    unlockFn: async () => { await alone('unlock'); return unlock(); },
    tunnel: { barrier: new TurnBarrier(), resetBarrier() {} }, playerId: 2, targetLoop: 1000,
  });
  player._loadReplay = () => Buffer.alloc(1);
  player.mapPath = __filename;
  return { player, runner, events };
}

test('resume player: another SC2_x64.exe is refused before the memory helper starts', async () => {
  const { player, events } = fakePlayer({ hashOk: false });
  await assert.rejects(player.call('start'), (e) => e.fatal && /verified build/.test(e.message));
  assert.deepStrictEqual(events, []);
  await player.abortLaunch();
});

test('resume player: playback cannot speed up while nothing would stop it', async () => {
  const { player, events } = fakePlayer();
  await player.call('start');
  await assert.rejects(player.call('bulkOn', { loops: 128 }), /nothing would stop/);
  assert.ok(!events.includes('bulk-on'));
  await player.abortLaunch();
});

test('resume player: unlocks before going live, and never uses two helpers at once', async () => {
  const { player, events } = fakePlayer();
  await player.call('start');
  await Promise.all([player.call('unlock'), player.call('setLive', { turnMs: 91 }), player.call('report', { quietMs: 0 })]);
  assert.ok(player.watchdog);
  await player.call('go');
  assert.ok(events.indexOf('unlock') < events.indexOf('go'));
  assert.deepStrictEqual(events.slice(-3), ['go', 'helper closed', 'monitored']);
  await assert.rejects(player.call('reset'), /live already/);
  await player.stop();
  assert.strictEqual(events.at(-1), 'left'); // a live match is left properly
  assert.strictEqual(player.watchdog, null);
});

test('resume player: no input control, no live match', async () => {
  const { player } = fakePlayer({ unlock: () => ({ ok: false, status: 'failed', exitCode: 3, error: 'flags differ' }) });
  await player.call('start');
  await assert.rejects(player.call('unlock'), /could not be unlocked: flags differ/);
  await player.abortLaunch();
});

test('resume player: SC2 closed or stopped before the match is live', async () => {
  const a = fakePlayer();
  const lost = new Promise((r) => { a.player.once('lost', r); });
  a.player.on('ended', () => assert.fail('not a finished match'));
  await a.player.call('start');
  a.runner.emit('ended', { reason: 'process_exit' });
  assert.ok((await lost).fatal);
  assert.ok(a.events.includes('helper closed'));

  const b = fakePlayer();
  const cancelled = new Promise((r) => { b.player.once('cancelled', r); });
  await b.player.call('start');
  await b.player.stop();
  await cancelled;
  assert.ok(b.events.includes('killed'));
  await assert.rejects(b.player.call('go'), /cancelled/);
});

test('resume player: SC2 errors and unknown steps are reported', async () => {
  const { player } = fakePlayer();
  await player.call('start');
  await assert.rejects(player.call('load'), /could not load the replay: 1 bad file/);
  for (const name of ['constructor', 'stop', '__proto__']) await assert.rejects(player.call(name), (e) => e.fatal && /Unknown step/.test(e.message));
  await assert.rejects(player.call('step', { count: 1e9 }), /bad number/);
  await player.abortLaunch();
});
