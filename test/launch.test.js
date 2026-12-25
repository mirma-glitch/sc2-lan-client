'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { probePort, rotateLog, prepare, waitForApp, announceWindow } = require('../scripts/launch');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function tempLog(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'data', 'server.log');
}

test('probePort tells the running app from a free port, another program and a silent one', async (t) => {
  assert.equal(await probePort(await serve(t, (req, res) => res.end(PAGE))), 'app');
  assert.equal(await probePort(await serve(t, (req, res) => res.end('hello'))), 'other');
  assert.equal(await probePort(await serve(t, () => {}), 100), 'other');
  assert.equal(await probePort(await freePort()), 'free');
});

test('rotateLog creates data/, and keeps exactly one previous log', (t) => {
  const log = tempLog(t);
  assert.equal(rotateLog(log), true, 'first launch: no folder and no log yet');
  for (const run of ['first', 'second']) {
    fs.writeFileSync(log, run);
    assert.equal(rotateLog(log), true);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.readFileSync(log.replace('.log', '.prev.log'), 'utf8'), run);
  }
});

test('prepare: a running app is reused and its log is not touched', async (t) => {
  const log = tempLog(t);
  rotateLog(log);
  fs.writeFileSync(log, 'live');
  const port = await serve(t, (req, res) => res.end(PAGE));
  assert.equal(await prepare({ port, logPath: log, announce: async () => true }), 'running');
  assert.equal(fs.readFileSync(log, 'utf8'), 'live');
});

test('prepare: a free port starts, a foreign program is reported', async (t) => {
  assert.equal(await prepare({ port: await freePort(), logPath: tempLog(t) }), 'start');
  const port = await serve(t, (req, res) => res.end('hello'));
  assert.equal(await prepare({ port, logPath: tempLog(t), limitMs: 0 }), 'port-busy');
});

test('prepare: an app that refuses the window is quitting, so it is not reused', async (t) => {
  const port = await serve(t, (req, res) => {
    if (req.method === 'POST') res.writeHead(503);
    res.end(PAGE);
  });
  assert.equal(await announceWindow(port), false);
  assert.equal(await prepare({ port, logPath: tempLog(t), limitMs: 0, announce: async () => false }), 'port-busy');
});

test('prepare: waits for an app that is shutting down, then starts', async (t) => {
  const server = http.createServer((req, res) => { res.writeHead(503); res.end('{}'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  let closed = false;
  setTimeout(() => { closed = true; server.closeAllConnections(); server.close(); }, 400);
  t.after(() => server.close());
  assert.equal(await prepare({ port, logPath: tempLog(t), limitMs: 5000 }), 'start');
  assert.equal(closed, true);
});

test('waitForApp: true once the UI answers, false early on a fatal startup error', async (t) => {
  assert.equal(await waitForApp({ port: await serve(t, (req, res) => res.end(PAGE)), logPath: null }), true);
  const log = tempLog(t);
  rotateLog(log);
  fs.writeFileSync(log, '[SC2 LAN Client] Fatal startup error: EADDRINUSE');
  const started = Date.now();
  assert.equal(await waitForApp({ port: await freePort(), logPath: log, limitMs: 20000 }), false);
  assert.ok(Date.now() - started < 5000);
});
