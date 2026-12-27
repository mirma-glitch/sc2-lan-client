'use strict';

const test = require('node:test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('node:assert/strict');
const {
  GlobalRelay,
  HEARTBEAT_INTERVAL_MS,
  LOBBY_TTL_MS,
  DISCOVER_REPLY_COOLDOWN_MS,
  isValidIpv4,
  isPrivateOrNonPublicIp,
  isValidPort,
  validateIncomingBeacon,
} = require('../src/net/globalRelay');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

test('GlobalRelay uses 30s heartbeat, 90s prune TTL, and 15s discover reply cooldown', () => {
  assert.equal(HEARTBEAT_INTERVAL_MS, 30000);
  assert.equal(LOBBY_TTL_MS, 90000);
  assert.equal(DISCOVER_REPLY_COOLDOWN_MS, 15000);
});

test('GlobalRelay._publish handles HTTP 429 + Retry-After backoff and emits publish_status', async () => {
  let fakeNow = 100000;
  let fetchCount = 0;
  const statuses = [];

  const relay = new GlobalRelay('test_channel', {
    nowFn: () => fakeNow,
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '12' : null) },
        };
      }
      return { ok: true, status: 200, headers: { get: () => null } };
    },
  });

  relay.on('publish_status', (st) => statuses.push(st));

  // 1st attempt -> HTTP 429 with Retry-After: 12
  const r1 = await relay._publish({ type: 'lobby_beacon', id: 'abc' }, { isBeacon: true });
  assert.equal(r1.publishOk, false);
  assert.equal(r1.statusCode, 429);
  assert.equal(r1.retryAfterSec, 12);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].publishOk, false);

  // During backoff window (+5s) -> skipped without calling fetch
  fakeNow += 5000;
  const r2 = await relay._publish({ type: 'lobby_beacon', id: 'abc' }, { isBeacon: true });
  assert.equal(r2.skippedBackoff, true);
  assert.equal(fetchCount, 1);

  // After backoff expires (+13s total) -> succeeds and emits publishOk: true
  fakeNow += 8000;
  const r3 = await relay._publish({ type: 'lobby_beacon', id: 'abc' }, { isBeacon: true });
  assert.equal(r3.publishOk, true);
  assert.equal(r3.statusCode, 200);
  assert.equal(fetchCount, 2);
  assert.equal(statuses.length, 2);
  assert.equal(statuses[1].publishOk, true);
});

test('GlobalRelay blocks private/link-local/loopback IPs in public mode unless relayMode is active', async () => {
  assert.equal(isPrivateOrNonPublicIp('10.0.0.5'), true);
  assert.equal(isPrivateOrNonPublicIp('172.16.0.1'), true);
  assert.equal(isPrivateOrNonPublicIp('172.31.255.254'), true);
  assert.equal(isPrivateOrNonPublicIp('172.32.0.1'), false);
  assert.equal(isPrivateOrNonPublicIp('192.168.1.50'), true);
  assert.equal(isPrivateOrNonPublicIp('169.254.10.20'), true);
  assert.equal(isPrivateOrNonPublicIp('127.0.0.1'), true);
  assert.equal(isPrivateOrNonPublicIp('203.0.113.10'), false);

  let fetchCalls = 0;
  const statuses = [];
  const relay = new GlobalRelay('test_channel', {
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, headers: { get: () => null } };
    },
  });
  relay.on('publish_status', (st) => statuses.push(st));

  // Private IP in public mode without relayMode -> refused!
  relay.getLobbySummaryFn = () => ({
    id: 'priv1',
    name: 'Private Test',
    hostIp: '192.168.1.50',
    lobbyPort: 7780,
    hostMode: 'public',
    relayMode: false,
  });
  const blocked = await relay._publishBeacon();
  assert.equal(blocked.publishOk, false);
  assert.equal(blocked.privateIpBlocked, true);
  assert.equal(fetchCalls, 0);

  // Same private IP when relayMode is true -> allowed!
  relay.getLobbySummaryFn = () => ({
    id: 'priv1',
    name: 'Relay Test',
    hostIp: '192.168.1.50',
    lobbyPort: 7780,
    hostMode: 'public',
    relayMode: true,
  });
  const allowed = await relay._publishBeacon();
  assert.equal(allowed.publishOk, true);
  assert.equal(fetchCalls, 1);
});

test('GlobalRelay validates incoming beacons strictly and ignores lobby_closed for unknown IDs', () => {
  assert.equal(isValidIpv4('203.0.113.10'), true);
  assert.equal(isValidIpv4('999.1.1.1'), false);
  assert.equal(isValidIpv4('not-an-ip'), false);
  assert.equal(isValidPort(7780), true);
  assert.equal(isValidPort(0), false);
  assert.equal(isValidPort(70000), false);

  // Invalid beacons rejected
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '999.1.1.1', lobbyPort: 7780 }), null);
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '203.0.113.10', lobbyPort: 0 }), null);
  assert.equal(validateIncomingBeacon({ id: 'x'.repeat(40), hostIp: '203.0.113.10', lobbyPort: 7780 }), null);
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '203.0.113.10', lobbyPort: 7780, name: 'a'.repeat(100) }), null);

  const relay = new GlobalRelay('test_channel');
  let updates = 0;
  relay.on('update', () => { updates += 1; });

  // lobby_closed for unknown ID must be ignored (no update emitted)
  relay._handleRelayMessage({ type: 'lobby_closed', id: 'nonexistent' });
  assert.equal(updates, 0);

  // Valid beacon accepted
  relay._handleRelayMessage({
    type: 'lobby_beacon',
    id: 'valid1',
    name: '1v1 Acropolis',
    hostName: 'ksk04',
    hostIp: '203.0.113.10',
    lobbyPort: 7780,
    mapName: 'Acropolis LE',
    playerCount: 1,
    maxPlayers: 2,
  });
  assert.equal(updates, 1);
  assert.equal(relay.getLobbies().length, 1);

  // lobby_closed for active ID removes it
  relay._handleRelayMessage({ type: 'lobby_closed', id: 'valid1' });
  assert.equal(updates, 2);
  assert.equal(relay.getLobbies().length, 0);
});

test('LAN-mode lobby is announced over UDP only; Global mode still uses directory, relay list and relay room', async (t) => {
  const { LocalAppDaemon } = require('../src/server');
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  const outside = []; // every HTTP request and WebSocket the app opens
  globalThis.fetch = async (url) => {
    outside.push(String(url));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) };
  };
  globalThis.WebSocket = class {
    constructor(url) { outside.push(String(url)); }
    addEventListener() {}
    close() {}
  };

  const daemon = new LocalAppDaemon();
  t.after(() => {
    daemon._leaveLobby();
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realWebSocket;
  });
  const config = {
    ...daemon.configStore.get(),
    sc2Root: __dirname, // no SC2 needed
    preferredIp: '127.0.0.1', // also keeps UPnP off
    customPublicIp: '8.8.8.8',
    relayUrl: 'https://relay.test',
    lobbyPort: PORT,
  };
  daemon.configStore.get = () => config;
  daemon.globalRelay.relayUrl = config.relayUrl;
  daemon.directory.directoryUrl = 'https://directory.test';
  daemon._broadcastUi = () => {};
  let beacon = null;
  let closedId = null;
  daemon.discovery.advertise = (fn) => { beacon = fn(); };
  daemon.discovery.stopAdvertising = (id) => { closedId = id; };
  const settle = () => new Promise((r) => setTimeout(r, 50));

  await daemon._hostLobby({ name: 'Private', hostMode: 'lan' });
  const lanId = daemon.lobbyHost.id;
  assert.equal(beacon.id, lanId);
  assert.equal(beacon.hostMode, 'lan');
  assert.equal(beacon.hostIp, '127.0.0.1');
  daemon._leaveLobby();
  await settle();
  assert.equal(closedId, lanId);
  assert.deepEqual(outside, [], 'nothing about a LAN lobby may leave the local network, even on closing');

  await daemon._hostLobby({ name: 'Open', hostMode: 'public' });
  const id = daemon.lobbyHost.id;
  await settle();
  assert.equal(beacon.id, id);
  assert.ok(outside.includes('https://directory.test/api/lobbies/announce'));
  assert.ok(outside.some((u) => u.startsWith('https://relay.test/')));
  assert.ok(outside.some((u) => u.startsWith(`wss://relay.test/ws/room/${id}`)));
});

test('joining a LAN-mode lobby never falls back to the relay', async () => {
  const { LocalAppDaemon } = require('../src/server');
  const daemon = new LocalAppDaemon();
  daemon._broadcastUi = () => {};
  const tried = [];
  daemon._connectGuestTransport = async (_create, _config, _timeout, ip) => {
    tried.push(ip);
    if (tried.length === 1) throw new Error('direct failed');
  };
  const lobby = { id: 'abc123', hostIp: '192.168.0.5', lobbyPort: 7780, hostMode: 'lan' };
  daemon.discovery.getLobbies = () => [lobby];
  const join = () => daemon._joinLobby({ hostIp: lobby.hostIp, lobbyPort: lobby.lobbyPort, lobbyId: lobby.id });

  await assert.rejects(join(), /direct failed/);
  assert.equal(tried.length, 1);

  tried.length = 0;
  lobby.hostMode = 'public';
  await join();
  assert.equal(tried.length, 2, 'Global lobbies keep the relay fallback');
});

/** A daemon as after start(), but without its servers. `outside`: every request to the internet. */
function startedDaemon(t, config) {
  const { LocalAppDaemon } = require('../src/server');
  const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  const outside = [];
  globalThis.fetch = async (url) => {
    outside.push(String(url));
    const body = String(url).includes('ipify') ? { ip: '8.8.4.4' } : { lobbies: [] };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor(url) { outside.push(url); } addEventListener() {} send() {} close() {} };
  const daemon = new LocalAppDaemon();
  let saved = { ...daemon.configStore.get(), sc2Root: __dirname, preferredIp: '127.0.0.1', customPublicIp: '', relayUrl: 'https://relay.test', lobbyPort: PORT, ...config };
  daemon.configStore.get = () => saved;
  daemon.configStore.update = (patch) => { saved = { ...saved, ...patch }; return saved; };
  daemon.globalRelay.relayUrl = 'https://relay.test';
  daemon.directory.directoryUrl = 'https://directory.test';
  daemon.discovery.advertise = () => {};
  daemon.discovery.stopAdvertising = () => {};
  daemon._broadcastUi = () => {};
  daemon._online = false;
  daemon._syncOnline();
  t.after(() => {
    daemon._leaveLobby();
    daemon.directory.stop();
    daemon.globalRelay.stop();
    Object.assign(globalThis, real);
  });
  return { daemon, outside, set: (patch) => { daemon.configStore.update(patch); daemon._syncOnline(); } };
}
const settled = () => new Promise((r) => setTimeout(r, 50));

test('LAN mode asks nothing of the internet, also while hosting and after leaving', async (t) => {
  const { daemon, outside } = startedDaemon(t, { hostMode: 'lan' });
  await daemon._hostLobby({ name: 'Home' });
  assert.equal(daemon.lobbyHost.lanOnly, true, 'the default mode counts if the request names none');
  daemon._leaveLobby();
  daemon.globalRelay.setRelayUrl('https://other.test');
  daemon.directory.setUrl('https://other-directory.test');
  await settled();
  assert.deepEqual(outside, []);
  assert.equal(daemon._getFullSnapshot().env.online, false);
});

test('Global games are read on request, for a hosted Global lobby, and in Global mode; then no more', async (t) => {
  const { daemon, outside, set } = startedDaemon(t, { hostMode: 'lan' });
  daemon._showGlobal = true;
  daemon._syncOnline();
  await settled();
  assert.ok(outside.includes('wss://relay.test/ws/directory') && outside.some((u) => u.includes('ipify')));
  assert.equal(daemon.publicIp, '8.8.4.4');
  daemon.globalRelay.lobbies.set('x', { id: 'x' });
  assert.equal(daemon._getMergedLobbies().length, 1);
  daemon._showGlobal = false;
  daemon._syncOnline();
  assert.equal(daemon._getMergedLobbies().length, 0, 'the old list is gone');

  daemon.publicIp = null;
  await daemon._hostLobby({ name: 'Open', hostMode: 'public' });
  assert.equal(daemon.lobbyHost.hostIp, '8.8.4.4', 'found before the lobby is listed');
  assert.equal(daemon._online, true);
  daemon._leaveLobby();
  assert.equal(daemon._online, false);
  await settled();
  outside.length = 0;
  await new Promise((r) => setTimeout(r, 3200)); // both lists are asked every 3 s, and lost connections opened again
  assert.deepEqual(outside, []);

  set({ hostMode: 'public' });
  assert.equal(daemon._online, true);
  set({ hostMode: 'lan' });
  assert.equal(daemon._online, false);
});

test('host mode: LAN for a new installation; a saved choice, and the old default of an old one, stay', (t) => {
  const { ConfigStore } = require('../src/store/config');
  const open = (saved) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-mode-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'data'));
    if (saved !== undefined) fs.writeFileSync(path.join(root, 'data', 'config.json'), saved);
    return { store: new ConfigStore(root), again: () => new ConfigStore(root).get().hostMode };
  };
  const mode = (saved) => open(saved).store.get().hostMode;
  assert.equal(mode(), 'lan');
  assert.equal(mode('{"hostMode":"public"}'), 'public');
  assert.equal(mode('{"hostMode":"lan"}'), 'lan');
  assert.equal(mode('{"playerName":"Old"}'), 'public');
  for (const unclear of ['{"hostMode":"x"}', 'not json', '{}']) assert.equal(mode(unclear), 'lan', unclear);
  const { store, again } = open();
  store.update({ playerName: 'New' });
  assert.equal(again(), 'lan', 'and it stays LAN after a restart');
  store.update({ hostMode: 'public' });
  assert.equal(again(), 'public');
});
