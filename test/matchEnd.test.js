'use strict';

const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeReplay } = require('./helper/replayFixture');
const { readReplay } = require('../src/replay/replayFile');
const { promisify } = require('node:util');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { ResultScreen, GameClock, ownsPort, whereIs } = require('../src/sc2/resultScreen');
const { LobbyHost } = require('../src/net/lobbyHost');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { TurnCoordinator, DEFAULT_TURN_MS } = require('../src/sc2/turnInterval');
const { LocalAppDaemon } = require('../src/server');
const { ConfigStore } = require('../src/store/config');
const { Status } = require('../src/proto/sc2proto');

const tick = () => new Promise(setImmediate);
async function pass(t, ms, step = 50) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(step);
    await tick();
  }
}
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-end-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- When has the player left the result screen? -------------------------------------------------------

/** Seconds until SC2 closes, and why. `see(s)`: what there is to see after `s` seconds. */
function closesAfter(see, limit = 700) {
  const screen = new ResultScreen(0);
  for (let s = 0.5; s <= limit; s += 0.5) {
    const { sent, ...seen } = see(s);
    const why = screen.look({ now: s * 1000, status: Status.ended, sentAt: sent === undefined ? null : sent * 1000, ...seen });
    if (why) return [s, why];
  }
  return [null, null];
}

test('result screen: the clock stops when the player leaves; a pause with a live connection is not that', () => {
  const until20 = (s) => 60 + Math.min(s, 20);
  assert.deepEqual(closesAfter((s) => ({ clock: until20(s) })), [25, 'the player left'], 'no connection to look at');
  assert.deepEqual(closesAfter((s) => ({ clock: until20(s), sent: Math.min(s, 20) })), [23, 'the player left']);
  // Paused from 20 s to 70 s: SC2 still sends turns.
  const paused = (s) => 60 + (s < 20 ? s : Math.max(20, s - 50));
  assert.equal(closesAfter((s) => ({ clock: paused(s), sent: s }), 300)[0], null);
  // A pause without end, or a wrong guess about the connection: still not forever.
  assert.deepEqual(closesAfter((s) => ({ clock: until20(s), sent: s })), [80, 'the game clock stood still for too long']);
  // A short pause against the AI.
  assert.equal(closesAfter((s) => ({ clock: 60 + (s < 20 ? s : Math.max(20, s - 4)) }), 100)[0], null);
});

test('result screen: rewinding keeps it open, also paused, and leaving the replay closes it', () => {
  const back = (s) => (s < 20 ? 600 + s : Math.min(30 + s, 70)); // rewound at 20 s, paused at 40 s
  assert.deepEqual(closesAfter((s) => ({ clock: back(s) })), [100, 'the game clock stood still for too long']);
  const status = (s) => (s < 20 ? Status.ended : s < 50 ? Status.in_replay : Status.launched);
  assert.deepEqual(closesAfter((s) => ({ clock: s < 20 ? 60 + s : 5, status: status(s) })), [50, 'the player left']);
});

test('result screen: without a clock it stays 15 s, or as long as SC2 is in the match', () => {
  assert.deepEqual(closesAfter(() => ({ clock: null })), [15, 'the game clock could not be read']);
  assert.deepEqual(closesAfter(() => ({ clock: 42 })), [15.5, 'the game clock could not be read'], 'one that never moves');
  assert.equal(closesAfter((s) => ({ clock: null, sent: Math.min(s, 40) }))[0], 42);
});

test('result screen: a slow answer is not the end, a hanging SC2 is, and nothing stays forever', () => {
  assert.equal(closesAfter((s) => ({ clock: 60 + s, status: s >= 20 && s < 28 ? null : Status.ended }), 100)[0], null);
  assert.deepEqual(closesAfter((s) => ({ clock: 60 + s, status: s < 20 ? Status.ended : null })), [29.5, 'StarCraft II does not answer']);
  assert.deepEqual(closesAfter((s) => ({ clock: 60 + s, sent: s })), [600, 'it was open for too long']);
});

const NETSTAT = `
Aktive Verbindungen

  Proto  Lokale Adresse         Remoteadresse          Status           PID
  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN          1692
  TCP    127.0.0.1:6119         0.0.0.0:0              ABHÖREN          500\r
  TCP    127.0.0.1:6119         127.0.0.1:51000        HERGESTELLT      500
  TCP    127.0.0.1:51000        127.0.0.1:6119         HERGESTELLT      77
  TCP    127.0.0.1:6130         0.0.0.0:0              ABHÖREN          600
`;

test('game clock: only a page that this very SC2 serves is read', async (t) => {
  assert.deepEqual([ownsPort(NETSTAT, 6119, 500), ownsPort(NETSTAT, 6119, 600), ownsPort(NETSTAT, 6119, 77), ownsPort('', 6119, 500)], [true, false, false, false]);
  assert.equal(ownsPort(`${NETSTAT}  TCP    0.0.0.0:6119    0.0.0.0:0    LISTENING    501\n`, 6119, 500), false, 'two listeners: whose answer would it be?');

  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => { urls.push(url); return { json: async () => ({ displayTime: 7 }) }; });
  const clock = (pid, ports) => new GameClock({ pid, ports, netstat: async () => NETSTAT, alive: () => true });
  assert.equal(await clock(600, [6119]).read(), null, 'the Battle.net SC2 has the port');
  assert.equal(await clock(undefined, [6119]).read(), null);
  assert.deepEqual(urls, [], 'and it is not even asked');
  assert.equal(await clock(600, [6130, 6119]).read(), 7, 'a page of its own');
  assert.equal(await clock(500, [6131, 6119]).read(), 7, 'its own port was not taken over: the usual one');
  assert.deepEqual(urls, ['http://127.0.0.1:6130/game/displayTime', 'http://127.0.0.1:6119/game/displayTime']);

  let now = 0;
  let owner = 500;
  const later = new GameClock({ pid: 500, now: () => now, alive: () => true, netstat: async () => `  TCP    127.0.0.1:6119    0.0.0.0:0    LISTENING    ${owner}\n` });
  assert.equal(await later.read(), 7);
  owner = 501;
  now = 6000;
  assert.equal(await later.read(), null, 'checked again and again');
});

test('game clock: an SC2 that takes over the port within the 5 seconds is never read', async (t) => {
  const page = { owner: 500, clock: 40 };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => ({ displayTime: page.clock }) }));
  const make = (alive) => new GameClock({ pid: 500, now: () => 0, alive, netstat: async () => `  TCP    127.0.0.1:6119    0.0.0.0:0    LISTENING    ${page.owner}\n` });
  let alive = true;
  const [dies, stays] = [make(() => alive), make(() => true)];
  assert.deepEqual([await dies.read(), await stays.read()], [40, 40]);
  Object.assign(page, { owner: 501, clock: 0 });
  alive = false;
  assert.equal(await dies.read(), null);
  assert.equal(await stays.read(), null, 'the clock jumped, so the owner is checked at once');
  Object.assign(page, { owner: 500, clock: 41 });
  assert.equal(await make(() => true).read(), 41);
});

test('a status page of its own only if the usual port is taken', async (t) => {
  const { DEFAULT_PORT } = require('../src/sc2/resultScreen');
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  assert.ok(!runner._launchArgs(5000).includes('-clientapi'));
  await runner._chooseClockPort(async (port) => port);
  assert.deepEqual([runner._ownClockPort, runner._clockPorts], [undefined, [DEFAULT_PORT]]);
  await runner._chooseClockPort(async (port) => port + 1);
  assert.deepEqual(runner._clockPorts, [runner._ownClockPort, DEFAULT_PORT]);
  assert.deepEqual(runner._launchArgs(5000).slice(-2), ['-clientapi', `127.0.0.1:${runner._ownClockPort}`]);
  assert.ok(t);
});

// What SC2 (build 98745) answers to RequestSaveReplay after a match; measured 2026-12-27.
const MATCH = { saveReplay: { data: Buffer.from('replay') } };
const REPLAY = { errors: ['SaveReplay not supported for replays'] };
const GONE = { errors: ['Game not initialized.'] };

test('where SC2 is, from its answer about the replay', () => {
  assert.deepEqual([MATCH, REPLAY, GONE, { errors: ['something else'] }, {}].map(whereIs), ['match', 'replay', 'gone', 'other', 'other']);
  // A resumed match has no replay to give, but it answers without an error while it is open.
  assert.equal(whereIs({ saveReplay: { data: Buffer.alloc(0) }, errors: [] }), 'match');
});

/** Like closesAfter(), for an SC2 that also answers where it is. Counts the questions. */
function closesAsked(see, limit = 700) {
  const screen = new ResultScreen(0);
  let asked = 0;
  for (let s = 0.5; s <= limit; s += 0.5) {
    const now = s * 1000;
    const { clock = null, sent = null, where = null, took = 30 } = see(s);
    if (screen.wantsToAsk(now)) {
      asked += 1;
      screen.answered(where, now, took);
    }
    const why = screen.look({ now, status: Status.ended, clock, sentAt: sent === null ? null : sent * 1000 });
    if (why) return { s, why, asked };
  }
  return { s: null, asked };
}

test('a pause, the menu and a rewound match stay open; leaving closes within 3 s', () => {
  const until = (where, end) => (s) => ({ clock: Math.floor(Math.min(s, 20)), where: s < end ? where : 'gone' });
  for (const where of ['match', 'replay']) {
    const { s, why } = closesAsked(until(where, 200));
    assert.equal(why, 'the player left');
    assert.ok(s >= 200.5 && s <= 203, `${where}: ${s}`);
    assert.deepEqual([closesAsked(until(where, 1e9)).s, closesAsked(until(where, 1e9)).why], [600, 'it was open for too long']);
  }
  assert.ok(closesAsked((s) => ({ where: s < 100 ? 'match' : 'gone' })).s <= 103, 'without any clock too');
});

test('SC2 is only asked while its clock stands still, and less often if a replay takes long', () => {
  assert.equal(closesAsked((s) => ({ clock: Math.floor(s), where: 'match' }), 300).asked, 1);
  assert.ok(closesAsked(() => ({ where: 'match', took: 400 }), 300).asked <= 16);
});

test('"not initialized" while SC2 only loads something, or from the start, closes nothing by itself', () => {
  const loads = closesAsked((s) => ({ clock: s < 20 ? Math.floor(s) : s < 22 ? 19 : Math.floor(s) - 21, where: s >= 21.5 && s < 22 ? 'gone' : 'match' }), 300);
  assert.equal(loads.s, null);
  assert.equal(closesAsked((s) => ({ clock: Math.floor(s), where: 'gone' }), 300).s, null);
  assert.deepEqual(closesAsked((s) => ({ clock: Math.floor(Math.min(s, 20)), where: 'gone' })).s, 25, 'then the old rules hold');
  assert.deepEqual(closesAsked((s) => ({ clock: Math.floor(Math.min(s, 20)), where: 'other' })).s, 25, 'as for a resumed match');
});

// --- The runner ----------------------------------------------------------------------------------------

/** A match that has just been won, on a fake SC2 and with mocked time. */
function wonMatch(t, { save = false, quits = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  t.mock.method(console, 'log', () => {});
  const dir = tempDir(t);
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: dir, config: {} });
  const log = [];
  const proc = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, kill() { log.push('kill'); proc.exitCode = 1; proc.emit('exit', 1); } });
  let clock = 60;
  const sc2 = {
    closed: false,
    close() { sc2.closed = true; },
    ping: async () => ({ status: Status.ended }),
    observation: async () => ({ observation: { playerResult: [{ playerId: 1, resultName: 'Victory' }] } }),
    saveReplay: async () => ({ saveReplay: { data: makeReplay() } }),
    leaveGame: async () => { log.push('leave'); },
    quit: async () => { log.push('quit'); if (quits) proc.exitCode = 0; else throw new Error('Timed out'); },
  };
  Object.assign(runner, { running: true, proc, client: sc2, _readGameClock: async () => clock++ });
  const events = [];
  for (const name of ['decided', 'replay', 'ended']) runner.on(name, (info) => { log.push(name); events.push([name, info]); });
  runner._startMatchMonitor({ mapName: 'Map', autoSaveReplay: save, myPlayerId: 1 });
  const replays = () => (fs.existsSync(path.join(dir, 'replays')) ? fs.readdirSync(path.join(dir, 'replays')) : []);
  const stop = async () => { // resolves to how long Stop took
    const at = Date.now();
    let took = null;
    runner.stop().then(() => { took = Date.now() - at; });
    for (let i = 0; i < 400 && took === null; i++) await pass(t, 50);
    return took;
  };
  return { runner, sc2, proc, log, events, replays, stop, dir };
}

test('end of a match: decided at once, then the replay, and SC2 stays open', async (t) => {
  const { runner, sc2, log, events, replays } = wonMatch(t, { save: true });
  let deliver;
  sc2.saveReplay = () => new Promise((resolve) => { deliver = resolve; });
  await pass(t, 2000);
  assert.deepEqual(log, ['decided'], 'the result does not wait for the replay');
  assert.equal(events[0][1].results[0].resultName, 'Victory');
  deliver({ saveReplay: { data: makeReplay() } });
  await pass(t, 60000, 500);
  assert.deepEqual(log, ['decided', 'replay']);
  assert.equal(events[1][1].error, null);
  assert.deepEqual([replays().length, path.extname(replays()[0])], [1, '.SC2Replay']);
  assert.ok(runner.running && runner.matchOver);
});

test('Stop while the replay is being saved: it is saved, SC2 is not told to leave, and closes in time', async (t) => {
  const { sc2, log, events, replays, stop } = wonMatch(t, { save: true });
  sc2.saveReplay = () => new Promise((resolve) => { setTimeout(resolve, 3000, { saveReplay: { data: makeReplay() } }); });
  await pass(t, 1000);
  assert.deepEqual(log, ['decided']);
  assert.ok(await stop() < 5000);
  assert.deepEqual(log, ['decided', 'replay', 'quit', 'ended']);
  assert.equal(events.at(-1)[1].replayPath, events[1][1].replayPath);
  assert.equal(replays().length, 1);
});

test('Stop while SC2 hangs: the failed replay is reported, and SC2 is ended within 5 seconds', async (t) => {
  const { sc2, log, events, replays, stop } = wonMatch(t, { save: true, quits: false });
  sc2.saveReplay = () => new Promise(() => {});
  await pass(t, 1000);
  assert.ok(await stop() < 5000);
  assert.deepEqual(log, ['decided', 'replay', 'quit', 'kill', 'ended']);
  assert.deepEqual([events[1][1].replayPath, events[1][1].error], [null, 'StarCraft II did not answer in time']);
  assert.deepEqual(replays(), []);
});

test('Stop on the result screen does not wait for an SC2 that answers nothing', async (t) => {
  const { sc2, stop, log } = wonMatch(t, { quits: false });
  await pass(t, 3000);
  sc2.ping = () => new Promise(() => {});
  await pass(t, 1000);
  assert.ok(await stop() < 5000);
  assert.deepEqual(log, ['decided', 'quit', 'kill', 'ended']);
});

test('a replay that cannot be written is reported, leaves no partial file, and the result stays open', async (t) => {
  const { events, replays, runner } = wonMatch(t, { save: true });
  t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
  await pass(t, 5000);
  assert.deepEqual(events[1], ['replay', { replayPath: null, error: 'disk full' }]);
  assert.deepEqual(replays(), []);
  assert.ok(runner.running);
});

test('replays of one map saved in the same second all stay, also from two copies of the app', async (t) => {
  const dir = tempDir(t);
  const base = path.join(dir, '2026-12-27T12-00-00_Map');
  fs.writeFileSync(`${base}.SC2Replay`, 'an earlier match');
  fs.writeFileSync(`${base}_2.SC2Replay.part`, 'left by a crash');
  const code = `const { writeNewFile } = require(${JSON.stringify(require.resolve('../src/sc2/launcher'))});
    while (Date.now() < Number(process.argv[2]));
    for (let i = 0; i < 20; i++) writeNewFile(process.argv[1], '.SC2Replay', Buffer.alloc(200000, process.argv[3]));`;
  const at = String(Date.now() + 1500);
  await Promise.all(['a', 'b', 'c'].map((who) => promisify(execFile)(process.execPath, ['-e', code, base, at, who], { timeout: 30000 })));
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.SC2Replay')).map((name) => fs.readFileSync(path.join(dir, name), 'latin1'));
  assert.equal(fs.readFileSync(`${base}.SC2Replay`, 'latin1'), 'an earlier match');
  assert.deepEqual(['a', 'b', 'c'].map((who) => files.filter((text) => text === who.repeat(200000)).length), [20, 20, 20]);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.part')), ['2026-12-27T12-00-00_Map_2.SC2Replay.part']);
});

test('two SC2s that finish in the same second save two replays', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const dir = tempDir(t);
  const save = (data) => new SC2MatchRunner({ sc2Root: 'x', projectRoot: dir, config: {} })
    ._saveReplay({ saveReplay: async () => ({ saveReplay: { data: makeReplay({ loops: data }) } }) }, 'Map');
  const [a, b] = await Promise.all([save(1000), save(2000)]);
  assert.deepEqual([a, b].map((file) => readReplay(fs.readFileSync(file)).loops), [1000, 2000]);
});

test('the result closes when SC2 says that the match is gone, not in a pause', async (t) => {
  const { sc2, runner, events } = wonMatch(t);
  runner._readGameClock = async () => 60;
  await pass(t, 40000, 500);
  assert.ok(runner.running, 'paused');
  sc2.saveReplay = async () => GONE;
  await pass(t, 4500, 100);
  assert.equal(runner.running, false);
  assert.equal(events.at(-1)[0], 'ended');
});

test('one slow answer does not close the result', async (t) => {
  const { sc2, runner, log } = wonMatch(t);
  await pass(t, 3000);
  const { ping } = sc2;
  sc2.ping = async () => { throw new Error('SC2 API request timed out'); };
  await pass(t, 4000);
  sc2.ping = ping;
  await pass(t, 20000);
  assert.ok(runner.running);
  assert.deepEqual(log, ['decided']);
});

test('listeners that fail never keep SC2 open or Stop waiting', async (t) => {
  const { runner, stop, log } = wonMatch(t, { save: true });
  const errors = t.mock.method(console, 'error', () => {});
  for (const name of ['decided', 'replay', 'status', 'ended']) runner.prependListener(name, () => { throw new Error(`${name} failed`); });
  await pass(t, 3000);
  assert.ok(await stop() < 5000);
  assert.ok(log.includes('quit') && !runner.running);
  assert.equal(errors.mock.callCount(), 4);
});

test('Stop during the match while an answer is on its way does not count as a match that ended', async (t) => {
  const { runner, sc2, log } = wonMatch(t);
  let answer;
  sc2.ping = () => new Promise((resolve) => { answer = resolve; });
  await pass(t, 1000);
  const stopped = runner.stop();
  answer({ status: Status.ended });
  await pass(t, 500);
  await stopped;
  assert.deepEqual(log, ['leave', 'quit']);
  assert.equal(runner.matchOver, false);
});

// --- The lobby and the players' connection -------------------------------------------------------------

function playedLobby(t) {
  const host = new LobbyHost({ name: 'T', hostName: 'Host', hostIp: '127.0.0.1', lanOnly: true, hostHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true } });
  t.after(() => host.close());
  const start = (launchId) => {
    host.stopTunnels();
    const tunnel = { stopped: 0, stop() { this.stopped++; } };
    host.tunnels.set('p1', tunnel);
    Object.assign(host, { launchId, status: 'in_game', turn: null, _sc2Open: new Set(['host', 'p1']) });
    return tunnel;
  };
  return { host, start };
}

test('lobby: open as soon as the match is decided; the connection stays until both SC2s are closed', (t) => {
  const { host, start } = playedLobby(t);
  for (const [first, second] of [['host', 'p1'], ['p1', 'host']]) {
    const tunnel = start('m1');
    host.endMatch('m1', 'Match finished');
    host.endMatch('m1', 'Match finished');
    assert.deepEqual([host.status, tunnel.stopped], ['waiting', 0]);
    assert.equal(host.chat.filter((c) => c.text === 'Match finished').length, 1);
    host.chat.length = 0;
    host.sc2Closed(first, 'm1');
    assert.equal(tunnel.stopped, 0, 'the other player still looks at the result');
    host.sc2Closed(second, 'm1');
    assert.deepEqual([tunnel.stopped, host._lingering], [1, null]);
  }
});

test('lobby: the connection also stays when the turn length was agreed to be the default one', async (t) => {
  const { host, start } = playedLobby(t);
  const agreed = async (launchId) => {
    const turn = new TurnCoordinator({ launchId, peerId: 'p1', negotiable: true });
    turn.handlePeer({ type: 'turn_rtt', launchId, rtt: { medianMs: 5, p90Ms: 6 } });
    assert.equal(await turn.negotiate({ measureLocal: () => ({ medianMs: 5, p90Ms: 6 }), localCheck: () => ({ ok: true }) }), DEFAULT_TURN_MS);
    assert.equal(turn.phase, 'default');
    return turn;
  };
  const tunnel = start('m1');
  host.turn = await agreed('m1');
  host.endMatch('m1', 'Match finished');
  assert.equal(tunnel.stopped, 0, 'the other SC2 still needs it on the result screen');
  host.sc2Closed('host', 'm1');
  host.sc2Closed('p1', 'm1');
  assert.equal(tunnel.stopped, 1);

  // A launch that did not get as far as a match is still cleaned up at once.
  const next = start('m2');
  Object.assign(host, { status: 'launching', turn: await agreed('m2') });
  host.resetToWaiting('Launch stopped');
  assert.deepEqual([next.stopped, host._lingering], [1, null]);
});

test('lobby: shows who still has the last match open, and never waits for them', (t) => {
  const { host, start } = playedLobby(t);
  const sent = [];
  host.on('state', (state) => sent.push(state));
  host.map = { name: 'M', fileName: 'M.SC2Map' };
  host.peers.set('p1', { ws: { send() {} }, name: 'Guest', files: {}, tellsClosed: true });
  host.peers.set('s1', { ws: { send() {} }, name: 'Spec', files: {} });
  Object.assign(host.slots[1], { type: 'human', peerId: 'p1', name: 'Guest', ready: true });
  host.slots[0].ready = true;
  host.spectators.push({ peerId: 's1', name: 'Spec', role: 'observer' });
  const shown = () => { const s = host.getState(); return [...s.slots, ...s.spectators].map((x) => x.stillOpen); };
  start('m1');
  host._watching.set('s1', 7);
  assert.deepEqual(shown(), [null, null, null], 'not during a match');
  host.endMatch('m1', 'Match finished');
  assert.deepEqual(shown(), ['result', 'result', 'watching']);
  assert.equal(host.getLaunchReadiness().blocker?.includes('watching') ?? false, false);
  host._viewClosed('s1', 6);
  assert.equal(shown()[2], 'watching', 'news about an older view');
  host._viewClosed('s1', 7);
  host.sc2Closed('p1', 'm1');
  assert.deepEqual(shown(), ['result', null, null]);
  assert.equal(sent.at(-1).slots[1].stillOpen, null, 'everybody hears it');

  // An older app never says that it is done, and a launch that failed has no result.
  host.peers.get('p1').tellsClosed = false;
  start('m2');
  host.endMatch('m2', 'Match finished');
  assert.deepEqual(shown(), ['result', null, null]);
  start('m3');
  host.status = 'launching';
  host.resetToWaiting('Launch stopped');
  assert.deepEqual(shown(), [null, null, null]);
});

test('lobby: a played match between two people clears Ready, nothing else does', (t) => {
  const { host, start } = playedLobby(t);
  const ready = () => host.slots.map((s) => s.ready);
  const two = () => {
    Object.assign(host.slots[0], { ready: true });
    Object.assign(host.slots[1], { type: 'human', peerId: 'p1', name: 'Guest', ready: true, mapSynced: true });
  };
  host.map = { name: 'M', fileName: 'M.SC2Map', sha256: 'x' };
  host.peers.set('p1', { ws: { send() {} }, name: 'Guest', files: {} });
  two();
  start('m1');
  host.endMatch('m1', 'Match finished');
  assert.deepEqual(ready(), [false, false]);
  assert.match(host.getLaunchReadiness().blocker, /to click Ready/);

  // Late news of the last match does not undo the Ready for the next one.
  two();
  host.endMatch('m1', 'Match finished');
  host.sc2Closed('p1', 'm1');
  assert.deepEqual(ready(), [true, true]);

  // Not played: both still want this match.
  start('m2');
  host.status = 'launching';
  host.resetToWaiting('Launch stopped');
  assert.deepEqual(ready(), [true, true]);

  // Stopped by the host in the middle of the match.
  start('m3');
  host.resetToWaiting('Match ended by host.', { played: true });
  assert.deepEqual(ready(), [false, false]);

  // Against the AI the host just launches again.
  Object.assign(host.slots[0], { ready: true });
  Object.assign(host.slots[1], { type: 'ai', peerId: null, name: 'AI', ready: true });
  start('m4');
  host.endMatch('m4', 'Match finished');
  assert.deepEqual(ready(), [true, true]);
  assert.equal(host.getLaunchReadiness().canLaunch, true);
});

test('lobby: late news and timers of an older match do not touch the next one', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, start } = playedLobby(t);
  const old = start('m1');
  host.endMatch('m1', 'Match finished');
  const next = start('m2');
  assert.equal(old.stopped, 1);
  host.endMatch('m1', 'Match finished');
  host.sc2Closed('host', 'm1');
  host.sc2Closed('p1', 'm1');
  t.mock.timers.tick(20 * 60 * 1000);
  assert.deepEqual([host.status, next.stopped, host._sc2Open.size], ['in_game', 0, 2]);
  // One timer for the match that is over, and it is the last resort.
  host.endMatch('m2', 'Match finished');
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(next.stopped, 0);
  t.mock.timers.tick(60 * 1000);
  assert.equal(next.stopped, 1);
});

test('tunnel: closing waits for what the other PC has not confirmed yet, but not long', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const drain = async (fake, ms) => {
    let done = false;
    SC2Tunnel.prototype.drain.call(fake, 1000).then(() => { done = true; });
    await pass(t, ms, 25);
    return done;
  };
  const busy = { closed: false, rudpUnacked: new Map([[1, 'leave']]) };
  assert.equal(await drain(busy, 500), false);
  busy.rudpUnacked.clear();
  assert.equal(await drain(busy, 50), true);
  busy.rudpUnacked.set(2, 'x');
  assert.equal(await drain(busy, 1100), true);
});

// --- The app -------------------------------------------------------------------------------------------

function makeApp(t) {
  t.mock.method(console, 'log', () => {});
  const app = new LocalAppDaemon();
  app.configStore = new ConfigStore(tempDir(t));
  app._getFullSnapshot = () => ({ type: 'snapshot' });
  app.ui = [];
  app._broadcastUi = (m) => app.ui.push(m);
  return app;
}
/** A runner that only says what a real one says. */
function fakeRunner(app, launch = {}) {
  const runner = Object.assign(new EventEmitter(), { running: true, matchOver: false, log: [], ...launch });
  runner.stop ??= async () => {
    runner.log.push('stop');
    runner.running = false;
    if (runner.matchOver) { runner.matchOver = false; runner.emit('ended', runner.info); }
  };
  runner.abortLaunch ??= async () => { runner.log.push('abort'); };
  runner.info = { reason: 'match_completed', results: [{ playerId: 1, resultName: 'Victory' }], myPlayerId: 1 };
  runner.decide = () => { runner.matchOver = true; runner.emit('decided', runner.info); };
  app._followMatch(runner, { map: { name: 'M' }, slots: [{ type: 'human', name: 'A', race: 'Zerg' }] });
  app.matchRunner = runner;
  return runner;
}
const historyFile = (app) => JSON.parse(fs.readFileSync(app.configStore.historyPath, 'utf8'));

test('history: written when the match is decided, completed by the replay, once', (t) => {
  const app = makeApp(t);
  const runner = fakeRunner(app);
  const before = app.configStore.getHistory().length;
  runner.decide();
  assert.equal(historyFile(app).length, before + 1);
  assert.deepEqual([historyFile(app)[0].outcome, historyFile(app)[0].replayPath], ['Victory', null]);
  runner.emit('replay', { replayPath: 'C:\\r.SC2Replay', error: null });
  assert.equal(historyFile(app)[0].replayPath, 'C:\\r.SC2Replay');
  assert.equal(app.matchRunner, runner, 'the result is still open');
  runner.emit('ended', runner.info);
  assert.deepEqual([historyFile(app).length, app.matchRunner, app.matchStatus.message], [before + 1, null, 'Match ended (Victory)']);
});

test('history and replay failures are shown, and the match still ends', (t) => {
  const app = makeApp(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const runner = fakeRunner(app);
  app.configStore._saveHistory = () => { throw new Error('read-only'); };
  runner.decide();
  runner.emit('replay', { replayPath: null, error: 'disk full' });
  runner.emit('ended', runner.info);
  const toasts = app.ui.filter((m) => m.type === 'toast').map((m) => m.message);
  assert.deepEqual(toasts, ['The match history could not be saved: read-only', 'The replay could not be saved: disk full']);
  assert.equal(app.matchRunner, null);
});

test('SC2 closed during the match: one record, as before', (t) => {
  const app = makeApp(t);
  const runner = fakeRunner(app);
  runner.emit('ended', { reason: 'process_exit', results: [] });
  assert.deepEqual([historyFile(app).length, historyFile(app)[0].outcome], [1, 'Closed']);
});

test('host: everybody is back in the lobby while the host still looks at the result', async (t) => {
  const app = makeApp(t);
  const { host, start } = playedLobby(t);
  const tunnel = start('m1');
  Object.assign(app, { role: 'host', lobbyHost: host });
  const runner = fakeRunner(app);
  app._followForLobby(runner, host, { launchId: 'm1' });
  runner.decide();
  assert.deepEqual([host.status, runner.running, tunnel.stopped], ['waiting', true, 0]);
  host.sc2Closed('p1', 'm1');
  await app._stopMatch();
  assert.deepEqual([runner.log, tunnel.stopped, app.matchRunner, app.matchStatus.message], [['stop'], 1, null, 'Match ended (Victory)']);
  assert.equal(host.chat.filter((c) => /Match (finished|ended)/.test(c.text)).length, 1, 'the lobby is reset once');
});

test('guest: the end of a replaced match closes neither the new tunnel nor the new match', async (t) => {
  const app = makeApp(t);
  const sent = [];
  Object.assign(app, { role: 'guest', guestWs: { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close() {} } });
  const tunnel = () => ({ closed: false, drain: async () => {}, stop() { this.closed = true; } });
  const oldTunnel = app.guestTunnel = tunnel();
  const old = fakeRunner(app);
  app._followForGuest(old, { launchId: 'm1' });
  old.decide();
  app._closeOldSc2();
  app._stopGuestTunnels();
  const newTunnel = app.guestTunnel = tunnel();
  const next = fakeRunner(app);
  await app._closingOld;
  await tick();
  assert.deepEqual([oldTunnel.closed, newTunnel.closed, app.guestTunnel, app.matchRunner], [true, false, newTunnel, next]);
  assert.deepEqual(sent, [{ type: 'sc2_won', launchId: 'm1' }, { type: 'sc2_closed', launchId: 'm1' }]);
  old.emit('status', { phase: 'error', message: 'late' });
  assert.notEqual(app.matchStatus.message, 'late');

  // And without a newer match, the tunnel does close.
  app._followForGuest(next, { launchId: 'm2' });
  next.emit('ended', next.info);
  await tick();
  assert.deepEqual([newTunnel.closed, app.guestTunnel], [true, null]);
});

test('Stop never ends a match that has started in the meantime', async (t) => {
  const app = makeApp(t);
  const old = fakeRunner(app);
  let gone;
  old.stop = () => new Promise((resolve) => { gone = resolve; });
  app._guestTurn = { launchId: 'm1' };
  const stopped = app._stopMatch();
  app._guestTurn = { launchId: 'm2' };
  const next = fakeRunner(app);
  gone();
  await stopped;
  assert.deepEqual([app.matchRunner, app._guestTurn.launchId, next.log], [next, 'm2', []]);
});

test('an SC2 that does not go is ended by force, and a launch that was cancelled meanwhile does not start one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = makeApp(t);
  const old = fakeRunner(app, { stop: () => new Promise(() => {}) });
  old.decide();
  app._guestTurn = { launchId: 'm2' };
  let result = null;
  app._makeRoomForSc2().then(() => { result = 'free'; }, (err) => { result = err; });
  await pass(t, 3000);
  assert.equal(result, null);
  app._guestTurn = null; // left the lobby
  await pass(t, 4000);
  assert.deepEqual([old.log, result.message, result.outdated], [['abort'], 'Launch was cancelled', true]);
});

test('a player who became a spectator can watch while the last result is open', async (t) => {
  const app = makeApp(t);
  const order = [];
  let gone;
  const old = fakeRunner(app, { stop: () => new Promise((resolve) => { gone = () => { order.push('old SC2 gone'); resolve(); }; }) });
  old.decide();
  const sent = [];
  app.guestWs = { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close() {} };
  app._guestMapPath = async () => 'map';
  t.mock.method(SC2MatchRunner.prototype, 'launchMatch', async () => { order.push('viewer SC2'); });
  app._watchLive({ stream: 5, turnMs: 62, map: { name: 'M' }, slots: [] });
  assert.ok(app.liveViewer.active);
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual([order, sent], [[], []], 'waits for the old one');
  gone();
  for (let i = 0; i < 100 && order.length < 2; i++) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.deepEqual(order, ['old SC2 gone', 'viewer SC2']);
  assert.deepEqual(sent.map((m) => m.type), ['observer_ready']);
  app.liveViewer.close();

  const busy = fakeRunner(app); // in a match: as before
  app._watchLive({ stream: 6, turnMs: 62, map: { name: 'M' }, slots: [] });
  assert.deepEqual([app.matchRunner, sent.at(-1).type, sent.at(-1).failed], [busy, 'observer_left', true]);
});

test('Ctrl+C on the result screen saves and closes first; during a match the process ends at once', async (t) => {
  for (const over of [true, false]) {
    const app = makeApp(t);
    const log = [];
    let finish;
    const runner = fakeRunner(app, { stop: () => { log.push('stop'); return new Promise((resolve) => { finish = resolve; }); } });
    if (over) runner.decide();
    app.stop = () => log.push('server');
    const exited = new Promise((resolve) => { app._exitProcess = resolve; });
    app.exitOnSignal('SIGINT');
    await tick();
    assert.deepEqual(log, over ? ['stop'] : ['server']);
    finish?.();
    await exited;
    assert.equal(log.at(-1), 'server');
  }
});

test('quitting the app or Ctrl+C also waits for an SC2 that a new launch is closing', async (t) => {
  for (const quit of ['shutdown', 'exitOnSignal']) {
    const app = makeApp(t);
    app.appWindow = { close: async () => {} };
    app._exitProcess = () => {};
    app.stop = () => {};
    let gone;
    const old = fakeRunner(app, { stop: () => new Promise((resolve) => { gone = resolve; }) });
    old.decide();
    app._closeOldSc2();
    let done = false;
    app[quit]('SIGINT').then(() => { done = true; });
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(done, false, quit);
    gone();
    await app._shutdownPromise;
    assert.equal(app._closingOld, null);
  }
});
