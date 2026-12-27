'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { RESUME_PROTOCOL } = require('../src/sc2/resumeCoordinator');
const { LobbyHost } = require('../src/net/lobbyHost');
const { LocalAppDaemon } = require('../src/server');
const { SC2MatchRunner } = require('../src/sc2/launcher');
const { ResumePlayer } = require('../src/sc2/resumePlayer');
const { Status } = require('../src/proto/sc2proto');
const { hashFileSha256 } = require('../src/sc2/detector');
const { makeReplay } = require('./helper/replayFixture');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check, what, ms = 8000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => { setTimeout(r, 10); });
  }
}

function makeHost(t, opts = {}) {
  const dir = tempDir(t);
  const file = (fileName, data) => { const fullPath = path.join(dir, fileName); fs.writeFileSync(fullPath, data); return { name: fileName, fileName, fullPath }; };
  const host = new LobbyHost({
    name: 'T', hostName: 'Host', hostIp: '127.0.0.1', lanOnly: true, map: file('UnitTestMap.SC2Map', 'the map'),
    hostHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true }, ...opts,
  });
  t.after(() => host.close());
  return { host, file };
}

function join(host, name, { preferRole, helperState = 'ok', resume = RESUME_PROTOCOL, resumeViewer = 1 } = {}) {
  const ws = Object.assign(new EventEmitter(), { remoteAddress: '10.0.0.2', sent: [], send(m) { this.sent.push(m); }, close() {} });
  host._handleWsConnection(ws);
  const say = (msg) => ws.emit('message', JSON.stringify(msg));
  say({ type: 'hello', name, preferRole, hasMap: true, turnScaling: 1, nativeObserver: 2, viewerStream: 1, leadObserver: 1, resume, resumeViewer, guestHelperStatus: { helperState } });
  return { ws, say, peerId: ws.sent.find((m) => m.type === 'welcome').peerId };
}

const allReady = (host, ...players) => { players.forEach((p) => p.say({ type: 'set_ready', ready: true })); host.updateHostSlot({ ready: true }); };
const blocker = (host) => host.getLaunchReadiness().blocker;

test('lobby: a replay is checked when it is chosen', (t) => {
  const { host, file } = makeHost(t);
  const set = (opts, loop = 6000) => host.setResume({ ...file('a.SC2Replay', makeReplay(opts)), loop, countdownSeconds: 3 });
  assert.throws(() => set({ build: 1 }), /another StarCraft II build/);
  assert.throws(() => set({}, 10), /earliest/);
  assert.throws(() => set({}, 22390), /end of the replay/);
  assert.throws(() => host.setResume({ ...file('b.SC2Replay', 'x'), loop: 6000 }), /cannot be read/);
  assert.equal(host.getState().resume, null);
  host.updateHostSlot({ ready: true });
  set();
  assert.equal(host.slots[0].ready, false, 'everyone has to agree again');
  const { resume } = host.getState();
  assert.deepEqual([resume.loop, resume.mapFileName, resume.countdownSeconds, resume.players[1].name], [6000, 'UnitTestMap.SC2Map', 3, 'Ben']);
  assert.ok(!JSON.stringify(host.getState()).includes('fullPath'));
  host.setResume({ ...file('a.SC2Replay', makeReplay()), loop: 6000, countdownSeconds: 99 });
  assert.equal(host.resume.countdownSeconds, 3, 'only on or off: an older setting of 5 or 10 means on');
  host.status = 'in_game';
  assert.throws(() => host.setResume(null), /running/);
  host.status = 'waiting';
  host.setResume(null);
  assert.equal(host.getState().resume, null);
});

test('lobby: what a resumed match needs, each with its reason', (t) => {
  const { host, file } = makeHost(t);
  host.setResume({ ...file('a.SC2Replay', makeReplay()), loop: 6000 });
  const { sha256 } = host.resume;
  const alex = join(host, 'Alex');
  allReady(host, alex);
  assert.equal(blocker(host), 'Waiting for Alex to sync replay');
  alex.say({ type: 'files_checked', replay: 'missing', replaySha256: sha256 });
  assert.equal(blocker(host), 'Alex is missing a.SC2Replay');
  alex.say({ type: 'files_checked', replay: 'ok', replaySha256: 'of another replay' });
  assert.equal(blocker(host), 'Alex is missing a.SC2Replay');
  alex.say({ type: 'files_checked', replay: 'ok', replaySha256: sha256 });
  assert.equal(blocker(host), null);

  host.peers.get(alex.peerId).resume = 1; // before SC2's own countdown
  assert.match(blocker(host), /Alex uses an app version that cannot resume/);
  host.peers.get(alex.peerId).resume = RESUME_PROTOCOL;
  host.slots[1].helperState = 'blocked_sac';
  assert.match(blocker(host), /memory helper on Alex's PC/);
  host.slots[1].helperState = 'ok';

  host.setMap(file('Other.SC2Map', 'other'));
  alex.say({ type: 'files_checked', map: 'ok', mapSha256: host.map.sha256 });
  allReady(host, alex);
  assert.equal(blocker(host), "Choose the replay's map: UnitTestMap.SC2Map");
  assert.throws(() => host.prepareLaunch(), /Choose the replay's map/);
});

test('lobby: a resumed match has a barrier in its tunnel, no turn negotiation and no third member', (t) => {
  const { host, file } = makeHost(t, { baseGamePort: PORT + 100 });
  host.setResume({ ...file('a.SC2Replay', makeReplay()), loop: 6000, countdownSeconds: 0 });
  const alex = join(host, 'Alex');
  const sam = join(host, 'Sam', { preferRole: 'observer' });
  const old = join(host, 'Old', { preferRole: 'observer', resumeViewer: null });
  for (const p of [alex, sam, old]) p.say({ type: 'files_checked', replay: 'ok', replaySha256: host.resume.sha256 });
  allReady(host, alex);
  const views = () => host.getState().spectators.map((x) => x.view);
  assert.equal(views()[0].mode, 'live');
  assert.match(views()[1].reason, /app version cannot show resumed matches/);
  const payload = host.prepareLaunch();
  t.after(() => host.stopTunnels());
  assert.equal(host.turn, null);
  assert.ok(host.tunnels.get(alex.peerId).barrier);
  const prepare = alex.ws.sent.find((m) => m.type === 'launch_prepare');
  assert.deepEqual([prepare.resume.loop, prepare.useTunnel, prepare.negotiateTurn, prepare.sc2Role], [6000, true, false, 'guest']);
  assert.ok(!JSON.stringify(alex.ws.sent).includes('fullPath'));
  assert.deepEqual(payload.myPortConfig, payload.portConfig);

  // The spectator is a viewer beside the match: nobody but the lobby knows of it.
  assert.equal(host.virtual, null);
  const launches = (p) => p.ws.sent.filter((m) => m.type === 'observer_launch');
  const marks = (p) => p.ws.sent.filter((m) => m.type === 'resume_mark');
  const [first] = launches(sam);
  assert.deepEqual([first.resume.loop, first.marks, first.lead, launches(old).length, launches(alex).length], [6000, [], false, 0, 0]);
  const mark = { kind: 'takeover', turn: 50, loop: 6000 };
  host.addResumeMark(mark);
  assert.deepEqual(marks(sam).map((m) => [m.stream, m.mark]), [[first.stream, mark]]);
  assert.equal(marks(alex).length, 0);

  host.restartResumeView();
  const again = launches(sam).at(-1);
  assert.notEqual(again.stream, first.stream);
  assert.deepEqual(again.marks, [], 'the marks of the old try are void');
  host.stopTunnels();
  assert.doesNotThrow(() => host.addResumeMark(mark));
  assert.equal(marks(sam).length, 1);
});

test('lobby: a spectator needs the replay too, and says what is missing', (t) => {
  const { host, file } = makeHost(t);
  host.setResume({ ...file('a.SC2Replay', makeReplay()), loop: 6000 });
  const { sha256 } = host.resume;
  const alex = join(host, 'Alex');
  const sam = join(host, 'Sam', { preferRole: 'observer' });
  alex.say({ type: 'files_checked', replay: 'ok', replaySha256: sha256 });
  allReady(host, alex);
  assert.match(blocker(host), /Sam/);
  sam.say({ type: 'files_checked', replay: 'missing', replaySha256: sha256 });
  assert.match(blocker(host), /Sam is missing a.SC2Replay/);
  sam.say({ type: 'files_checked', replay: 'ok', replaySha256: sha256 });
  assert.equal(blocker(host), null);
});

test('/replay: LAN lobbies only', async (t) => {
  for (const [lanOnly, lobbyPort] of [[true, PORT], [false, PORT + 1]]) {
    const { host, file } = makeHost(t, { lanOnly, lobbyPort });
    host.relayHost.start = () => {}; // no network
    const port = await host.start();
    const get = () => fetch(`http://127.0.0.1:${port}/replay`);
    assert.equal((await get()).status, lanOnly ? 404 : 403);
    const data = makeReplay();
    host.setResume({ ...file('a.SC2Replay', data), loop: 6000 });
    const resp = await get();
    assert.equal(resp.status, lanOnly ? 200 : 403);
    assert.equal(Buffer.from(await resp.arrayBuffer()).equals(data), lanOnly);
  }
});

// --- Two apps in one lobby, with players that need no SC2 --------------------------------------------

/** The app without network, saved settings or SC2. Its ResumePlayer is a fake that records the steps. */
function makeApp(t, name, extra = {}) {
  const app = new LocalAppDaemon();
  const sc2Root = tempDir(t);
  fs.mkdirSync(path.join(sc2Root, 'Maps'));
  fs.writeFileSync(path.join(sc2Root, 'Maps', 'UnitTestMap.SC2Map'), 'the map');
  const config = {
    sc2Root, sc2Version: 'Base98745', playerName: name, preferredIp: '127.0.0.1', hostMode: 'lan', lobbyPort: PORT + 200, baseGamePort: PORT + 220, resumeCountdownSeconds: 0,
  };
  app.configStore = { get: () => config, update: (patch) => Object.assign(config, patch), addMatchRecord() {}, getHistory: () => [] };
  app.guestHelperStatus = { canRunHelper: true, helperState: 'ok', checked: true };
  app._ensureGuestHelperProbed = async () => {};
  app._checkTurnCapability = () => ({ ok: true });
  app.discovery.advertise = () => {};
  app.statuses = [];
  const setStatus = app._setMatchStatus.bind(app);
  app._setMatchStatus = (phase, message, more) => { app.statuses.push(`${phase}: ${message}`); setStatus(phase, message, more); };
  app._broadcastUi = () => {};
  app.steps = [];
  app.created = [];
  app._createResumePlayer = (opts) => {
    app.created.push(opts);
    const player = new EventEmitter();
    const s = { loop: 0, sent: 2, held: null, bulk: 1 };
    Object.assign(player, {
      live: false,
      running: true,
      askToClose: () => false,
      async abortLaunch() { app.steps.push('abort'); player.running = false; },
      async stop() { app.steps.push('stop'); player.running = false; if (!player.live) player.emit('cancelled', new Error('Stopped by a player')); },
      async call(step, args) {
        app.steps.push(step);
        const answer = await extra.step?.(step, args);
        if (answer) return answer;
        if (step === 'step') { s.loop += args.count; s.sent += args.count; }
        if (step === 'hold') s.held = args.stopTurn;
        if (step === 'bulkOn') s.bulk = args.loops;
        if (step === 'waitStop') { s.loop = args.loop; s.sent = s.held + 1; }
        if (step === 'go') player.live = true;
        return { loop: s.loop, left: 0, sent: s.sent, received: s.sent, recent: Array.from({ length: Math.min(20, s.sent) }, (_, i) => [s.sent - i, 1, 1]) };
      },
    });
    player.on('ended', (info) => { if (app.matchRunner === player) app._onMatchEnded('x', [], info); });
    app.matchRunner = player;
    return player;
  };
  t.after(() => app._leaveLobby());
  return app;
}

async function twoApps(t, guestExtra) {
  t.mock.method(console, 'log', () => {});
  const dir = tempDir(t);
  const data = makeReplay();
  const fullPath = path.join(dir, 'a.SC2Replay');
  fs.writeFileSync(fullPath, data);
  const map = path.join(dir, 'UnitTestMap.SC2Map');
  fs.writeFileSync(map, 'the map');
  const [alice, bob] = [makeApp(t, 'Alice'), makeApp(t, 'Bob', guestExtra)];
  // Bob gets the replay from Alice, but not into this project's own replays folder.
  const write = fs.writeFileSync;
  const saved = [];
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (/[\\/]replays[\\/]resume-/.test(String(file))) { saved.push(rest[0]); return undefined; }
    return write(file, ...rest);
  });
  await alice._hostLobby({ name: 'T', hostMode: 'lan' });
  const { lobbyHost: lobby } = alice;
  lobby.setMap({ name: 'UnitTestMap', fileName: 'UnitTestMap.SC2Map', fullPath: map });
  lobby.setResume({ fileName: 'a.SC2Replay', fullPath, loop: 6000, countdownSeconds: 0 });
  await bob._joinLobby({ hostIp: '127.0.0.1', lobbyPort: lobby.port });
  await until(() => lobby.slots[1].mapSynced && [...lobby.peers.values()][0]?.files.replay === 'ok', 'files');
  assert.ok(saved[0].equals(data));
  const ready = async () => {
    await bob._handleLobbyAction({ action: 'set_ready', ready: true });
    await alice._handleLobbyAction({ action: 'set_ready', ready: true });
    await until(() => lobby.getLaunchReadiness().canLaunch, `readiness: ${lobby.getLaunchReadiness().blocker}`);
  };
  await ready();
  return { alice, bob, lobby, ready };
}

test('two apps: the host leads both players to a live match, and its end returns the lobby', async (t) => {
  const { alice, bob, lobby } = await twoApps(t);
  await alice._hostLaunchMatch();
  await until(() => lobby.status === 'in_game', 'live');
  assert.deepEqual([alice.steps.at(-1), bob.steps.at(-1)], ['go', 'go']);
  assert.ok(bob.steps.indexOf('unlock') > 0 && bob.steps.indexOf('unlock') < bob.steps.indexOf('go'));
  const [a, b] = [alice.created[0], bob.created[0]];
  assert.deepEqual([a.isSc2Host, b.isSc2Host, a.targetLoop, b.targetLoop], [true, false, 6000, 6000]);
  assert.notDeepEqual(a.portConfig, b.portConfig, 'both SC2s are on this PC');
  assert.ok(a.tunnel.barrier && b.tunnel.barrier && a.tunnel !== b.tunnel);
  assert.equal(lobby.resumePeer, null);

  alice.matchRunner.emit('ended', { reason: 'match_completed', results: [] });
  await until(() => lobby.status === 'waiting', 'back in the lobby');
  assert.ok(lobby.getState().resume, 'the same replay can be resumed again');
});

/** Real match runners and ResumePlayers on both PCs, on fake SC2s. `games`: every SC2 started, in order. */
async function twoRealApps(t) {
  const games = [];
  const begin = (runner) => {
    const game = { runner, open: true, status: Status.in_game, openAtStart: games.filter((g) => g.open && g.runner.config.playerName === runner.config.playerName).length };
    runner.running = true;
    runner.proc = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() { game.open = false; this.exitCode = 1; this.emit('exit', 1); } });
    runner.client = {
      closed: false,
      ping: async () => ({ status: game.status }),
      observation: async () => ({ observation: { playerResult: [{ playerId: 1, resultName: 'Victory' }, { playerId: 2, resultName: 'Defeat' }] } }),
      leaveGame: async () => {},
      quit: async () => { setImmediate(() => { game.open = false; if (runner.proc) runner.proc.exitCode = 0; }); },
      close() { this.closed = true; },
    };
    let clock = 60;
    runner._readGameClock = async () => clock++; // everybody stays on the result screen
    games.push(game);
  };
  t.mock.method(SC2MatchRunner.prototype, 'launchMatch', async function launchMatch({ isHost, mapName, slots, mySlot }) {
    begin(this);
    if (isHost) this.emit('created', { mapName });
    this._startMatchMonitor({ mapName, autoSaveReplay: false, myPlayerId: slots.findIndex((s) => s.peerId === mySlot.peerId) + 1 });
  });
  t.mock.method(SC2MatchRunner.prototype, 'startForResume', async function startForResume() {
    begin(this);
    return { pid: 1, baseBuild: 98745, client: this.client };
  });
  const { call } = ResumePlayer.prototype;
  t.mock.method(ResumePlayer.prototype, 'call', async function fakeCall(step, args) {
    const s = this._s ??= { loop: 0, sent: 2, held: null };
    if (step === 'start') {
      this.replayPath = replayPath; // Bob's copy was never written, see twoApps()
      this._verifyHash = () => ({ ok: true });
      this._createHelper = () => ({ start: async () => {}, ask: async () => ({}), close() {} });
    }
    if (step === 'start' || step === 'go') await call.call(this, step, args);
    if (step === 'step') { s.loop += args.count; s.sent += args.count; }
    if (step === 'hold') s.held = args.stopTurn;
    if (step === 'waitStop') { s.loop = args.loop; s.sent = s.held + 1; }
    return { loop: s.loop, left: 0, sent: s.sent, received: s.sent, recent: Array.from({ length: Math.min(20, s.sent) }, (_, i) => [s.sent - i, 1, 1]) };
  });
  const apps = await twoApps(t);
  const replayPath = apps.lobby.resume.fullPath;
  for (const app of [apps.alice, apps.bob]) {
    delete app._createResumePlayer; // the real one
    app.history = [];
    app.configStore.addMatchRecord = (r) => app.history.push(r);
  }
  const { alice, bob, lobby } = apps;
  const play = async () => {
    const before = games.length;
    await alice._hostLaunchMatch();
    await until(() => games.length === before + 2 && lobby.status === 'in_game' && alice.matchRunner && bob.matchRunner && [alice, bob].every((a) => a.matchRunner.live !== false), 'both in the match');
    assert.deepEqual(games.slice(before).map((g) => g.openAtStart), [0, 0], 'never two SC2s on one PC');
    return games.slice(before);
  };
  const decide = async (pair) => {
    const count = [alice.history.length + 1, bob.history.length + 1];
    for (const g of pair) g.status = Status.ended;
    await until(() => lobby.status === 'waiting', 'the lobby is open again');
    await until(() => alice.history.length === count[0] && bob.history.length === count[1], 'both have it in their history');
    assert.deepEqual(pair.map((g) => g.open), [true, true], 'both still look at the result');
  };
  return { ...apps, games, play, decide };
}

test('two apps: normal, Rehost, Rehost, normal: each starts while both still look at the last result', async (t) => {
  const { alice, bob, lobby, play, decide } = await twoRealApps(t);
  const { resume } = lobby;
  let old = [];
  let played = 0;
  for (const rehost of [false, true, true, false]) {
    await bob._handleLobbyAction({ action: 'set_ready', ready: false });
    lobby.setResume(rehost ? { fileName: resume.fileName, fullPath: resume.fullPath, loop: 6000, countdownSeconds: 0 } : null);
    await until(() => bob.guestLobbyState.resume?.sha256 === lobby.resume?.sha256 && (!rehost || [...lobby.peers.values()][0].files.replay === 'ok'), 'the choice');
    await bob._handleLobbyAction({ action: 'set_ready', ready: true });
    await alice._handleLobbyAction({ action: 'set_ready', ready: true });
    await until(() => lobby.getLaunchReadiness().canLaunch, `ready: ${lobby.getLaunchReadiness().blocker}`);

    const now = await play();
    assert.ok([alice, bob].every((a) => a.matchRunner instanceof ResumePlayer === rehost));
    assert.deepEqual(old.map((g) => g.open), old.map(() => false));
    const tunnels = [bob.guestTunnel, ...lobby.tunnels.values()];
    assert.equal(Boolean(bob.guestTunnel), rehost, 'two normal players on one PC need none');
    if (old.length) await new Promise((r) => { setTimeout(r, 1300); }); // whatever the old SC2s still had to say
    assert.equal(lobby.status, 'in_game');
    assert.deepEqual(now.map((g) => g.open), [true, true]);
    assert.ok(alice.matchRunner && bob.matchRunner);
    assert.deepEqual([bob.guestTunnel, ...lobby.tunnels.values()], tunnels);
    assert.ok(tunnels.every((x) => !x?.closed));
    assert.deepEqual([alice.history.length, bob.history.length], [played, played], 'each match once');
    await decide(now);
    assert.match(alice.statuses.at(-1), /ended: Victory!/);
    assert.match(bob.statuses.at(-1), /ended: Defeat!/);
    old = now;
    played += 1;
  }
  await Promise.all([alice._stopMatch(), bob._stopMatch()]);
  assert.deepEqual(old.map((g) => g.open), [false, false]);
  assert.deepEqual([alice.history.length, bob.history.length, alice.matchRunner, bob.matchRunner], [4, 4, null, null]);
});

test('two apps: a crashed SC2 in a resumed match: result, history, lobby and spectators, whoever crashes', async (t) => {
  const { alice, bob, lobby, play, ready } = await twoRealApps(t);
  let expected = [0, 0];
  for (const [who, survives] of [['guest', true], ['host', true], ['guest', false], ['host', false]]) {
    const pair = await play();
    const [lost, other] = who === 'host' ? pair : [...pair].reverse();
    other.runner.client.observation = async () => ({ observation: { playerResult: [1, 2].map((playerId) => ({ playerId, resultName: playerId === (who === 'host' ? 2 : 1) ? 'Victory' : 'Defeat' })) } });
    const recorder = lobby._recorder;
    Object.assign(recorder, { _started: true, _newest: { host: 300, guest: 300 } }); // as if their link had been seen
    const crash = ({ runner }, game) => {
      Object.assign(game, { open: false });
      runner._endedEmitted = true;
      runner._cleanup(false);
      runner.emit('ended', { reason: 'process_exit', code: 1, results: [] });
    };
    crash(lost, lost);
    await until(() => !lobby._sc2Open.has(who === 'host' ? 'host' : [...lobby.peers.keys()][0]), 'the lobby host knows');
    assert.deepEqual(recorder.history.records, [], 'the survivor\'s SC2 is still waiting');
    if (survives) {
      other.status = Status.ended;
      await until(() => recorder.history.ended, 'the result reaches the spectators');
      const [, leave] = recorder.history.records;
      assert.deepEqual([leave.type, leave.member, leave.via], ['leave', who, who === 'host' ? 'guest' : 'host']);
      assert.equal(other.open, true, 'the survivor still looks at the result');
    } else {
      crash(other, other);
      await until(() => recorder.history.ended, 'the recording ends');
      assert.deepEqual(recorder.history.records.map((r) => r.type), ['end'], 'no result is made up');
    }
    expected = expected.map((n) => n + 1);
    await until(() => lobby.status === 'waiting' && alice.history.length === expected[0] && bob.history.length === expected[1], 'one record each');
    const outcomes = [alice, bob].map((a) => a.history.at(-1).outcome);
    const winner = survives ? 'Victory' : 'Closed';
    assert.deepEqual(outcomes, who === 'host' ? ['Closed', winner] : [winner, 'Closed']);
    assert.deepEqual(lobby.slots.map((s) => [s.type, s.ready]), [['human', false], ['human', false]], 'both still in the lobby');
    if (who === 'host') assert.ok(lobby.chat.some((c) => /Alice's StarCraft II closed before the match was decided/.test(c.text)));

    // The next one starts at once, also while the survivor still looks at the result.
    await ready();
  }
  const last = await play();
  assert.deepEqual(last.map((g) => g.open), [true, true]);
  await Promise.all([alice._stopMatch(), bob._stopMatch()]);
  await until(() => !lobby.tunnels.size && !lobby._recorder && !lobby._lingering && !bob.guestTunnel, 'nothing is left over');
});

test('two apps: an error on the other PC stops both, says why, and the lobby can launch again', async (t) => {
  let fail = true;
  const { alice, bob, lobby, ready } = await twoApps(t, { step: (step) => { if (step === 'load' && fail) throw Object.assign(new Error('the map is not on this PC'), { fatal: true }); } });
  await alice._hostLaunchMatch();
  await until(() => lobby.status === 'waiting', 'stopped');
  await until(() => bob.steps.includes('abort'), 'also on the other PC');
  assert.ok(alice.steps.includes('abort') && !alice.steps.includes('go'));
  assert.match(alice.statuses.join('\n'), /error: The replay was not resumed: Bob: the map is not on this PC/);
  assert.equal(alice.matchRunner, null);
  fail = false;
  await ready();
  await alice._hostLaunchMatch();
  await until(() => lobby.status === 'in_game', 'live in the second launch');
});

test('two apps: a player who leaves during the playback ends it for both', async (t) => {
  const { alice, bob, lobby } = await twoApps(t, { step: (step) => (step === 'waitStop' ? new Promise(() => {}) : null) });
  await alice._hostLaunchMatch();
  await until(() => bob.steps.includes('waitStop'), 'playback');
  bob._leaveLobby();
  await until(() => lobby.status === 'waiting', 'stopped');
  assert.ok(alice.steps.includes('abort') && bob.steps.includes('stop'));
  assert.match(alice.statuses.at(-1), /not resumed: .*Bob/);
});

test('guest: a replay hash that is not a hash is never used as a file name', async (t) => {
  const app = makeApp(t, 'Bob');
  const fetches = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });
  app.guestRemoteBaseUrl = 'http://127.0.0.1:1';
  for (const sha256 of ['../../x', 'ab', 5, {}]) await app._syncGuestReplay({ sha256, fileName: 'a' });
  assert.equal(fetches.mock.callCount(), 0);
});

test('two apps: steps of another launch are ignored', async (t) => {
  const { bob } = await twoApps(t);
  await bob._guestResumeCall({ launchId: 'old', id: 1, step: 'start' });
  assert.deepEqual([bob.created.length, bob.matchRunner], [0, null]);
});

// --- The end of a match ------------------------------------------------------------------------------

/** A runner whose SC2 is a fake: `quits` says whether it obeys RequestQuit. */
function endingRunner({ quits, status = Status.ended }) {
  const log = [];
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: 'x', config: {} });
  const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill() { log.push('kill'); proc.exitCode = 1; proc.emit('exit', 1); } });
  runner.proc = proc;
  runner.running = true;
  runner.client = {
    closed: false,
    close() {},
    ping: async () => ({ status }),
    observation: async () => ({ observation: { playerResult: [] } }),
    leaveGame: async () => log.push('leave'),
    quit: async () => { log.push('quit'); if (quits) setImmediate(() => { proc.exitCode = 0; proc.emit('exit', 0); }); else throw new Error('Timed out'); },
  };
  return { runner, log, ended: new Promise((r) => { runner.once('ended', r); }) };
}

test('end of a match: once the player has left the result or pressed Stop, SC2 is asked to quit; one that does not is ended within seconds', async () => {
  await Promise.all([[true, 'left'], [true, 'stop'], [false, 'left'], [false, 'stop']].map(async ([quits, how]) => {
    const { runner, log, ended } = endingRunner({ quits });
    runner.monitorResumed({ mapName: 'x', myPlayerId: 1 });
    await new Promise((r) => { runner.once('decided', r); });
    await new Promise((r) => { setTimeout(r, 300); });
    assert.deepEqual(log, [], 'the result stays open');
    const at = Date.now();
    if (how === 'stop') runner.stop();
    else runner.client.ping = async () => ({ status: Status.launched });
    assert.equal((await ended).reason, 'match_completed');
    assert.equal(log[0], 'quit');
    assert.equal(log.includes('kill'), !quits);
    assert.ok(Date.now() - at < 5000);
  }));
});

test('stopping: leaves the match, asks SC2 to quit, and only then ends it', async () => {
  const { runner, log } = endingRunner({ quits: false, status: Status.inGame });
  await runner.stop();
  assert.deepEqual(log.slice(0, 3), ['leave', 'quit', 'kill']);
});

test('the replay fixture hashes like any other lobby file', (t) => {
  const { host, file } = makeHost(t);
  const replay = file('a.SC2Replay', makeReplay());
  host.setResume({ ...replay, loop: 6000 });
  assert.equal(host.resume.sha256, hashFileSha256(replay.fullPath));
  assert.ok(crypto.createHash('sha256').update(makeReplay()).digest('hex').startsWith(host.resume.sha256));
});
