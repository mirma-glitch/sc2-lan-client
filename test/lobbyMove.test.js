'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalAppDaemon } = require('../src/server');
const { portBlock } = require('./helper/ports');
const { FakeWorker, RELAY } = require('./helper/fakeWorker');
const { makeReplay } = require('./helper/replayFixture');

let nextPort = portBlock(__filename);
const HELPER = { canRunHelper: true, state: 'ok', sacState: 'off', signature: { signed: true } };

async function until(what, check) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out: ${what}`);
}

/** The app of one PC, with real lobby connections and no SC2. */
function pc(t, playerName, preferredIp = '127.0.0.1') {
  const sc2Root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-move-'));
  const app = new LocalAppDaemon();
  const config = { sc2Root, playerName, preferredIp, lobbyPort: nextPort, baseGamePort: nextPort + 20, defaultRace: 'Zerg', hostMode: 'lan' };
  nextPort += 40;
  app.configStore = { get: () => config, update: () => {} };
  app.guestHelperStatus = HELPER;
  app._ensureGuestHelperProbed = async () => {};
  app.toasts = [];
  app._broadcastUi = (msg) => { if (msg.type === 'toast') app.toasts.push(msg.message); };
  app.advertised = new Set();
  app.discovery.advertise = (get) => app.advertised.add(get().id);
  app.discovery.stopAdvertising = (id) => app.advertised.delete(id);
  app.launches = 0;
  app._hostLaunchMatch = async () => { app.launches += 1; };
  t.after(async () => {
    await app._leaveLobby();
    fs.rmSync(sc2Root, { recursive: true, force: true });
  });
  return app;
}

// Use a small fixture on the organizer's test PC, independent of installed maps.
function hostLan(app, name, password = '') {
  const dir = path.join(app.configStore.get().sc2Root, 'Maps');
  fs.mkdirSync(dir, { recursive: true });
  const mapRelativePath = 'DirectLockLobbyFixture.SC2Map';
  fs.writeFileSync(path.join(dir, mapRelativePath), 'test map');
  return app._hostLobby({ name, hostMode: 'lan', password, mapRelativePath });
}

/** Olga organizes, Ann is Player 1, Ben is Player 2, Vic watches. */
async function lobby(t, { password = '', watcher = true } = {}) {
  const [olga, ann, ben] = ['Olga', 'Ann', 'Ben'].map((n) => pc(t, n));
  await hostLan(olga, 'Cup', password);
  const host = olga.lobbyHost;
  const join = (app, preferRole) => app._joinLobby({ hostIp: '127.0.0.1', lobbyPort: host.port, password, preferRole });
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: 'host', targetRole: 'referee' });
  await join(ann);
  await join(ben);
  const vic = watcher ? pc(t, 'Vic') : null;
  if (vic) await join(vic, 'caster');
  assert.deepEqual(host.slots.map((s) => s.name), ['Ann', 'Ben']);
  await until('maps', () => host.slots.every((s) => s.mapSynced) && host.spectators.every((s) => s.mapSynced));
  return { olga, ann, ben, vic, host, apps: [olga, ann, ben, vic].filter(Boolean) };
}

const ready = (app) => app._handleLobbyAction({ action: 'set_ready', ready: true });
const settled = ({ olga, apps }) => until('the old lobby stays', () => !olga.lobbyMove.owner && apps.every((a) => !a.lobbyMove.member));

function assertStayed({ olga, host, apps }) {
  assert.equal(olga.lobbyHost, host);
  assert.deepEqual([...olga.advertised], [host.id]);
  for (const app of apps.slice(1)) {
    assert.equal(app.role, 'guest');
    assert.equal(app.guestLobbyState.id, host.id);
    assert.equal(app.advertised.size, 0);
  }
  assert.equal(host.peers.size, apps.length - 1);
}

test('Player 1 clicks Ready: the lobby moves there, and everything comes along', async (t) => {
  const all = await lobby(t, { password: 'secret' });
  const { olga, ann, ben, vic, host, apps } = all;
  host.addChat('Vic', 'hello');
  await ben._handleLobbyAction({ action: 'set_race', race: 'Protoss' });
  await until('race', () => host.slots[1].race === 'Protoss');
  assert.match(host.getLaunchReadiness().blocker, /Waiting for Ann to click Ready/);
  await ready(ann);
  await until('the move', () => ann.role === 'host' && [olga, ben, vic].every((a) => a.role === 'guest' && a.guestLobbyState?.id === ann.lobbyHost.id));

  const now = ann.lobbyHost;
  assert.notEqual(now.id, host.id);
  assert.deepEqual(now.slots.map((s) => [s.name, s.race, s.isHost]), [['Ann', 'Zerg', true], ['Ben', 'Protoss', false]]);
  assert.deepEqual(now.spectators.map((s) => [s.name, s.role]).sort(), [['Olga', 'referee'], ['Vic', 'caster']]);
  assert.ok(now.chat.some((c) => c.text === 'hello'));
  assert.deepEqual(apps.map((a) => a.advertised.size), [0, 1, 0, 0], 'one lobby is listed');
  assert.equal(olga.lobbyHost, null);
  assert.deepEqual(apps.flatMap((a) => a.toasts), [], 'nobody was told that they lost the lobby');
  assert.equal(now.verifyPassword('secret'), true);
  assert.equal(now.verifyPassword('wrong'), false);
  const late = pc(t, 'Late');
  await assert.rejects(late._joinLobby({ hostIp: '127.0.0.1', lobbyPort: now.port, password: 'wrong' }), /password/);
  await late._joinLobby({ hostIp: '127.0.0.1', lobbyPort: now.port, password: 'secret' });
  assert.equal(late.role, 'guest');

  // Only the Referee starts it, and only when both are Ready
  await until('maps', () => now.slots[1].mapSynced && now.spectators.every((s) => s.mapSynced));
  assert.equal(now.slots[0].ready, true, "Player 1's Ready counts");
  assert.match(now.getLaunchReadiness().blocker, /Waiting for Ben to click Ready/);
  await ready(ben);
  await until('ready', () => now.getLaunchReadiness().canLaunch && olga.guestLobbyState.launchReadiness?.canLaunch !== false);
  await assert.rejects(ann._startMatch(), /Only the Referee/);
  await assert.rejects(ben._startMatch(), /Only the Referee/);
  assert.equal(ann.launches, 0);
  await olga._startMatch();
  await until('the launch', () => ann.launches === 1);

  // The match itself: Player 1's PC hosts it, Player 2 has the only tunnel, straight to it
  now.peers.get(now.slots[1].peerId).ws.remoteAddress = '192.0.2.2'; // on one PC there is no tunnel
  const launch = now.prepareLaunch();
  assert.equal(launch.slots[0].peerId, 'host');
  assert.equal(launch.swapSc2Host, false);
  assert.deepEqual([...now.tunnels.keys()], [now.slots[1].peerId]);
});

test('the Referee hands the role over; without a Referee the lobby host is in charge', async (t) => {
  const { olga, ann, vic } = await lobby(t);
  await ready(ann);
  await until('the move', () => ann.role === 'host' && vic.guestLobbyState?.id === ann.lobbyHost.id && olga.role === 'guest');
  const now = ann.lobbyHost;
  assert.equal(ann._getRoomView().isAdmin, false);
  await assert.rejects(ann._handleLobbyAction({ action: 'assign_role', targetPeerId: olga.guestPeerId, targetRole: 'kick' }), /Only the Referee/);
  assert.equal(now.spectators.length, 2, 'the lobby host cannot remove the Referee');
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: vic.guestPeerId, targetRole: 'referee' });
  await until('the new Referee', () => now.mayLaunch(vic.guestPeerId));
  assert.equal(now.mayLaunch(olga.guestPeerId), false);
  await assert.rejects(olga._startMatch(), /Only the Referee/);
  await vic._leaveLobby();
  await until('no Referee', () => now.mayLaunch('host'));
  assert.equal(now._isAdmin('host'), true);
});

test('the Referee controls the lobby after the move, Player 1 does not', async (t) => {
  const { olga, ann, ben } = await lobby(t);
  const give = (app, dir, content) => {
    const folder = path.join(app.configStore.get().sc2Root, 'Maps', dir);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'Olgas Map.SC2Map'), content);
    return path.join(folder, 'Olgas Map.SC2Map');
  };
  give(olga, 'Cup', "Olga's version");
  const annsOwn = give(ann, 'SC2LAN', "Ann's version");
  await ready(ann);
  await until('the move', () => ann.role === 'host' && ben.guestLobbyState?.id === ann.lobbyHost.id && olga.guestLobbyState?.id === ann.lobbyHost.id);
  const now = ann.lobbyHost;
  await until("the lists of Ann's PC", () => olga._getRoomView().library);
  const view = olga._getRoomView();
  assert.equal(view.canControl, true);
  const other = { relativePath: 'Cup/Olgas Map.SC2Map' };

  const act = (app, action, more) => app._handleLobbyAction({ action, ...more });
  await act(olga, 'set_map', { mapRelativePath: other.relativePath });
  await until('the map', () => /^Olgas Map/.test(now.map.fileName));
  assert.equal(fs.readFileSync(now.map.fullPath, 'utf8'), "Olga's version", "it came from the Referee's PC");
  assert.equal(fs.readFileSync(annsOwn, 'utf8'), "Ann's version", 'a map of the same name is not replaced');
  await until('Ben and Olga get it', () => now.slots[1].mapSynced && now.spectators.every((s) => s.mapSynced));
  assert.deepEqual(now.slots.map((s) => s.ready), [false, false], 'both have to be Ready again');
  await act(olga, 'add_slot');
  await until('a third slot', () => now.slots.length === 3);
  await act(olga, 'configure_slot', { index: 2, type: 'closed' });
  await until('closed', () => now.slots[2].type === 'closed');
  await act(olga, 'remove_slot');
  await until('two slots', () => now.slots.length === 2);
  await assert.rejects(act(olga, 'set_map', { mapRelativePath: 'gone.SC2Map' }), /Selected map not found/);

  assert.equal(ann._getRoomView().canControl, false);
  for (const action of ['set_map', 'set_resume', 'set_interface', 'add_slot', 'remove_slot', 'configure_slot', 'assign_role']) {
    await assert.rejects(act(ann, action, { mapRelativePath: other.relativePath }), /Only the Referee/, action);
  }
  await assert.rejects(act(ben, 'set_map', { mapRelativePath: other.relativePath }), /Only the Referee/);
  ben._sendToHost({ type: 'lobby_control', action: 'add_slot' }); // around the page
  await until('refused', () => ben.toasts.includes('Only the Referee can change this.'));
  assert.equal(now.slots.length, 2);
  const { ticket, data } = now.expectUpload({ sha256: 'a'.repeat(16), size: 3 });
  data.catch(() => {});
  const put = (key, body) => fetch(`http://127.0.0.1:${now.port}/upload`, { method: 'PUT', headers: { 'X-Ticket': key }, body }).then((r) => r.status);
  assert.equal(await put('wrong', 'abc'), 403, 'only the Referee was given the ticket');
  assert.equal(await put(ticket, 'abc'), 400, 'other contents than announced');
  assert.equal(await put(ticket, 'abc'), 403, 'and only once');
  await assert.rejects(data, /damaged/);
  await act(ann, 'set_race', { race: 'Terran' });
  assert.equal(now.slots[0].race, 'Terran', 'their own race stays theirs');
});

test("someone cannot reach Player 1's PC: nothing changes, and Ready tries again", async (t) => {
  const all = await lobby(t);
  const { ann, ben, host } = all;
  const { connectHeld } = ben;
  ben.connectHeld = async () => { throw new Error('firewall'); };
  await ready(ann);
  await until('the reason', () => host.chat.some((c) => /Ben could not reach Player 1's PC/.test(c.text)));
  await settled(all);
  assertStayed(all);
  assert.equal(host.slots[0].ready, false);
  assert.equal(host.getLaunchReadiness().canLaunch, false);
  ben.connectHeld = connectHeld;
  await ready(ann);
  await until('the move', () => ann.role === 'host' && ben.guestLobbyState?.id === ann.lobbyHost.id);
});

test('someone cannot hold the new connection: the lobby stays and says who', async (t) => {
  const all = await lobby(t);
  const { vic, ann, host } = all;
  const { connectHeld } = vic;
  vic.connectHeld = async (...args) => {
    const ws = await connectHeld.apply(vic, args);
    ws.close();
    await new Promise((r) => setTimeout(r, 200));
    return ws;
  };
  await ready(ann);
  await until('the reason', () => host.chat.some((c) => /Vic could not hold the connection to Player 1's PC/.test(c.text)));
  await settled(all);
  assertStayed(all);
});

test("Player 1's PC does not answer: the lobby gives up and stays", async (t) => {
  const all = await lobby(t);
  all.olga.lobbyMove.stepMs = 300;
  all.ann.openMovedLobby = () => new Promise(() => {});
  await ready(all.ann);
  await until('the reason', () => all.host.chat.some((c) => /Player 1's PC did not answer/.test(c.text)));
  await settled(all);
  assertStayed(all);
});

// --- The last step: whatever gets lost, there is one lobby and everybody is in it ---

const moved = ({ ann, olga, ben, vic }) => until('everyone in the new lobby', () => ann.role === 'host' && !olga.lobbyHost
  && [olga, ben, vic].every((a) => a.role === 'guest' && a.guestLobbyState?.id === ann.lobbyHost.id));

/** Messages of these types from this app's lobby connection get lost. */
function lose(ws, ...types) {
  const send = ws.send.bind(ws);
  const lost = [];
  ws.send = (data) => {
    const type = typeof data === 'string' && /"type":"(\w+)"/.exec(data)?.[1];
    if (types.includes(type)) lost.push(type);
    else send(data);
  };
  return lost;
}

function assertMoved({ olga, ann, ben, vic }) {
  assert.deepEqual([olga, ann, ben, vic].map((a) => a.advertised.size), [0, 1, 0, 0], 'one lobby is listed');
  assert.deepEqual(ann.lobbyHost.slots.map((s) => s.name), ['Ann', 'Ben']);
  assert.equal(ann.lobbyHost.peers.size, 3);
  assert.equal(olga._getRoomView().canControl, true, 'the organizer is still in control');
  for (const app of [olga, ann, ben, vic]) assert.ok(!app.lobbyMove.owner && !app.lobbyMove.member);
}

test("Player 1's confirmation gets lost: everyone hears it from the new lobby", async (t) => {
  const all = await lobby(t);
  const lost = lose(all.ann.guestWs, 'lobby_move_done');
  await ready(all.ann);
  await moved(all);
  assert.deepEqual(lost, ['lobby_move_done']);
  assertMoved(all);
});

test('the old host misses that too: it asks until it knows, and Player 1 opens only once', async (t) => {
  const all = await lobby(t);
  const { olga, ann } = all;
  lose(ann.guestWs, 'lobby_move_done');
  olga.lobbyMove.stepMs = 1500;
  const { opened } = olga.lobbyMove;
  let heard = 0;
  olga.lobbyMove.opened = function late(...args) { heard += 1; if (heard > 2) opened.apply(this, args); };
  const { becomeLobbyHost } = ann;
  let times = 0;
  ann.becomeLobbyHost = function count(host) { times += 1; becomeLobbyHost.call(this, host); };
  await ready(ann);
  await moved(all);
  assert.equal(heard, 3);
  assert.equal(times, 1);
  assertMoved(all);
});

test('the order to open gets lost: it comes again over the new connection', async (t) => {
  const all = await lobby(t);
  const { sendTo } = all.host;
  let lost = 0;
  all.host.sendTo = function drop(id, msg) { if (msg.type === 'lobby_move_commit') lost += 1; else sendTo.call(this, id, msg); };
  await ready(all.ann);
  await moved(all);
  assert.equal(lost, 1);
  assertMoved(all);
});

test('Player 1 never opens: the old lobby comes back only after Player 1 has given up, and Ready tries again', async (t) => {
  const all = await lobby(t);
  const { olga, ann, host } = all;
  olga.lobbyMove.stepMs = 400;
  const { _open } = ann.lobbyMove;
  let second = null;
  ann.lobbyMove._open = (mine) => { second = mine; };
  await ready(ann);
  await until('the last step', () => second);
  assert.equal(host.getLaunchReadiness().canLaunch, false, 'nothing can start meanwhile');
  await until('the reason', () => host.chat.some((c) => /Player 1's PC did not answer/.test(c.text)));
  await settled(all);
  assertStayed(all);
  assert.equal(second.lobby.peers.size, 0);
  ann.lobbyMove._open = _open;
  await ann.lobbyMove.fromHost(ann.guestWs, { type: 'lobby_move_commit', id: second.id }); // late
  assert.equal(ann.role, 'guest');
  olga.lobbyMove.stepMs = null;
  await ready(ann);
  await moved(all);
  assertMoved(all);
});

test('Player 1 hears the order too late: it does not open', async (t) => {
  const all = await lobby(t);
  const { ann, host } = all;
  const { _open } = ann.lobbyMove;
  ann.lobbyMove._open = function late(mine, reply) { mine.until = Date.now() - 1; _open.call(this, mine, reply); };
  await ready(ann);
  await until('the reason', () => host.chat.some((c) => /answered too late/.test(c.text)));
  await settled(all);
  assertStayed(all);
});

test('nobody hears more of the move: the second lobby and the connections to it go away', async (t) => {
  const all = await lobby(t);
  const { olga, ann, ben, vic } = all;
  for (const app of [ann, ben, vic]) app.lobbyMove.stepMs = 300;
  olga.lobbyMove._arrived = () => {};
  await ready(ann);
  await until('all are waiting', () => ann.lobbyMove.member?.lobby?.peers.size === 3 && ben.lobbyMove.member?.ws && vic.lobbyMove.member?.ws);
  const second = ann.lobbyMove.member.lobby;
  await until('given up', () => [ann, ben, vic].every((a) => !a.lobbyMove.member));
  await until('closed', () => second.peers.size === 0);
  olga.lobbyMove._cancel('test');
  assertStayed(all);
});

test('late, repeated and foreign messages of a move change nothing', async (t) => {
  const all = await lobby(t);
  const { olga, ann, ben } = all;
  let id = null;
  const { _start } = olga.lobbyMove;
  olga.lobbyMove._start = function note(l) { _start.call(this, l); id = this.owner.id; };
  await ready(ann);
  await moved(all);
  const now = ann.lobbyHost;
  for (const msgId of [id, 'feedfeedfeedfeed']) {
    for (const type of ['switch', 'cancel', 'commit', 'open']) {
      await ben.lobbyMove.fromHost(ben.guestWs, { type: `lobby_move_${type}`, id: msgId });
      await olga.lobbyMove.fromHost(olga.guestWs, { type: `lobby_move_${type}`, id: msgId });
    }
    for (const type of ['ready', 'ok', 'done', 'failed', 'commit', 'abort']) {
      for (const app of [olga, ben]) app.guestWs.send(JSON.stringify({ type: `lobby_move_${type}`, id: msgId }));
    }
  }
  await new Promise((r) => { setTimeout(r, 150); });
  assert.equal(ann.lobbyHost, now);
  assertMoved(all);
});

test('someone leaves during the move: it starts again without them', async (t) => {
  const { olga, ann, ben, vic } = await lobby(t);
  const { openMovedLobby } = ann;
  let tries = 0;
  ann.openMovedLobby = async (snapshot) => {
    tries += 1;
    if (tries === 1) {
      vic._leaveLobby();
      await until('Vic is gone', () => olga.lobbyHost.spectators.length === 1);
    }
    return openMovedLobby.call(ann, snapshot);
  };
  await ready(ann);
  await until('the move', () => ann.role === 'host' && [olga, ben].every((a) => a.guestLobbyState?.id === ann.lobbyHost.id));
  assert.equal(tries, 2);
  assert.deepEqual(ann.lobbyHost.spectators.map((s) => s.name), ['Olga']);
});

test('an older app in the lobby blocks the move, with the reason', async (t) => {
  const all = await lobby(t);
  [...all.host.peers.values()].find((p) => p.name === 'Vic').lobbyMove = undefined;
  await ready(all.ann);
  await until('ready', () => all.host.slots[0].ready);
  assert.equal(all.olga.lobbyMove.owner, null);
  assert.match(all.host.getLaunchReadiness().blocker, /Vic uses an app version that cannot follow/);
  assertStayed(all);
});

test("Global: the Referee's map always counts, and everyone needs their own copy", async (t) => {
  const { olga, ann, ben, vic } = await lobby(t);
  await ready(ann);
  await until('the move', () => ann.role === 'host' && [olga, ben, vic].every((a) => a.guestLobbyState?.id === ann.lobbyHost.id));
  const now = ann.lobbyHost;
  now.lanOnly = false; // the same rules for files as in a Global lobby, without its relay
  now._broadcastState();
  await until('Global', () => [olga, ben, vic].every((a) => a.guestLobbyState.lanOnly === false));
  const put = (app, content) => {
    const dir = path.join(app.configStore.get().sc2Root, 'Maps');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cup Map.SC2Map'), content);
  };
  put(olga, 'right');
  put(ann, 'wrong');
  await olga._handleLobbyAction({ action: 'set_map', mapRelativePath: 'Cup Map.SC2Map' });
  await until('the map', () => now.map.fileName === 'Cup Map.SC2Map' && now.peers.get(now.slots[1].peerId).files.map === 'missing');
  assert.equal(now._upload, null, 'no file is sent');
  assert.equal(now.getLaunchReadiness().blocker, 'Ann has a different version of Cup Map.SC2Map');
  assert.ok(now.spectators.find((s) => s.name === 'Olga').mapSynced);

  put(ann, 'right');
  await ann._handleLobbyAction({ action: 'check_files' });
  assert.equal(now.map.hostStatus, undefined);
  await ready(ann);
  assert.equal(now.getLaunchReadiness().blocker, 'Ben is missing Cup Map.SC2Map');
  put(ben, 'right');
  await ben._handleLobbyAction({ action: 'check_files' });
  await until('Ben has it', () => now.slots[1].mapSynced);
  await ready(ben);
  await until('only Vic is left', () => now.getLaunchReadiness().blocker === 'Vic is missing Cup Map.SC2Map');
  put(vic, 'right');
  await vic._handleLobbyAction({ action: 'check_files' });
  await until('ready', () => now.getLaunchReadiness().canLaunch);
});

test('Rehost: the replay and its moment come along, and Player 1 and 2 stay who they are', async (t) => {
  const { olga, ann, ben, vic, host, apps } = await lobby(t);
  const data = makeReplay();
  const copy = (app) => {
    const fullPath = path.join(app.configStore.get().sc2Root, 'cup.SC2Replay');
    fs.writeFileSync(fullPath, data);
    return fullPath;
  };
  // Each PC gets its copy in its own folder, not in this project's replays
  let arrived;
  const annGetsIt = new Promise((resolve) => { arrived = resolve; });
  for (const app of apps) {
    app._syncGuestReplay = async (meta) => {
      if (!meta || app.role !== 'guest') return;
      if (app === ann) await annGetsIt;
      app.guestSyncedReplayPath = copy(app);
      app._sendToHost({ type: 'files_checked', replay: 'ok', replaySha256: meta.sha256 });
    };
  }
  host.setResume({ fileName: 'cup.SC2Replay', fullPath: copy(olga), loop: 6000, countdownSeconds: 3 });
  const { players, sha256 } = host.resume;
  await ready(ann);
  await until('Ready', () => host.slots[0].ready);
  assert.equal(olga.lobbyMove.owner, null, "it waits for the replay on Player 1's PC");
  assert.match(host.getLaunchReadiness().blocker, /Waiting for Ann to sync replay/);
  arrived();
  await until('the move', () => ann.role === 'host' && [olga, ben, vic].every((a) => a.guestLobbyState?.id === ann.lobbyHost.id));

  const now = ann.lobbyHost;
  assert.deepEqual([now.resume.sha256, now.resume.loop, now.resume.countdownSeconds], [sha256, 6000, host.resume.countdownSeconds]);
  assert.deepEqual(now.resume.players, players);
  assert.deepEqual(now.slots.map((s) => s.name), ['Ann', 'Ben'], 'in the same order as before');
  now.map.fileName = now.resume.mapFileName; // the made-up replay is from another map
  await until('files', () => now.slots[1].mapSynced && now.spectators.every((s) => s.mapSynced && now.peers.get(s.peerId).files.replay === 'ok'));
  await ready(ben);
  await until('ready', () => now.getLaunchReadiness().canLaunch);
});

test('apps on one PC stay on 127.0.0.1, whatever address the lobby is announced with', async (t) => {
  const [olga, ann, ben] = ['Olga', 'Ann', 'Ben'].map((n) => pc(t, n, '192.0.2.1'));
  await hostLan(olga, 'Cup');
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: 'host', targetRole: 'referee' });
  for (const app of [ann, ben]) await app._joinLobby({ hostIp: '127.0.0.1', lobbyPort: olga.lobbyHost.port });
  await until('maps', () => olga.lobbyHost.slots.every((s) => s.mapSynced));
  await ready(ann);
  await until('the move', () => ann.role === 'host' && [olga, ben].every((a) => a.guestLobbyState?.id === ann.lobbyHost.id));
  assert.deepEqual([...ann.lobbyHost.peers.values()].map((p) => p.ws.remoteAddress), ['127.0.0.1', '127.0.0.1']);
});

const movedLobby = async (t) => {
  const all = await lobby(t);
  await ready(all.ann);
  await until('the move', () => all.ann.role === 'host' && [all.olga, all.ben, all.vic].every((a) => a.guestLobbyState?.id === all.ann.lobbyHost.id));
  const now = all.ann.lobbyHost;
  await until('maps', () => now.slots[1].mapSynced && now.spectators.every((s) => s.mapSynced));
  return { ...all, now };
};

test('what is left of a failed launch in the old lobby never reaches the new one', async (t) => {
  const { ann } = await lobby(t);
  let closed = 0;
  ann.guestTunnel = { closed: false, stop: () => { closed += 1; } };
  ann._guestTurn = { launchId: 'old', prepareMsg: null, turnMs: 100, aborted: false, native: null };
  await ready(ann);
  await until('the move', () => ann.role === 'host');
  assert.equal(closed, 1);
  assert.equal(ann.guestTunnel, null);
  // A match that Ann hosts now is not that launch: leaving the lobby must not abort it
  let aborted = 0;
  ann.matchRunner = { abortLaunch: async () => { aborted += 1; } };
  await ann._leaveLobby();
  assert.equal(aborted, 0);
  ann.matchRunner = null;
});

test('the Referee puts someone else in Player 1: the lobby moves again, with the same Referee', async (t) => {
  const { olga, ann, ben, vic, now } = await movedLobby(t);
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: vic.guestPeerId, targetRole: 'player:0' });
  await until('Vic is Player 1', () => now.slots[0].name === 'Vic' && now.spectators.some((s) => s.peerId === 'host'));
  assert.match(now.getLaunchReadiness().blocker, /Waiting for Vic to click Ready/);
  await ready(vic);
  await until('the second move', () => vic.role === 'host' && [olga, ann, ben].every((a) => a.role === 'guest' && a.guestLobbyState?.id === vic.lobbyHost.id));
  const third = vic.lobbyHost;
  assert.deepEqual(third.slots.map((s) => s.name), ['Vic', 'Ben']);
  assert.deepEqual(third.spectators.map((s) => [s.name, s.role]).sort(), [['Ann', 'observer'], ['Olga', 'referee']]);
  assert.deepEqual([olga, ann, ben, vic].map((a) => a._getRoomView().canControl), [true, false, false, false]);
  assert.deepEqual([olga, ann, ben, vic].map((a) => a.advertised.size), [0, 0, 0, 1]);
});

test('swapping the two players needs no move: the host still plays', async (t) => {
  const { olga, ann, ben, now } = await movedLobby(t);
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: ben.guestPeerId, targetRole: 'player:0' });
  await until('swapped', () => now.slots[0].name === 'Ben' && now.slots[1].name === 'Ann');
  await ready(ann);
  await ready(ben);
  await until('ready', () => now.getLaunchReadiness().canLaunch);
  assert.equal(ann.lobbyHost, now);
  assert.equal(ann.lobbyMove.owner, null);
});

test("Player 1's app closes: everyone hears that the lobby is gone, and can open a new one", async (t) => {
  const { olga, ann, ben, vic } = await movedLobby(t);
  await ann._leaveLobby();
  await until('gone', () => [olga, ben, vic].every((a) => a.role === null));
  for (const app of [olga, ben, vic]) assert.deepEqual(app.toasts, ['Host closed the lobby.']);
  await hostLan(olga, 'Cup again');
  assert.equal(olga.lobbyHost.moved, false);
  assert.equal(olga._getRoomView().canControl, true);
});

test('the Referee is lost during a match: the match goes on, and the role can be given back', async (t) => {
  const { olga, ann, ben, now } = await movedLobby(t);
  now.status = 'in_game';
  now._broadcastState();
  olga.guestWs.close(); // the connection breaks
  await until('Olga is gone', () => !now.spectators.some((s) => s.name === 'Olga'));
  assert.equal(now.status, 'in_game');
  assert.equal(ben.role, 'guest');
  assert.equal(ann._getRoomView().canControl, true, 'someone has to be in charge');
  now.status = 'waiting';
  await until('Olga left', () => olga.role === null);
  await olga._joinLobby({ hostIp: '127.0.0.1', lobbyPort: now.port, preferRole: 'observer' });
  await ann._handleLobbyAction({ action: 'assign_role', targetPeerId: olga.guestPeerId, targetRole: 'referee' });
  await until('Referee again', () => olga._getRoomView().canControl);
  assert.equal(ann._getRoomView().canControl, false);
});

test('an owner who plays keeps the lobby', async (t) => {
  const [olga, ben] = [pc(t, 'Olga'), pc(t, 'Ben')];
  await hostLan(olga, 'Cup');
  await ben._joinLobby({ hostIp: '127.0.0.1', lobbyPort: olga.lobbyHost.port });
  await until('map', () => olga.lobbyHost.slots[1].mapSynced);
  await ready(olga);
  await ready(ben);
  await until('ready', () => olga.lobbyHost.getLaunchReadiness().canLaunch);
  assert.equal(olga.lobbyMove.owner, null);
  await olga._startMatch();
  assert.equal(olga.launches, 1);
  await assert.rejects(ben._startMatch(), /Only the Referee or the lobby host/);
});

/** The same four in a Global lobby. Everything goes through a simulated Worker. */
async function globalLobby(t) {
  const worker = new FakeWorker();
  const real = globalThis.WebSocket;
  globalThis.WebSocket = worker.WebSocket;
  t.after(() => { globalThis.WebSocket = real; });
  t.mock.method(globalThis, 'fetch', worker.fetch);
  const apps = ['Olga', 'Ann', 'Ben', 'Vic'].map((name, i) => {
    const app = pc(t, name);
    Object.assign(app.configStore.get(), { hostMode: 'public', relayUrl: `https://${RELAY}`, customPublicIp: `203.0.113.${i + 1}` });
    const dir = path.join(app.configStore.get().sc2Root, 'Maps');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'AAA.SC2Map'), 'a map');
    app.listed = new Map();
    app.globalRelay.advertise = (get) => app.listed.set(get().id, get());
    app.globalRelay.stopAdvertising = async (id) => { app.listed.delete(id); };
    app.directory.advertise = () => {};
    app.directory.stopAdvertising = async () => {};
    return app;
  });
  const [olga, ann, ben, vic] = apps;
  await olga._hostLobby({ name: 'Cup', hostMode: 'public', mapRelativePath: 'AAA.SC2Map', password: 'pw' });
  const host = olga.lobbyHost;
  await olga._handleLobbyAction({ action: 'assign_role', targetPeerId: 'host', targetRole: 'referee' });
  for (const [app, preferRole] of [[ann], [ben], [vic, 'caster']]) await app._joinLobby({ lobbyId: host.id, password: 'pw', preferRole });
  await until('maps', () => host.slots.every((s) => s.mapSynced) && host.spectators.every((s) => s.mapSynced));
  return { olga, ann, ben, vic, host, worker };
}

const agree = (app) => app._handleLobbyAction({ action: 'set_ready', ready: true, mayHost: true });

test('Global: Player 1 agrees to host, and the lobby moves through the relay', async (t) => {
  const { olga, ann, ben, vic, host, worker } = await globalLobby(t);
  await until('the question', () => ann._getRoomView().askToHost);
  assert.ok(!ben._getRoomView().askToHost && !vic._getRoomView().askToHost, 'only Player 1 is asked');
  await ready(ben);
  await agree(ann);
  await until('the move', () => ann.role === 'host' && [olga, ben, vic].every((a) => a.guestLobbyState?.id === ann.lobbyHost.id));
  const now = ann.lobbyHost;
  assert.notEqual(now.id, host.id);
  assert.equal(now.lanOnly, false);
  assert.equal(now.hostIp, '203.0.113.2', "Player 1's public address");
  assert.deepEqual([now.slots.map((s) => s.name), now.spectators.map((s) => [s.name, s.role])], [['Ann', 'Ben'], [['Olga', 'referee'], ['Vic', 'caster']]]);
  assert.ok([olga, ben, vic].every((a) => a.guestWs.isRelay && a.guestRemoteBaseUrl === null));
  assert.deepEqual([[...olga.listed.keys()], [...ann.listed.keys()]], [[], [now.id]], 'the list shows the new lobby alone');
  assert.ok(now.verifyPassword('pw') && !now.verifyPassword('other'));
  assert.ok(ben._hostsGlobal === false && olga._hostsGlobal === false && ann._hostsGlobal === true);

  // Their own files are checked again, then the Referee starts it
  await until('ready', () => now.getLaunchReadiness().canLaunch);
  await olga._startMatch();
  await until('the start', () => ann.launches === 1);
  await until('one room each', () => [...worker.sockets].every((s) => s.room === `/ws/room/${now.id}`));

  await olga._handleLobbyAction({ action: 'chat', text: 'hello' });
  await until('chat', () => ben.guestLobbyState.chat.at(-1).text === 'hello');
});

test('Global: without the consent of Player 1 nothing moves', async (t) => {
  const { olga, ann, host } = await globalLobby(t);
  await ready(ann);
  await until('Ready', () => host.slots[0].ready);
  assert.equal(host.getLaunchReadiness().blocker, 'Ann has not agreed to host the lobby');
  assert.ok(olga.lobbyHost === host && ann.role === 'guest');

  // Nor when the old host claims there was one
  host.peers.get(host.slots[0].peerId).mayHost = true;
  host._broadcastState();
  await until('refused', () => host.chat.at(-1).text.includes('this has not been agreed to'));
  assert.ok(olga.lobbyHost === host && ann.role === 'guest' && !ann.listed.size);
});

test("Global: someone does not reach the new room, or Player 1 does not reach the relay: nothing changes", async (t) => {
  const { olga, ann, vic, host, worker } = await globalLobby(t);
  olga.lobbyMove.stepMs = 400;
  const { connectHeld } = vic;
  vic.connectHeld = () => new Promise(() => {});
  await agree(ann);
  await until('the reason', () => host.chat.at(-1).text.includes("Vic could not reach Player 1's PC"));
  assert.ok(olga.lobbyHost === host && ann.role === 'guest');
  await until('the new room is empty', () => [...worker.sockets].every((s) => s.room === `/ws/room/${host.id}`));

  vic.connectHeld = connectHeld;
  worker.offline = true; // for new connections
  await agree(ann);
  await until('the other reason', () => host.chat.at(-1).text.includes("Player 1's PC did not answer"));
  worker.offline = false;
  olga.lobbyMove.stepMs = null;
  await agree(ann);
  await until('the move', () => ann.role === 'host' && olga.guestLobbyState?.id === ann.lobbyHost.id);
});

test('Global: without the Cloudflare relay the owner has to play', async (t) => {
  const { host } = await globalLobby(t);
  host.relayHost.isCloudflare = false;
  assert.match(host.getLaunchReadiness().blocker, /Without the Cloudflare relay/);
});

test('Global: the confirmation gets lost on its way to the old host, and the lobby still moves', async (t) => {
  const all = await globalLobby(t);
  const { olga, ann, host } = all;
  const lost = lose(ann.guestWs, 'lobby_move_done');
  await ann._handleLobbyAction({ action: 'set_ready', ready: true, mayHost: true });
  await moved(all);
  assert.deepEqual(lost, ['lobby_move_done']);
  assert.equal(olga.listed.size, 0);
  assert.deepEqual([...ann.listed.keys()], [ann.lobbyHost.id]);
  assert.notEqual(ann.lobbyHost.id, host.id);
});

test('Global: the consent is for this lobby only', async (t) => {
  const { olga, ann, host } = await globalLobby(t);
  ann.mayHostGlobal = true;
  await ann._leaveLobby();
  assert.equal(ann.mayHostGlobal, false);
  await until('gone', () => host.slots.some((s) => s.type === 'open'));
  await ann._joinLobby({ lobbyId: host.id, password: 'pw' });
  assert.equal(ann.mayHostGlobal, false);
  await until('back', () => host.slots.some((s) => s.name === 'Ann' && s.mapSynced));
  await ready(ann);
  await until('Ready', () => host.slots.find((s) => s.name === 'Ann').ready);
  assert.ok(olga.lobbyHost === host && ann.role === 'guest');
  assert.ok([...host.peers.values()].every((p) => !p.mayHost));
});

test("the map is missing on Player 1's PC: the lobby stays, with the reason", async (t) => {
  const all = await lobby(t);
  const { ann, olga, host } = all;
  const real = host.snapshot;
  host.snapshot = function other() {
    const made = real.call(this);
    made.snapshot.map = { ...made.snapshot.map, sha256: 'f'.repeat(64) };
    return made;
  };
  ann.guestSyncedMapPath = null;
  await ready(ann);
  await until('the reason', () => host.chat.some((c) => /Ann's PC could not open the lobby: it does not have the map/.test(c.text)));
  await settled(all);
  assert.equal(olga.lobbyHost, host);
  assertStayed(all);
});
