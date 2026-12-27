'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { watchForReplay } = require('../src/sc2/viewerReplay');
const { LiveViewer } = require('../src/liveViewer');
const { makeReplay } = require('./helper/replayFixture');

function setup(t) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-viewer-replay-'));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  const docsDir = path.join(projectRoot, 'docs');
  const own = path.join(docsDir, 'Replays', 'Multiplayer');
  const sc2Saves = (name, data) => {
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, name), data);
  };
  const watch = (profile = { docsDir }) => watchForReplay({ projectRoot, mapName: 'Some Map', profile });
  const saved = () => (fs.existsSync(path.join(projectRoot, 'replays')) ? fs.readdirSync(path.join(projectRoot, 'replays')) : []);
  return { projectRoot, docsDir, own, sc2Saves, watch, saved };
}

test('a spectator\'s replay: the one SC2 saved for this match, once, and its own file stays', (t) => {
  const { own, sc2Saves, watch, saved } = setup(t);
  let collect = watch(); // SC2 has never saved one: there is no folder yet
  sc2Saves('Map.SC2Replay', makeReplay({ loops: 100 }));
  const first = collect();
  assert.match(path.basename(first), /^\d{4}-.*_Some_Map\.SC2Replay$/);
  assert.deepEqual(fs.readFileSync(first), makeReplay({ loops: 100 }));
  assert.equal(fs.existsSync(path.join(own, 'Map.SC2Replay')), true);
  assert.equal(collect(), null, 'not twice');

  // The next match: the old file is not taken for it, and the new one replaces nothing.
  collect = watch();
  assert.equal(collect(), null, 'SC2 saved nothing');
  assert.equal(saved().length, 1);
  sc2Saves('Map (2).SC2Replay', makeReplay({ loops: 200 }));
  const second = collect();
  assert.notEqual(second, first);
  assert.deepEqual([fs.readFileSync(first), fs.readFileSync(second)], [makeReplay({ loops: 100 }), makeReplay({ loops: 200 })]);

  // SC2 used an old name again.
  collect = watch();
  sc2Saves('Map.SC2Replay', makeReplay({ loops: 3000 }));
  assert.deepEqual(fs.readFileSync(collect()), makeReplay({ loops: 3000 }));
  assert.equal(saved().length, 3);
});

test('a spectator\'s replay: nothing that is damaged, empty, ambiguous or from Battle.net\'s folder', (t) => {
  const { sc2Saves, watch, saved } = setup(t);
  let collect = watch();
  sc2Saves('Cut.SC2Replay', makeReplay().subarray(0, 1500));
  assert.throws(collect, /incomplete|damaged|not a StarCraft/);

  collect = watch();
  sc2Saves('Empty.SC2Replay', makeReplay({ loops: 0 }));
  assert.throws(collect, /empty/);

  collect = watch();
  sc2Saves('One.SC2Replay', makeReplay({ loops: 10 }));
  sc2Saves('Two.SC2Replay', makeReplay({ loops: 20 }));
  sc2Saves('Notes.txt', 'x');
  assert.throws(collect, /more than one/);

  collect = watch({ docsDir: null, fallbackReason: 'known-folder-override' });
  sc2Saves('Three.SC2Replay', makeReplay({ loops: 30 }));
  assert.equal(collect(), null);
  assert.deepEqual(saved(), []);
});

test('viewer PC: looks for the replay between two SC2s, and collects it once each has gone', async () => {
  const steps = [];
  let resume = null;
  const createRunner = () => Object.assign(new EventEmitter(), {
    abortLaunch: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); steps.push('SC2 gone'); },
    launchMatch: async () => { steps.push('SC2 starts'); },
    watch: async () => { steps.push('SC2 starts'); },
  });
  const v = new LiveViewer({
    send() {}, onView() {}, onRunner() {}, createRunner, createResumeViewer: createRunner,
    prepareFiles: async () => { await v.closing; return {}; },
    watchForReplay: () => { steps.push('look'); return () => steps.push('collect'); },
  });
  const msg = (stream) => ({ type: 'observer_launch', stream, turnMs: 62, map: { name: 'M' }, slots: [], resume });
  await v.launch(msg(1));
  await v.launch(msg(2)); // a new match closes the old view
  assert.deepEqual(steps, ['look', 'SC2 starts', 'SC2 gone', 'collect', 'look', 'SC2 starts']);
  v.leave();
  await v.closing;
  assert.deepEqual(steps.splice(0).slice(-2), ['SC2 gone', 'collect']);
  resume = { loop: 500 };
  await v.launch(msg(3));
  v.leave();
  await v.closing;
  assert.deepEqual(steps, ['SC2 starts', 'SC2 gone'], 'SC2 saves no replay of a resumed match');
});

test('viewer PC: automatic replay saving switched off also means spectators, and a failure is told', () => {
  const { LocalAppDaemon } = require('../src/server');
  const told = [];
  let autoSaveReplay = false;
  let asked = 0;
  const app = { configStore: { get: () => ({ autoSaveReplay }) }, _broadcastUi: (m) => told.push(m.type), _getFullSnapshot: () => ({ type: 'snapshot' }) };
  const save = (result) => LocalAppDaemon.prototype._saveViewerReplay.call(app, () => { asked++; if (result instanceof Error) throw result; return result; });
  save('C:/x');
  assert.deepEqual([asked, told], [0, []]);
  autoSaveReplay = true;
  save('C:/x');
  save(null);
  save(new Error('damaged'));
  assert.deepEqual([asked, told], [3, ['snapshot', 'toast']]);
});
