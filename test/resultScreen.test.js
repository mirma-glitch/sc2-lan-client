'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { GameClock } = require('../src/sc2/resultScreen');
const { Status } = require('../src/proto/sc2proto');

/** A runner whose match has just ended with a win, on a fake SC2 and with mocked time. */
function endedMatch(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  const sc2 = {
    status: Status.ended, quits: 0, closed: false,
    ping: async () => ({ status: sc2.status }),
    observation: async () => ({ observation: { playerResult: [{ playerId: 1, resultName: 'Victory' }] } }),
    quit: async () => { sc2.quits++; },
    leaveGame: async () => {},
    close: () => { sc2.closed = true; },
  };
  const ended = [];
  const messages = [];
  let clock = 60;
  sc2.onResultScreen = true;
  runner._readGameClock = async () => (sc2.onResultScreen ? clock++ : clock); // it stops when the player leaves
  runner.running = true;
  runner.client = sc2;
  runner.on('ended', (info) => ended.push(info));
  runner.on('status', (st) => messages.push(st.message));
  runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: false, myPlayerId: 1 });
  return { runner, sc2, ended, messages };
}
/** Lets mocked time pass in small steps, with promises in between. */
async function pass(t, ms) {
  for (let done = 0; done < ms; done += 50) {
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
  }
}

test('SC2 stays open on the result screen until the player leaves it', async (t) => {
  const { sc2, ended, messages } = endedMatch(t);
  await pass(t, 5000);
  assert.equal(sc2.quits, 0);
  assert.equal(ended.length, 0);
  assert.match(messages.at(-1), /^Victory!/);
  sc2.onResultScreen = false; // SC2 still says `ended`
  await pass(t, 6500);
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].results[0].resultName, 'Victory');
});

test('Stop on the result screen closes SC2 and still reports the result, once', async (t) => {
  const { runner, sc2, ended } = endedMatch(t);
  await pass(t, 1000);
  const stopped = runner.stop();
  await pass(t, 2000);
  await stopped;
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].results[0].resultName, 'Victory');
  assert.equal(runner.running, false);
});

test('closing SC2 on the result screen ends the match, once', async (t) => {
  const { runner, ended } = endedMatch(t);
  await pass(t, 1000);
  runner._cleanup(false); // what the exit of the process does
  await pass(t, 1200);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, 'match_completed');
});

test('without a game clock the result stays for a while, then SC2 closes', async (t) => {
  const { runner, sc2, ended } = endedMatch(t);
  runner._readGameClock = async () => null;
  await pass(t, 5000);
  assert.equal(sc2.quits, 0);
  await pass(t, 9000);
  assert.equal(sc2.quits, 0);
  await pass(t, 3000);
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
});

test('a failed reading of the game clock does not count as a stopped clock', async (t) => {
  const { runner, sc2, ended } = endedMatch(t);
  const read = runner._readGameClock;
  await pass(t, 2500);
  runner._readGameClock = async () => null;
  await pass(t, 4000);
  assert.equal(sc2.quits, 0);
  runner._readGameClock = read;
  await pass(t, 1000);
  sc2.onResultScreen = false;
  await pass(t, 6500);
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
});

test('a clock that never moves is not trusted: the result stays for longer', async (t) => {
  const { sc2 } = endedMatch(t);
  sc2.onResultScreen = false;
  await pass(t, 5000);
  assert.equal(sc2.quits, 0);
  sc2.status = Status.quit;
  await pass(t, 1000);
  assert.equal(sc2.quits, 1);
});

test('Stop also returns when reporting the result fails', async (t) => {
  const { runner, sc2 } = endedMatch(t);
  runner.on('ended', () => { throw new Error('history.json is read-only'); });
  await pass(t, 1000);
  const stopped = runner.stop();
  await pass(t, 2000);
  await stopped;
  assert.equal(sc2.quits, 1);
});

test('the game clock comes from the local SC2 page, or is null', async (t) => {
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  runner.proc = { pid: 4711 };
  runner._clock = new GameClock({ pid: 4711, alive: () => true, netstat: async () => '  TCP    127.0.0.1:6119    0.0.0.0:0    LISTENING    4711' });
  let answer = async () => new Response('{"displayTime":65.0}');
  const fetched = t.mock.method(globalThis, 'fetch', (url) => answer(url));
  assert.equal(await runner._readGameClock(), 65);
  assert.equal(fetched.mock.calls[0].arguments[0], 'http://127.0.0.1:6119/game/displayTime');
  answer = async () => new Response('not JSON');
  assert.equal(await runner._readGameClock(), null);
  answer = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await runner._readGameClock(), null);
});
