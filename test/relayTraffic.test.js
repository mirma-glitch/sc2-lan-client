'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LobbyHost } = require('../src/net/lobbyHost');
const { LocalAppDaemon } = require('../src/server');

const MIN = 60 * 1000;

/** A host with a real file as its map, and a fake relay that records uploads. */
function setup(t, respond = async () => ({ ok: true })) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    uploads.push(url);
    return respond(uploads.length);
  });
  const file = { name: 'Test', fileName: 'Test.SC2Map', fullPath: __filename };
  const host = new LobbyHost({
    name: 'T', hostName: 'Alice', hostIp: '127.0.0.1', relayUrl: 'https://relay.test',
    map: file, observerInterface: { ...file, fileName: 'Test.SC2Interface' },
  });
  const peer = () => ({ sent: [], send(m) { this.sent.push(m); } });
  return { host, uploads, peer };
}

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

test('An uploaded file is reused for 12 min, then uploaded again (the Worker deletes it after 15)', async (t) => {
  const { host, uploads, peer } = setup(t);
  const ask = async () => {
    const ws = peer();
    await host._handleMapRelayRequest(ws);
    return ws.sent[0].url;
  };
  const first = await ask();
  assert.ok(first);
  t.mock.timers.tick(12 * MIN - 1);
  assert.equal(await ask(), first);
  assert.equal(uploads.length, 1);

  t.mock.timers.tick(1);
  assert.notEqual(await ask(), first);
  assert.equal(uploads.length, 2);
});

test('Simultaneous requests share one upload per file', async (t) => {
  const { host, uploads, peer } = setup(t);
  host.publishLiveReplay(Buffer.from('replay'));

  for (const handler of ['_handleMapRelayRequest', '_handleInterfaceRelayRequest', '_handleLiveReplayRelayRequest']) {
    const before = uploads.length;
    const peers = [peer(), peer(), peer()];
    await Promise.all(peers.map((ws) => host[handler](ws)));
    assert.equal(uploads.length, before + 1, handler);
    assert.ok(peers[0].sent[0].url, handler);
    assert.ok(peers.every((ws) => ws.sent[0].url === peers[0].sent[0].url), handler);
  }
});

test('A failed upload reaches every waiting peer and is not cached', async (t) => {
  const { host, uploads, peer } = setup(t, async (n) => ({ ok: n > 1 }));
  const peers = [peer(), peer()];
  await Promise.all(peers.map((ws) => host._handleMapRelayRequest(ws)));
  assert.equal(uploads.length, 1);
  assert.ok(peers.every((ws) => ws.sent[0].error));

  const retry = peer();
  await host._handleMapRelayRequest(retry);
  assert.equal(uploads.length, 2);
  assert.ok(retry.sent[0].url);
});
