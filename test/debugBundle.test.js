'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDebugBundle, redact } = require('../src/debugBundle');
const { LocalAppDaemon } = require('../src/server');

const { version } = require('../package.json');

function get(port, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/debug-bundle', headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

test('bundle: the ends of the logs, without user name and public addresses', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-bundle-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const home = 'C:\\Users\\Jane.D';
  const unlockLogPath = path.join(dataDir, 'guest-unlock.log');
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  lines.push('join 203.0.113.7:7780 via 192.168.1.20 and 2a02:1234:5::9, SC2 5.0.17.98745');
  fs.writeFileSync(path.join(dataDir, 'server.log'), lines.join('\r\n'));
  fs.writeFileSync(unlockLogPath, `${JSON.stringify({ exe: `${home}\\x.exe`, exitCode: 0 })}\n`);

  const text = buildDebugBundle({ facts: [['App version', '1.2.3'], ['SC2 build', undefined]], dataDir, unlockLogPath, home });
  assert.match(text, /App version: 1\.2\.3\nSC2 build: unknown/);
  assert.match(text, /data\/server\.log, last 200 lines/);
  assert.equal(text.includes('line 100\n'), false);
  assert.equal(text.includes('line 101\n'), true);
  assert.match(text, /join <public IPv4>:7780 via 192\.168\.1\.20 and <public IPv6>, SC2 5\.0\.17\.98745/);
  assert.match(text, /\{"exe":"%USERPROFILE%\\\\x\.exe","exitCode":0\}/);
  assert.equal(text.includes('server.prev.log'), false, 'only if present');

  fs.writeFileSync(path.join(dataDir, 'server.prev.log'), 'the crash');
  fs.rmSync(path.join(dataDir, 'server.log'));
  const next = buildDebugBundle({ facts: [], dataDir, unlockLogPath, home });
  assert.match(next, /server\.log ---\n\(no such file\)/);
  assert.match(next, /server\.prev\.log.*\nthe crash/);
  assert.equal(redact('12:34:56 c:/users/jane.d/a', { home }), '12:34:56 %USERPROFILE%/a');
});

test('GET /api/debug-bundle: versions, SAC and connection; local page only, no network', async (t) => {
  const daemon = new LocalAppDaemon();
  daemon._broadcastUi = () => {};
  daemon.guestHelperStatus = { helperState: 'ok', sacState: 'on' };
  const server = http.createServer((req, res) => daemon._handleHttp(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const fetched = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });

  const idle = await get(port);
  assert.equal(idle.status, 200);
  assert.ok(idle.body.content.includes(`App version: ${version}\n`));
  assert.match(idle.body.content, /Smart App Control: on\n/);
  assert.match(idle.body.content, /SC2 build: \S+/);
  assert.match(idle.body.content, /SC2 settings folder: (separate|normal one, fallbackReason=(known-folder-override|missing|error))/);
  assert.match(idle.body.content, /Connection: not connected\nLast connection: none/);
  assert.match(idle.body.content, /Turn length: no launch in progress\n/);
  assert.match(idle.body.content, /--- data\/server\.log/);
  assert.match(idle.body.content, /--- data\/guest-unlock\.log/);

  daemon.role = 'guest';
  daemon.guestTunnel = { pathLabel: 'Relayed (TURN)', stop() {} };
  daemon._showTunnelStats({ path: 'Relayed (TURN)', pingMs: 50, recoveredPackets: 0 });
  assert.match((await get(port)).body.content, /Role: guest, joined directly\nConnection: Relayed \(TURN\)\n/);
  daemon.guestLobbyState = { turnInterval: { phase: 'verified', turnMs: 100, rttMs: 80, p90Ms: 84, policy: 'Smoother', basis: 'ping of 80 ms is above the 70 ms limit for 62 ms turns', reason: null, warning: null } };
  assert.match((await get(port)).body.content, /Turn length: 100 ms \(verified\), RTT 80 ms, p90 84 ms; host's choice: Smoother; ping of 80 ms is above the 70 ms limit for 62 ms turns\n/);
  daemon.guestTunnel = null;
  daemon._setConnectionPath(null);
  assert.match((await get(port)).body.content, /Connection: not connected\nLast connection: Relayed \(TURN\) at 20/);

  assert.equal((await get(port, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await get(port, { Host: `evil.test:${port}` })).status, 403);
  assert.equal(fetched.mock.callCount(), 0);
});
