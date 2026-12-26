'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { Status } = require('../src/proto/sc2proto');

/** A runner whose match has just ended with a win, on a fake SC2. */
function endedMatch() {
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
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('SC2 stays open on the result screen until the player leaves it', async () => {
  const { sc2, ended, messages } = endedMatch();
  await wait(5000);
  assert.equal(sc2.quits, 0);
  assert.equal(ended.length, 0);
  assert.match(messages.at(-1), /^Victory!/);
  sc2.onResultScreen = false; // SC2 still says `ended`
  await wait(4500);
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].results[0].resultName, 'Victory');
});

test('Stop on the result screen closes SC2 and still reports the result, once', async () => {
  const { runner, sc2, ended } = endedMatch();
  await wait(1000);
  await runner.stop();
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].results[0].resultName, 'Victory');
  assert.equal(runner.running, false);
});

test('closing SC2 on the result screen ends the match, once', async () => {
  const { runner, ended } = endedMatch();
  await wait(1000);
  runner._cleanup(false); // what the exit of the process does
  await wait(1200);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, 'match_completed');
});

test('without a game clock the result stays for a while, then SC2 closes', async (t) => {
  const { runner, sc2, ended } = endedMatch();
  runner._readGameClock = async () => null;
  await wait(5000);
  assert.equal(sc2.quits, 0);
  const { now } = Date;
  t.mock.method(Date, 'now', () => now() + 11000);
  await wait(1000);
  assert.equal(sc2.quits, 1);
  assert.equal(ended.length, 1);
});
