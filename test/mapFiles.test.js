'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const detector = require('../src/sc2/detector');
const { LobbyHost } = require('../src/net/lobbyHost');
const { LocalAppDaemon } = require('../src/server');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

const { hashFileSha256, findFileByHash, listMaps, listMapFiles, pickDefaultMap, listObserverInterfaceFiles } = detector;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A host that has the map and, if wanted, an observer mod. Nothing is started unless a test does it. */
function makeHost(t, { lanOnly = false, mod = false, ...rest } = {}) {
  const dir = tempDir(t);
  const file = (fileName, text) => ({ name: fileName.split('.')[0], fileName, fullPath: write(path.join(dir, fileName), text) });
  const host = new LobbyHost({
    name: 'T', hostName: 'Host', hostIp: '127.0.0.1', lanOnly,
    map: file('UnitTestMap.SC2Map', 'the map'),
    observerInterface: mod ? file('UnitTestObs.SC2Interface', 'the mod') : null,
    hostHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true },
    ...rest,
  });
  t.after(() => host.close());
  host.slots[0].ready = true;
  return { host, dir, file };
}

/** Someone in the lobby, on a fake socket. */
function join(host, name, { preferRole, helperState = 'ok' } = {}) {
  const ws = Object.assign(new EventEmitter(), { remoteAddress: '10.0.0.2', sent: [], send(m) { this.sent.push(m); }, close() {} });
  host._handleWsConnection(ws);
  const say = (msg) => ws.emit('message', JSON.stringify(msg));
  say({ type: 'hello', name, preferRole, hasMap: false, turnScaling: 1, nativeObserver: 2, viewerStream: 1, leadObserver: 1, guestHelperStatus: { helperState } });
  if (!preferRole) say({ type: 'set_ready', ready: true });
  return { ws, say, peerId: ws.sent.find((m) => m.type === 'welcome').peerId };
}

/** This PC as a guest, with its own SC2 folder, talking to a lobby state instead of a host. */
function makeGuest(t, state, { baseUrl = null, isRelay = false } = {}) {
  const sc2Root = tempDir(t);
  const sent = [];
  const daemon = Object.assign(Object.create(LocalAppDaemon.prototype), {
    configStore: { get: () => ({ sc2Root }) },
    guestLobbyState: state,
    guestRemoteBaseUrl: baseUrl,
    guestWs: { isRelay, readyState: 1, send: (m) => sent.push(JSON.parse(m)) },
    guestSyncedMapPath: null,
    guestSyncedModPath: null,
    _setMatchStatus() {},
  });
  return { daemon, sc2Root, sent };
}

const blocker = (host) => host.getLaunchReadiness().blocker;

test('hashes are cached by path, size and time', (t) => {
  const file = write(path.join(tempDir(t), 'a.SC2Map'), 'one');
  const when = new Date(1_700_000_000_000);
  fs.utimesSync(file, when, when);
  const reads = t.mock.method(fs, 'readFileSync');
  const first = hashFileSha256(file);
  assert.equal(hashFileSha256(file), first);
  assert.equal(reads.mock.callCount(), 1, 'read once');

  fs.writeFileSync(file, 'two');
  fs.utimesSync(file, new Date(1_700_000_005_000), new Date(1_700_000_005_000));
  const second = hashFileSha256(file);
  assert.notEqual(second, first, 'same size, other time');
  fs.writeFileSync(file, 'longer');
  fs.utimesSync(file, new Date(1_700_000_005_000), new Date(1_700_000_005_000));
  assert.notEqual(hashFileSha256(file), second, 'same time, other size');
});

test('the bundled map is the default, also next to maps that sort before it', (t) => {
  const repo = path.join(__dirname, '..');
  const bundled = pickDefaultMap(listMaps(null, repo));
  assert.equal(bundled.relativePath, 'At Eternitys Edge LE.SC2Map');
  // Everyone in a Global lobby needs the same bytes.
  assert.equal(hashFileSha256(bundled.fullPath), 'd340aff4e6cefd97');

  const project = tempDir(t);
  const sc2 = tempDir(t);
  assert.equal(pickDefaultMap(listMaps(sc2, project)), null);
  write(path.join(sc2, 'Maps', 'AcropolisLE.SC2Map'), 'own');
  assert.equal(pickDefaultMap(listMaps(sc2, project)).fileName, 'AcropolisLE.SC2Map', 'without it, the first one');
  const copy = write(path.join(project, 'maps', bundled.fileName), 'bundled');
  write(path.join(sc2, 'Maps', 'Ladder', bundled.fileName), 'same name');
  assert.equal(listMaps(sc2, project).length, 2);
  assert.equal(pickDefaultMap(listMaps(sc2, project)).fullPath, copy);
});

test('a file is found by content among all copies, also behind one with the same name', (t) => {
  const project = tempDir(t);
  const sc2 = tempDir(t);
  write(path.join(project, 'maps', 'A.SC2Map'), 'old!');
  const right = write(path.join(sc2, 'Maps', 'sub', 'a.sc2map'), 'new!');
  const renamed = write(path.join(sc2, 'Maps', 'Other name.SC2Map'), 'renamed');
  const files = listMapFiles(sc2, project);
  assert.equal(files.length, 3);
  assert.equal(listMaps(sc2, project).length, 2, 'the list to choose from still has one per name');

  const find = (file, extra) => findFileByHash(files, { fileName: 'A.SC2Map', sha256: hashFileSha256(file), ...extra });
  assert.deepEqual([find(right).status, find(right).file.fullPath], ['ok', right]);
  assert.equal(find(right, { size: 4 }).file.fullPath, right);
  assert.equal(find(renamed).file.fullPath, renamed);

  assert.deepEqual(findFileByHash(files, { fileName: 'A.SC2Map', sha256: 'f'.repeat(16) }), { status: 'different', file: null });
  assert.deepEqual(findFileByHash(files, { fileName: 'B.SC2Map', sha256: 'f'.repeat(16) }), { status: 'missing', file: null });
  assert.equal(findFileByHash(files, { fileName: 'A.SC2Map', sha256: '' }).status, 'different', 'a name alone is never enough');

  write(path.join(project, 'interfaces', 'UnitTestObs.SC2Interface'), 'x');
  write(path.join(sc2, 'Interfaces', 'UnitTestObs.SC2Interface'), 'y');
  assert.equal(listObserverInterfaceFiles(project, sc2).filter((f) => f.fileName === 'UnitTestObs.SC2Interface').length >= 2, true);
});

test('/map and /interface: served in LAN lobbies, 403 in Global ones', async (t) => {
  for (const [lanOnly, lobbyPort] of [[true, PORT], [false, PORT + 1]]) {
    const { host } = makeHost(t, { lanOnly, mod: true, lobbyPort });
    host.relayHost.start = () => {}; // no network
    const port = await host.start();
    for (const [url, text] of [['/map', 'the map'], ['/interface', 'the mod']]) {
      const resp = await fetch(`http://127.0.0.1:${port}${url}`);
      assert.equal(resp.status, lanOnly ? 200 : 403, url);
      const body = await resp.text();
      assert.equal(body === text, lanOnly, url);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/info`)).status, 200);
    assert.equal(host.getState().lanOnly, lanOnly);
  }
});

test('LAN guest: downloads from the host, then uses its own copy', async (t) => {
  const { host } = makeHost(t, { lanOnly: true, lobbyPort: PORT + 2 });
  const port = await host.start();
  const { daemon, sc2Root, sent } = makeGuest(t, host.getState(), { baseUrl: `http://127.0.0.1:${port}` });
  const fetches = t.mock.method(globalThis, 'fetch');
  const saved = await daemon._syncGuestMap(daemon.guestLobbyState.map);
  assert.equal(saved, path.join(sc2Root, 'Maps', 'SC2LAN', 'UnitTestMap.SC2Map'));
  assert.equal(fs.readFileSync(saved, 'utf8'), 'the map');
  assert.deepEqual(fetches.mock.calls.map((c) => c.arguments[0]), [`http://127.0.0.1:${port}/map`], 'only the host');
  await daemon._syncGuestMap(daemon.guestLobbyState.map);
  assert.equal(fetches.mock.callCount(), 1, 'no second download');
  assert.deepEqual(sent, [{ type: 'map_synced' }, { type: 'map_synced' }]);
});

test('Global guest: checks its own files, never downloads, and Check again finds a new file', async (t) => {
  const { host } = makeHost(t, { mod: true });
  const state = host.getState();
  const fetches = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });
  for (const isRelay of [false, true]) {
    const { daemon, sc2Root, sent } = makeGuest(t, state, { baseUrl: 'http://10.0.0.1:1', isRelay });
    const check = async () => {
      daemon.role = 'guest';
      await daemon._handleLobbyAction({ action: 'check_files' });
      return [sent.at(-1).map, sent.at(-1).mod];
    };
    daemon._syncGuestFiles();
    assert.deepEqual(sent, [{ type: 'files_checked', map: 'missing', mod: 'missing', mapSha256: state.map.sha256, modSha256: state.observerInterface.sha256 }]);
    await assert.rejects(daemon._guestMapPath(state.map), /UnitTestMap\.SC2Map is not on this PC/);

    write(path.join(sc2Root, 'Maps', 'UnitTestMap.SC2Map'), 'not it');
    write(path.join(sc2Root, 'Interfaces', 'UnitTestObs.SC2Interface'), 'not it');
    assert.deepEqual(await check(), ['different', 'different']);
    assert.equal(daemon.guestSyncedMapPath, null);

    write(path.join(sc2Root, 'Maps', 'x', 'UnitTestMap.SC2Map'), 'the map');
    const mod = write(path.join(sc2Root, 'Interfaces', 'Renamed.SC2Interface'), 'the mod');
    assert.deepEqual(await check(), ['ok', 'ok']);
    assert.equal(fs.readFileSync(await daemon._guestMapPath(state.map), 'utf8'), 'the map');
    assert.equal(daemon.guestSyncedModPath, mod, 'the viewer opens exactly this file');
    assert.ok(sent.every((m) => m.type === 'files_checked'));
  }
  assert.equal(fetches.mock.callCount(), 0);
});

test('readiness names the person and the file', (t) => {
  const { host, file } = makeHost(t, { mod: true });
  const alex = join(host, 'Alex');
  const sam = join(host, 'Sam', { preferRole: 'observer' });
  assert.equal(blocker(host), 'Waiting for Alex to sync map');
  alex.say({ type: 'files_checked', map: 'missing', mod: 'missing' });
  assert.equal(blocker(host), 'Alex is missing UnitTestMap.SC2Map');
  assert.deepEqual(host.getState().fileChecks[alex.peerId], { map: 'missing', mod: 'missing' });
  alex.say({ type: 'files_checked', map: 'different', mod: 'missing' });
  assert.equal(blocker(host), 'Alex has a different version of UnitTestMap.SC2Map');
  alex.say({ type: 'files_checked', map: 'nonsense' });
  assert.equal(blocker(host), 'Alex has a different version of UnitTestMap.SC2Map');

  // A player needs no observer mod, a viewer does.
  alex.say({ type: 'files_checked', map: 'ok', mod: 'missing' });
  sam.say({ type: 'files_checked', map: 'ok', mod: 'missing' });
  assert.equal(blocker(host), 'Sam is missing UnitTestObs.SC2Interface');
  assert.equal(host.getState().spectators[0].view.reason, "needs the host's version of UnitTestObs.SC2Interface");
  sam.say({ type: 'files_checked', map: 'ok', mod: 'different' });
  assert.equal(blocker(host), 'Sam has a different version of UnitTestObs.SC2Interface');
  assert.throws(() => host.prepareLaunch(), /Sam has a different version/);
  sam.say({ type: 'files_checked', map: 'ok', mod: 'ok' });
  assert.deepEqual(host.getLaunchReadiness(), { canLaunch: true, blocker: null });

  // Another map: an answer about the old one does not count. The same one again: no new answer needed.
  const oldSha = host.map.sha256;
  const next = file('Next.SC2Map', 'next');
  host.setMap(next);
  alex.say({ type: 'files_checked', map: 'ok', mod: 'ok', mapSha256: oldSha });
  assert.equal(host.slots[1].mapSynced, false);
  alex.say({ type: 'files_checked', map: 'ok', mod: 'ok', mapSha256: host.map.sha256 });
  assert.equal(host.slots[1].mapSynced, true);
  host.setMap(next);
  assert.equal(host.slots[1].mapSynced, true);
});

test('a player who becomes a spectator keeps the result for the observer mod', (t) => {
  for (const [lanOnly, msg] of [[false, { type: 'files_checked', map: 'ok', mod: 'ok' }], [true, { type: 'interface_synced' }]]) {
    const { host } = makeHost(t, { mod: true, lanOnly });
    const alex = join(host, 'Alex');
    alex.say(msg);
    host.assignPeerRole('host', alex.peerId, 'observer');
    assert.equal(host.spectators[0].modSynced, true);
  }
});

test('spectators who cannot watch live do not block the launch', (t) => {
  const { host } = makeHost(t, { mod: true });
  const alex = join(host, 'Alex');
  const sam = join(host, 'Sam', { preferRole: 'observer', helperState: 'blocked_sac' });
  alex.say({ type: 'files_checked', map: 'ok', mod: 'ok' });
  sam.say({ type: 'files_checked', map: 'missing', mod: 'different' });
  assert.equal(host.getState().spectators[0].view.mode, 'unavailable');
  assert.equal(host.getLaunchReadiness().canLaunch, true);
  // Nobody can watch, so the host's own mod does not matter either.
  host.observerInterface.sha256 = '';
  assert.equal(host.getLaunchReadiness().canLaunch, true);

  // Once they can, their files count.
  sam.say({ type: 'unlock_status', guestHelperStatus: { helperState: 'ok' } });
  assert.match(blocker(host), /Cannot read UnitTestObs\.SC2Interface/);
  host.recheckFiles();
  assert.equal(blocker(host), 'Sam is missing UnitTestMap.SC2Map');
});

test('a host file without a hash blocks the launch, whatever the guest says', (t) => {
  for (const lanOnly of [true, false]) {
    const { host } = makeHost(t, { lanOnly });
    const alex = join(host, 'Alex');
    const { fullPath } = host.map;
    fs.rmSync(fullPath);
    host.setMap(host.map);
    alex.say({ type: 'map_synced' });
    alex.say({ type: 'set_ready', ready: true });
    host.updateHostSlot({ ready: true });
    assert.equal(host.map.sha256, '');
    assert.equal(blocker(host), "Cannot read UnitTestMap.SC2Map on Host's PC");
    assert.throws(() => host.prepareLaunch(), /Cannot read/);
    if (!lanOnly) {
      const { daemon, sc2Root, sent } = makeGuest(t, host.getState());
      write(path.join(sc2Root, 'Maps', 'UnitTestMap.SC2Map'), 'the map');
      daemon._syncGuestFiles();
      assert.equal(sent[0].map, null, 'the guest does not trust the name either');
    }

    host.recheckFiles();
    assert.match(blocker(host), /Cannot read/);
    write(fullPath, 'the map');
    host.recheckFiles();
    host.updateHostSlot({ ready: true });
    assert.equal(blocker(host), 'Waiting for Alex to sync map', 'the earlier answer is void');
  }
});

test('nothing uploads files through the relay any more', (t) => {
  const { host } = makeHost(t, { mod: true, relayUrl: 'https://relay.test' });
  const fetches = t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  const alex = join(host, 'Alex');
  const before = alex.ws.sent.length;
  alex.say({ type: 'request_map_relay' });
  alex.say({ type: 'request_interface_relay' });
  assert.equal(alex.ws.sent.length, before, 'no answer');
  assert.equal(fetches.mock.callCount(), 0);

  const gone = /uploadMapToRelay|_relayUploadUrl|_relayMapUrlCache|(map|interface)_relay|_pendingRelay|\/blob\//;
  const root = path.join(__dirname, '..');
  for (const dir of ['src', 'public']) {
    for (const name of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(js|html)$/.test(name)) continue;
      assert.doesNotMatch(fs.readFileSync(path.join(root, dir, name), 'utf8'), gone, name);
    }
  }
});

test('the observer mod is applied from the exact file', (t) => {
  const home = tempDir(t);
  const docs = path.join(home, 'Documents', 'StarCraft II');
  fs.mkdirSync(docs, { recursive: true });
  t.mock.method(os, 'homedir', () => home);
  const saved = { ...process.env };
  t.after(() => { for (const k of ['USERPROFILE', 'OneDrive']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.USERPROFILE = home;
  delete process.env.OneDrive;
  assert.equal(detector.detectSC2DocsDir(), docs, 'never touch the real folder');
  const project = tempDir(t);
  write(path.join(project, 'interfaces', 'UnitTestObs.SC2Interface'), 'other');
  const exact = write(path.join(tempDir(t), 'Mine.SC2Interface'), 'the mod');
  detector.applyObserverInterface('UnitTestObs', project, exact, docs);
  assert.equal(fs.readFileSync(path.join(docs, 'Interfaces', 'Mine.SC2Interface'), 'utf8'), 'the mod');
  assert.match(fs.readFileSync(path.join(docs, 'Variables.txt'), 'utf8'), /observerinterface=Mine/);
});
