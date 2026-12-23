'use strict';

const test = require('node:test');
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
  assert.equal(isPrivateOrNonPublicIp('86.100.12.199'), false);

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
  assert.equal(isValidIpv4('86.100.12.199'), true);
  assert.equal(isValidIpv4('999.1.1.1'), false);
  assert.equal(isValidIpv4('not-an-ip'), false);
  assert.equal(isValidPort(7780), true);
  assert.equal(isValidPort(0), false);
  assert.equal(isValidPort(70000), false);

  // Invalid beacons rejected
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '999.1.1.1', lobbyPort: 7780 }), null);
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '86.100.12.199', lobbyPort: 0 }), null);
  assert.equal(validateIncomingBeacon({ id: 'x'.repeat(40), hostIp: '86.100.12.199', lobbyPort: 7780 }), null);
  assert.equal(validateIncomingBeacon({ id: 'ok', hostIp: '86.100.12.199', lobbyPort: 7780, name: 'a'.repeat(100) }), null);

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
    hostIp: '86.100.12.199',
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
