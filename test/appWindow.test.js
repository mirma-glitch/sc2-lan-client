'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { AppWindow, profileDirFor } = require('../src/appWindow');

const until = async (check) => {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A window whose browser process exists only in `os`. */
function fake(t) {
  const os = { pid: null, asked: [], closed: 0, finds: 0 };
  const win = new AppWindow({
    profileDir: 'P',
    pollMs: 5,
    find: async () => { os.finds++; return os.pid; },
    alive: (pid) => pid === os.pid,
    ask: async (pid) => { os.asked.push(pid); os.pid = null; },
    onClosed: () => { os.closed++; },
  });
  t.after(() => win._forget());
  return { os, win };
}

test('each port has its own profile inside data/', () => {
  const data = path.join(__dirname, '..', 'data');
  assert.equal(profileDirFor(7777), path.join(data, 'browser-profile'));
  assert.equal(profileDirFor(7799), path.join(data, 'browser-profile-7799'));
});

test('waits for the window to appear, then reports once that the user closed it', async (t) => {
  const { os, win } = fake(t);
  const search = win.expect();
  assert.equal(win.open, true, 'announced counts as open');
  await until(() => os.finds > 2);
  os.pid = 41;
  await search;
  assert.equal(win.pid, 41);
  os.pid = null;
  await until(() => os.closed);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(os.closed, 1);
  assert.equal(win.open, false);
});

test('gives up when no window appears, and does not report a close', async (t) => {
  const { os, win } = fake(t);
  await win.expect(20);
  assert.equal(win.open, false);
  assert.equal(os.closed, 0);
});

test('close asks the tracked process only, waits for it, and is not reported as the user closing it', async (t) => {
  const { os, win } = fake(t);
  await win.close();
  assert.deepEqual(os.asked, [], 'no window tracked: no process is touched');

  const second = fake(t);
  second.os.pid = 42;
  await second.win.expect();
  await second.win.close();
  assert.deepEqual(second.os.asked, [42]);
  assert.equal(second.os.closed, 0);
});

test('close leaves a window alone that closes by itself', async (t) => {
  const { os, win } = fake(t);
  os.pid = 43;
  await win.expect();
  setTimeout(() => { os.pid = null; }, 50);
  await win.close();
  assert.deepEqual(os.asked, []);
});
