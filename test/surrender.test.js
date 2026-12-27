'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const wire = require('../src/net/sc2Wire');
const { ConnectionHealth } = require('../src/net/connectionHealth');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { Status } = require('../src/proto/sc2proto');
const { makeReplay } = require('./helper/replayFixture');

// SC2 as measured on 2026-12-27: the leave frame goes out with the surrender, the API says "ended"
// about 0.1 s later, and about 0.65 s after that SC2 has left the match, with result and replay.
const ENDED_AFTER = 100;
const GONE_AFTER = 750;
const FRAME = 8;
const REPLAY = makeReplay();
const leaveFrame = (who) => wire.buildLeave({ seq: 9, ack: 9, sender: 1, ...wire.LEAVE_CODES[who], lastTurn: 8 });

async function pass(t, ms) {
  for (let i = 0; i < ms; i += 2) {
    t.mock.timers.tick(2);
    for (let k = 0; k < 4; k++) await new Promise((resolve) => { setImmediate(resolve); });
  }
}

/** One player's PC. `link`: the match goes through a tunnel. `empty`: that many answers without a replay. */
function player(t, { link = true, id = 2, save = true, empty = 0, resumed = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-end-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: dir, config: {} });
  t.after(() => runner._cleanup());
  const proc = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, kill() { proc.exitCode = 1; } });
  const sc2 = { overAt: Infinity, goneAt: Infinity, open: 0, most: 0, pings: 0, asked: 0, at: [] };
  const answer = async (value) => {
    sc2.open += 1;
    sc2.most = Math.max(sc2.most, sc2.open);
    await new Promise((resolve) => { setTimeout(resolve, FRAME); });
    sc2.open -= 1;
    if (Date.now() >= sc2.goneAt) return { status: Status.in_game, errors: ['Game not initialized.'] };
    return value();
  };
  const status = () => (Date.now() >= sc2.overAt ? Status.ended : Status.in_game);
  const client = {
    closed: false,
    close() { client.closed = true; },
    drawText: async () => {},
    ping: () => { sc2.pings += 1; sc2.at.push(Date.now()); return answer(() => ({ status: status() })); },
    observation: () => answer(() => ({ observation: { playerResult: [1, 2].map((p) => ({ playerId: p, resultName: p === id ? 'Defeat' : 'Victory' })) } })),
    saveReplay: () => { sc2.asked += 1; return answer(() => ({ saveReplay: { data: sc2.asked <= empty ? Buffer.alloc(0) : REPLAY } })); },
    leaveGame: async () => { sc2.left = true; },
    quit: async () => { proc.exitCode = 0; },
  };
  const health = link ? new ConnectionHealth() : null;
  let seconds = 60;
  Object.assign(runner, { running: true, proc, client, link: link ? { health, directUdpReady: true } : null, _readGameClock: async () => (Date.now() < sc2.goneAt ? seconds++ : null) });
  const events = [];
  for (const name of ['decided', 'replay', 'ended']) runner.on(name, (info) => events.push([name, info]));
  if (resumed) runner.monitorResumed({ mapName: 'Map', myPlayerId: id });
  else runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: save, myPlayerId: id });
  return {
    runner, sc2, health, events,
    surrender(delay = 0) { // of this player; the leave frame may take its time on the way here
      const now = Date.now();
      sc2.overAt = now + ENDED_AFTER;
      sc2.goneAt = now + GONE_AFTER;
      if (health) setTimeout(() => health.bytes('a1', leaveFrame(id === 1 ? 'host' : 'guest'), false), delay);
    },
    names: () => events.map(([name]) => name),
    result: () => events.find(([name]) => name === 'decided')?.[1].results.find((r) => r.playerId === id)?.resultName,
    replay: () => { const file = events.find(([name]) => name === 'replay')?.[1].replayPath; return Boolean(file) && fs.readFileSync(file).equals(REPLAY); },
  };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
}

for (const [name, opts] of [['Host', { id: 1 }], ['Guest', { id: 2 }], ['two players on one PC', { link: false }]]) {
  test(`a surrender at any point of the polling cycle keeps result and replay: ${name}`, async (t) => {
    clock(t);
    for (let phase = 0; phase < 780; phase += 60) {
      const p = player(t, opts);
      await pass(t, 1600 + phase);
      p.surrender();
      await pass(t, 700);
      assert.deepEqual([p.result(), p.replay(), p.sc2.most, p.names()], ['Defeat', true, 1, ['decided', 'replay']], `phase ${phase}`);
      p.runner._cleanup();
    }
  });
}

test('an empty replay is asked for again in time, before SC2 has left', async (t) => {
  clock(t);
  for (const opts of [{ link: true }, { link: false }]) {
    for (const phase of [0, 200, 400, 600]) {
      const p = player(t, { ...opts, empty: 2 });
      await pass(t, 1600 + phase);
      p.surrender();
      await pass(t, 800);
      assert.deepEqual([p.result(), p.replay(), p.names()], ['Defeat', true, ['decided', 'replay']], JSON.stringify({ ...opts, phase }));
      p.runner._cleanup();
    }
  }
});

test('the winner is told by the other player\'s leave frame, however long their own SC2 still plays', async (t) => {
  clock(t);
  const p = player(t, { id: 1 });
  await pass(t, 1600);
  p.health.bytes('a1', leaveFrame('guest'), true);
  p.sc2.overAt = Date.now() + 620;
  await pass(t, 600);
  assert.deepEqual(p.names(), []);
  await pass(t, 120);
  assert.deepEqual(p.names(), ['decided', 'replay']);
});

test('a leave frame alone ends nothing; the hurry stops, and the pings are as few as before', async (t) => {
  clock(t);
  const p = player(t);
  await pass(t, 7600);
  const calm = p.sc2.pings;
  assert.ok(calm <= 10, `${calm} pings in 7.6 s`);
  p.health.bytes('a1', leaveFrame('guest'), true);
  await pass(t, 3200);
  const hurried = p.sc2.pings - calm;
  assert.ok(hurried > 30 && hurried < 65, `${hurried} pings`);
  await pass(t, 7600);
  assert.ok(p.sc2.pings - calm - hurried <= 11);
  assert.deepEqual([p.names(), p.sc2.most], [[], 1]);
});

test('without a tunnel, or if its stream cannot be read, SC2 is asked every 250 ms', async (t) => {
  clock(t);
  const alone = player(t, { link: false });
  const blind = player(t);
  blind.health.bytes('a1', Buffer.alloc(70000, 0xff), true);
  assert.equal(blind.health.readable, false);
  await pass(t, 5000);
  for (const p of [alone, blind]) assert.ok(p.sc2.pings >= 16 && p.sc2.pings <= 20, String(p.sc2.pings));
});

test('several leave frames and a busy SC2: one request at a time and one end', async (t) => {
  clock(t);
  const p = player(t);
  p.runner.timing = { watching: true, frameGap() {}, end() {} };
  await pass(t, 1502);
  p.surrender();
  for (let i = 0; i < 40; i++) {
    p.health.bytes('a1', leaveFrame('guest'), i % 2 === 0);
    await pass(t, 4);
  }
  await pass(t, 600);
  assert.deepEqual([p.names(), p.result(), p.replay()], [['decided', 'replay'], 'Defeat', true]);
  assert.equal(p.sc2.most, 1);
});

test('a resumed match ends the same way, without a replay', async (t) => {
  clock(t);
  const p = player(t, { resumed: true });
  await pass(t, 1900);
  p.surrender();
  await pass(t, 500);
  assert.deepEqual([p.names(), p.result()], [['decided'], 'Defeat']);
});

test('Stop: no more questions about the end, and none of it is reported twice', async (t) => {
  clock(t);
  const p = player(t);
  await pass(t, 1600);
  const stopped = p.runner.stop();
  p.health.bytes('a1', leaveFrame('guest'), false); // leaveGame sends one too
  p.sc2.overAt = Date.now();
  await pass(t, 1000);
  await stopped;
  assert.equal(p.health.onLeave, null);
  assert.equal(p.names().filter((n) => n === 'decided').length, 0);
});

test('Stop while an empty replay is asked for again: it is still saved, once', async (t) => {
  clock(t);
  const p = player(t, { empty: 3 });
  await pass(t, 1600);
  p.surrender();
  await pass(t, 200);
  assert.deepEqual(p.names(), ['decided']);
  let done = false;
  p.runner.stop().then(() => { done = true; });
  await pass(t, 3000);
  assert.deepEqual([done, p.replay(), p.names()], [true, true, ['decided', 'replay', 'ended']]);
});

test('a rematch on the same tunnel keeps its own watch when the last match closes late', async (t) => {
  clock(t);
  const first = player(t);
  const { health } = first;
  const second = player(t);
  second.runner._cleanup();
  const third = player(t);
  third.runner._endWatch.stop();
  third.runner.link = { health, directUdpReady: true };
  third.runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: true, myPlayerId: 2 });
  const own = health.onLeave;
  first.runner._cleanup();
  assert.equal(health.onLeave, own);
  assert.notEqual(own, null);
});
