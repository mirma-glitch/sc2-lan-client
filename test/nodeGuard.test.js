'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compareVersions, isSupported, checkNode, REQUIRED, DOWNLOAD_URL } = require('../src/nodeGuard');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('versions compare as numbers, not as text', () => {
  const ordered = ['0.10.48', '9.11.2', '18.20.4', '20.15.0', '22.1.0', '22.2.0-rc.1', '22.2.0', '22.2.1', '22.10.0', '24.0.0', '100.0.0'];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      assert.equal(Math.sign(compareVersions(ordered[i], ordered[j])), Math.sign(i - j), `${ordered[i]} / ${ordered[j]}`);
    }
    assert.equal(isSupported(ordered[i]), i >= ordered.indexOf('22.2.0'), ordered[i]);
  }
  assert.equal(compareVersions('v22.2.0', '22.2.0'), 0);
  for (const bad of ['', '22', '22.2', 'x', undefined]) {
    assert.equal(isSupported(bad), false);
    assert.throws(() => compareVersions(bad, '22.2.0'), /not a version/);
  }
});

function check(answers, opts = {}) {
  const ran = [];
  const lines = [];
  const run = (file, args) => {
    const name = path.win32.basename(file);
    ran.push([name, ...args].join(' '));
    return answers[name];
  };
  const ok = checkNode({ version: '20.11.1', platform: 'win32', interactive: true, run, print: (l) => lines.push(l), ...opts });
  return { ok, ran, text: lines.join('\n') };
}

test('a new enough Node starts without a word', () => {
  assert.deepEqual(check({}, { version: REQUIRED }), { ok: true, ran: [], text: '' });
  assert.equal(checkNode(), true);
});

test('an old Node: both versions are shown, and winget runs only after a yes', () => {
  const yes = check({ 'where.exe': 0, 'choice.exe': 1, winget: 0 });
  assert.equal(yes.ok, false, 'the running Node is still the old one');
  assert.equal(yes.ran.at(-1), 'winget install -e --id OpenJS.NodeJS.LTS');
  assert.match(yes.text, /20\.11\.1[\s\S]*22\.2\.0[\s\S]*was updated.*start SC2 LAN Client again/);

  for (const answer of [2, 0, 255, null]) { // no, Ctrl+C, error, no choice.exe
    const no = check({ 'where.exe': 0, 'choice.exe': answer });
    assert.ok(!no.ran.some((r) => r.startsWith('winget')));
    assert.ok(no.text.includes(DOWNLOAD_URL));
  }
});

test('an old Node: the download link if winget is missing, fails, or nobody can answer', () => {
  const missing = check({ 'where.exe': 1 });
  assert.deepEqual([missing.ok, missing.ran.length], [false, 1]);
  const failed = check({ 'where.exe': 0, 'choice.exe': 1, winget: 5 });
  assert.match(failed.text, /did not finish/);
  assert.doesNotMatch(failed.text, /was updated/);
  const hidden = check({}, { interactive: false });
  const linux = check({}, { platform: 'linux' });
  assert.deepEqual([hidden.ran, linux.ran], [[], []]);
  for (const r of [missing, failed, hidden, linux]) assert.ok(r.text.includes(DOWNLOAD_URL));
});

test('the guard comes first everywhere, and stays readable for old Node versions', () => {
  assert.equal(JSON.parse(read('package.json')).engines.node, `>=${REQUIRED}`);
  for (const name of ['src/server.js', 'scripts/launch.js']) {
    assert.match(read(name).split('\n').find((l) => l.includes('require(')), /nodeGuard/, name);
  }
  const bat = read('Launch-SC2-LAN.bat');
  assert.ok(bat.indexOf('node src\\nodeGuard.js') > 0 && bat.indexOf('node src\\nodeGuard.js') < bat.indexOf('node scripts\\launch.js'));
  assert.doesNotMatch(read('src/nodeGuard.js').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, ''), /=>|`|\b(let|const|class|async)\b|\?\.|\?\?|\.\.\./);
});
