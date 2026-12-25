'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const detector = require('../src/sc2/detector');
const { getProfile, importBattleNetSettings, prepareProfile } = require('../src/sc2/settingsProfile');
const { SC2MatchRunner } = require('../src/sc2/launcher');

const DOCUMENTS = '%USERPROFILE%\\Documents';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, text, changed) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (changed) fs.utimesSync(file, changed, changed);
}

const read = (file) => fs.readFileSync(file, 'utf8');

/** Every file below `dir` with its content and time. */
function contents(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
    const file = path.join(e.parentPath, e.name);
    return [path.relative(dir, file), read(file), fs.statSync(file).mtimeMs];
  }).sort();
}

/** A temporary home and project; the real Documents folder is never used. */
function setup(t, { battleNet = true } = {}) {
  const home = tempDir(t);
  const project = tempDir(t);
  t.mock.method(os, 'homedir', () => home);
  const source = path.join(home, 'Documents', 'StarCraft II');
  if (battleNet) {
    write(path.join(source, 'Variables.txt'), 'width=1920\r\nhotkeyprofile=Old\r\nLastAccountName=me@example.com\r\nMusicHeard=1\r\n');
    write(path.join(source, 'Hotkeys', 'Old.SC2Hotkeys'), 'old');
    write(path.join(source, 'Hotkeys', 'Main.SC2Hotkeys'), 'root main');
    write(path.join(source, 'Hotkeys', 'notes.txt'), 'x');
    write(path.join(source, 'Accounts', '111', 'Variables.txt'), 'mastervolume=0.9\r\nhotkeyprofile=Other\r\n', new Date(2024, 1, 1));
    write(path.join(source, 'Accounts', '111', 'Hotkeys', 'Other.SC2Hotkeys'), 'other');
    write(path.join(source, 'Accounts', '222', 'Variables.txt'), '\uFEFFmastervolume=0.4\r\nHotkeyProfile=Main\r\n', new Date(2025, 1, 1));
    write(path.join(source, 'Accounts', '222', 'Hotkeys', 'Main.SC2Hotkeys'), 'account main');
  }
  const { docsDir } = getProfile(project, DOCUMENTS);
  return { home, project, source, docsDir, variables: path.join(docsDir, 'Variables.txt'), hotkeys: path.join(docsDir, 'Hotkeys') };
}

test('first run copies graphics, the latest account and all hotkeys, and only reads the originals', (t) => {
  const s = setup(t);
  const before = contents(s.source);
  const result = prepareProfile(s.project, DOCUMENTS);
  assert.deepEqual([result.status, result.hotkeys, result.docsDir], ['imported', 3, s.docsDir]);
  assert.deepEqual(read(s.variables).split('\r\n').sort(), ['', 'HotkeyProfile=Main', 'MusicHeard=1', 'mastervolume=0.4', 'width=1920']);
  assert.deepEqual(fs.readdirSync(s.hotkeys).sort(), ['Main.SC2Hotkeys', 'Old.SC2Hotkeys', 'Other.SC2Hotkeys']);
  assert.equal(read(path.join(s.hotkeys, 'Main.SC2Hotkeys')), 'account main');
  assert.deepEqual(contents(s.source), before);
});

test('second run keeps the changes made in the LAN client; only a manual import replaces them', (t) => {
  const s = setup(t);
  prepareProfile(s.project, DOCUMENTS);
  write(s.variables, 'width=800\r\n');
  write(path.join(s.hotkeys, 'Main.SC2Hotkeys'), 'edited');
  write(path.join(s.source, 'Variables.txt'), 'width=2560\r\n');

  assert.equal(prepareProfile(s.project, DOCUMENTS).status, 'kept');
  assert.equal(read(s.variables), 'width=800\r\n');
  assert.equal(read(path.join(s.hotkeys, 'Main.SC2Hotkeys')), 'edited');

  assert.equal(importBattleNetSettings(s.project, DOCUMENTS).status, 'imported');
  assert.match(read(s.variables), /^width=2560\r$/m);
  assert.equal(read(path.join(s.hotkeys, 'Main.SC2Hotkeys')), 'account main');
});

test('without Battle.net settings the launch goes on, and a failed manual import changes nothing', (t) => {
  const s = setup(t, { battleNet: false });
  const result = prepareProfile(s.project, DOCUMENTS);
  assert.deepEqual([result.status, result.docsDir], ['not_found', s.docsDir]);
  assert.equal(fs.existsSync(s.variables), false);

  write(s.variables, 'width=800\r\n'); // SC2 writes its own
  assert.equal(importBattleNetSettings(s.project, DOCUMENTS).status, 'not_found');
  assert.equal(prepareProfile(s.project, DOCUMENTS).status, 'kept');
  assert.equal(read(s.variables), 'width=800\r\n');
});

test('an unreadable source does not block the launch', (t) => {
  const s = setup(t, { battleNet: false });
  fs.mkdirSync(path.join(s.source, 'Variables.txt'), { recursive: true }); // a folder: reading it fails
  const result = prepareProfile(s.project, DOCUMENTS);
  assert.deepEqual([result.status, result.docsDir], ['failed', s.docsDir]);
  assert.ok(result.error);
});

test('Documents elsewhere: below the user profile it works, a fixed path keeps the normal folder', (t) => {
  const s = setup(t);
  write(path.join(s.home, 'OneDrive', 'Dokumente', 'StarCraft II', 'Variables.txt'), 'width=1111\r\n');
  const moved = prepareProfile(s.project, '%USERPROFILE%\\OneDrive\\Dokumente');
  assert.equal(moved.docsDir, path.join(moved.home, 'OneDrive', 'Dokumente', 'StarCraft II'));
  assert.equal(read(path.join(moved.docsDir, 'Variables.txt')), 'width=1111\r\n');

  for (const setting of ['D:\\Documents', null]) {
    const fixed = prepareProfile(s.project, setting);
    assert.deepEqual([fixed.status, fixed.home, fixed.docsDir], ['unavailable', null, null]);
  }
});

test('launcher: SC2 gets the profile, its LAN flags and the chosen hotkeys; Battle.net gets nothing', (t) => {
  const s = setup(t);
  write(path.join(s.project, 'hotkeys', 'Lan.SC2Hotkeys'), 'lan', new Date(2024, 1, 1));
  const before = contents(s.source);
  const runner = new SC2MatchRunner({ sc2Root: 'x', projectRoot: s.project, config: { hotkeyProfile: 'Lan', displayMode: 0, windowWidth: 1600, windowHeight: 900 } });
  const flags = runner._launchArgs(5001);

  const launch = () => {
    const env = runner._prepareSettings(prepareProfile(s.project, DOCUMENTS));
    runner._applyHotkeys();
    return env;
  };
  const env = launch();
  assert.equal(env.USERPROFILE, path.join(s.project, 'data', 'sc2-profile'));
  assert.equal(env.PATH, process.env.PATH);
  assert.notEqual(process.env.USERPROFILE, env.USERPROFILE);
  assert.deepEqual(runner._launchArgs(5001), flags);
  assert.deepEqual(flags, ['-listen', '127.0.0.1', '-port', '5001', '-displayMode', '0', '-windowwidth', '1600', '-windowheight', '900']);

  assert.match(read(s.variables), /^hotkeyprofile=Lan\r$/im);
  assert.equal(read(s.variables).match(/^hotkeyprofile=/gim).length, 1);
  assert.match(read(s.variables), /^mastervolume=0\.4\r$/m);

  write(path.join(s.hotkeys, 'Lan.SC2Hotkeys'), 'edited in SC2');
  launch();
  assert.equal(read(path.join(s.hotkeys, 'Lan.SC2Hotkeys')), 'edited in SC2');

  detector.applyObserverInterface('Obs', s.project, '', runner._gameDocsDir);
  assert.match(read(s.variables), /^observerinterface=Obs\r$/m);
  assert.deepEqual(contents(s.source), before);

  const normal = runner._prepareSettings(prepareProfile(s.project, 'D:\\Documents'));
  assert.equal(normal, process.env);
  assert.equal(runner._gameDocsDir, null);
});
