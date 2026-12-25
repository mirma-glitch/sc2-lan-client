'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalAppDaemon } = require('../src/server');

const MIN = 60 * 1000;

test('Relayed guests ping every 15 s, direct guests every 2 s', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  for (const [isRelay, expected] of [[true, 1 + 4], [false, 1 + 30]]) {
    const ws = { isRelay, readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); } };
    const daemon = { guestWs: ws, guestPingTimer: null };
    LocalAppDaemon.prototype._startGuestLobbyPing.call(daemon, ws);
    assert.equal(ws.sent.length, 1, 'the first ping goes out at once');
    t.mock.timers.tick(MIN);
    assert.equal(ws.sent.length, expected);
    assert.ok(ws.sent.every((m) => m.type === 'lobby_ping'));
    clearInterval(daemon.guestPingTimer);
  }
});
