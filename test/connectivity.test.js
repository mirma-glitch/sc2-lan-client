'use strict';

const dgram = require('dgram');
const test = require('node:test');
const assert = require('node:assert/strict');
const { SC2Tunnel, isPublicIpv6 } = require('../src/net/sc2Tunnel');
const { connectTurn } = require('../src/net/turnClient');
const { RelayLobbyHost, RelayLobbyClient } = require('../src/net/relayLobby');
const { PortMapper, isPublicIpv4, parseDefaultRoute, natPmpRouter } = require('../src/net/portMapper');
const { FakeTurn, PSK_TLS, until } = require('./helper/fakeTurn');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const L = '127.0.0.1';

/**
 * Two tunnels on this PC with a fake STUN and TURN server; nothing leaves loopback. `blocked` lists
 * the ways a side cannot send: 'v4', 'v6' (direct) and 'udp' (everything but TURN over TLS).
 */
async function pair(t, { blocked = {}, options = {}, credentials = {} } = {}) {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const server = await new FakeTurn().start();
  t.after(() => server.stop());
  const ends = { host: null, guest: null };
  const asked = [];
  const signals = [];
  const stats = { host: [], guest: [] };
  const got = { host: [], guest: [] };
  const game = { host: [], guest: [] };
  const down = { host: new Set(blocked.host), guest: new Set(blocked.guest) };
  const isRelayPort = (port) => [...server.allocations].some((a) => a.relay.address().port === port);
  const make = (role, other) => {
    const tun = new SC2Tunnel({
      role,
      wanUdpPort: 0,
      onStream: (b) => got[role].push(b),
      onStats: (s) => stats[role].push(s),
      stun: async (socket) => (down[role].has('udp') ? null : { ip: L, port: socket.address().port }),
      sendControl: (m) => {
        signals.push({ from: role, ...m });
        if (m.type !== 'tunnel_candidates') setImmediate(() => ends[other].handleMessage(m)); // this PC's real addresses stay out of it
      },
      getTurn: async () => {
        asked.push(role);
        return {
          iceServers: [{ urls: [server.udpUrl, server.tlsUrl] }], username: 'user', credential: 'pass', expiresAt: Date.now() + 3600e3, ...credentials[role],
        };
      },
      openTurn: (o) => connectTurn({ ...o, iceServers: [{ urls: down[role].has('udp') ? [server.tlsUrl] : [server.udpUrl] }], tlsOptions: PSK_TLS }),
      directTimeoutMs: 600,
      turnHostWaitMs: 1000,
      ...options,
    });
    const send = tun._sendWan.bind(tun);
    tun._sendWan = (pkt, peer) => {
      const way = !peer ? null : peer.via === 'turn' ? 'turn' : isRelayPort(peer.port) ? 'relay' : peer.via === 'v6' ? 'v6' : 'v4';
      if (way !== 'turn' && (down[role].has('udp') || down[role].has(way))) return;
      send(pkt, peer);
    };
    tun.localUdp = { send: (b, at, n) => game[role].push(b.subarray(at, at + n).toString()), close() {} }; // stands for SC2
    ends[role] = tun;
    t.after(() => tun.stop());
  };
  make('host', 'guest');
  make('guest', 'host');
  await Promise.all([ends.host.start(), ends.guest.start()]);
  const allowV6 = () => {
    for (const [a, b] of [['host', 'guest'], ['guest', 'host']]) {
      ends[a].candidates = [{ address: '::1', port: ends[b].wanUdp6.address().port, via: 'v6' }];
    }
  };
  const connected = (ms = 6000) => until(() => ends.host.directUdpReady && ends.guest.directUdpReady, 'connected', ms);
  /** 100 game packets and 100 stream messages each way arrive once, in order. */
  const exchange = async (between = async () => {}) => {
    for (const x of [got, game]) { x.host.length = 0; x.guest.length = 0; }
    for (let i = 0; i < 100; i++) {
      for (const e of Object.values(ends)) { e.sendLocalUdp(Buffer.from(`g${i}`)); e.sendStream(Buffer.from(`${i},`)); }
      if (i % 10 === 0) await tick(5);
      if (i === 50) await between();
    }
    const numbers = Array.from({ length: 100 }, (_, i) => i);
    const stream = numbers.map((i) => `${i},`).join('');
    await until(() => ['host', 'guest'].every((r) => Buffer.concat(got[r]).length >= stream.length && game[r].length >= 100), 'everything arrived');
    await tick(100);
    for (const r of ['host', 'guest']) {
      assert.equal(Buffer.concat(got[r]).toString(), stream);
      assert.deepEqual(game[r], numbers.map((i) => `g${i}`));
    }
  };
  return { ...ends, server, asked, signals, stats, down, allowV6, connected, exchange, log, warn };
}

const labels = (p) => [p.host.pathLabel, p.guest.pathLabel];

// --- Direct ---

test('direct works: TURN is never asked for, not even after the time limit', async (t) => {
  const p = await pair(t);
  await p.connected();
  assert.deepEqual(labels(p), ['Direct IPv4', 'Direct IPv4']);
  await p.exchange();
  await tick(1900); // both time limits have passed
  assert.deepEqual([p.asked, p.server.log], [[], []]);
  assert.equal(p.signals.some((m) => m.type === 'tunnel_relay'), false);
  assert.equal(p.guest.turn, null);
});

test('IPv6 connects where IPv4 cannot, without TURN', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] } });
  p.allowV6();
  await p.connected();
  assert.deepEqual(labels(p), ['Direct IPv6', 'Direct IPv6']);
  await p.exchange();
  await tick(1700);
  assert.deepEqual(p.asked, []);
  assert.ok(p.stats.host.every((s) => s.mode === 'direct_udp_fec' && s.path === 'Direct IPv6'));
});

test('IPv4 and IPv6 race: the first path stays, and packets over both arrive once', async (t) => {
  const p = await pair(t);
  p.allowV6();
  await p.connected();
  await tick(300);
  const first = labels(p);
  const { host, guest } = p;
  // Every packet also takes the other way.
  for (const [mine, other] of [[host, guest], [guest, host]]) {
    const send = mine._sendWan.bind(mine);
    const v4 = { address: L, port: other.wanUdp.address().port };
    const v6 = { address: '::1', port: other.wanUdp6.address().port, via: 'v6' };
    mine._sendWan = (pkt) => { send(pkt, v6); send(pkt, v4); };
  }
  await p.exchange();
  assert.deepEqual(labels(p), first, 'no flapping');
});

test('a path that goes silent gives way to the other family', async (t) => {
  const p = await pair(t);
  await p.connected();
  p.allowV6();
  await p.exchange(async () => {
    p.down.host.add('v4');
    p.down.guest.add('v4');
    await until(() => labels(p).every((l) => l === 'Direct IPv6'), 'switched', 12000);
  });
  assert.deepEqual(p.asked, []);
});

test('a NAT with a new port for every destination: the punch fan finds it', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] }, options: { directTimeoutMs: 20000 } });
  const { host, guest } = p;
  // The guest's NAT counts its ports up and lets in only answers. The host's lets in only answers too.
  const mapped = new Map();
  const inner = new Map(); // socket -> number
  const opened = new Set(); // host: ports it has sent to
  let next = 41000 + Math.floor(Math.random() * 8000);
  const deliver = guest._receive.bind(guest);
  guest._receive = () => {}; // its sockets are reachable only through the NAT
  const map = (sock, port) => {
    if (sock && !inner.has(sock)) inner.set(sock, inner.size);
    const id = `${sock ? inner.get(sock) : 'main'}>${port}`;
    if (!mapped.has(id)) {
      const outer = dgram.createSocket('udp4');
      const entry = { outer, port: next++ };
      outer.on('error', () => {});
      outer.on('message', (m, from) => { if (from.port === port) deliver(m, { address: L, port, via: 'v4', sock }); });
      outer.bind(entry.port, L);
      t.after(() => outer.close());
      mapped.set(id, entry);
    }
    return mapped.get(id);
  };
  host._sendWan = (pkt, peer) => { if (peer) { opened.add(peer.port); host.wanUdp.send(pkt, peer.port, L); } };
  guest._sendWan = (pkt, peer) => { if (peer) map(peer.sock, peer.port).outer.send(pkt, peer.port, L); };
  const receive = host._receive.bind(host);
  host._receive = (pkt, from) => { if (opened.has(from.port)) receive(pkt, from); };
  await tick(50); // the real addresses have been exchanged
  host.stunPeer = { address: L, port: map(null, 1).port }; // what STUN saw: right address, wrong port
  await tick(1000);
  assert.equal(host.directUdpReady || guest.directUdpReady, false, 'one port is not enough');
  await p.connected(9000);
  assert.deepEqual(labels(p), ['Direct IPv4', 'Direct IPv4']);
  await p.exchange();
  assert.deepEqual(p.asked, []);
});

// --- TURN ---

test('direct fails: the guest alone gets a relay, after the time limit, and both show it', async (t) => {
  const from = Date.now();
  const p = await pair(t, { blocked: { host: ['v4', 'v6'], guest: ['v4', 'v6'] } });
  await until(() => p.asked.length, 'asked');
  assert.ok(Date.now() - from >= 590, 'not before');
  await p.connected();
  assert.deepEqual(labels(p), ['Relayed (TURN)', 'Relayed (TURN)']);
  await p.exchange();
  assert.ok(p.server.viaChannel > 100, 'with the short header');
  await tick(1200);
  assert.deepEqual([p.asked, p.server.allocations.size], [['guest'], 1]);
  assert.ok(p.stats.host.some((s) => s.mode === 'turn_fec' && s.path === 'Relayed (TURN)'));
  assert.ok((await p.guest.measureRtt({ intervalMs: 10 })).length >= 6);
  p.guest.stop();
  await until(() => p.server.allocations.size === 0, 'released');
});

test('UDP blocked on one PC: it asks at once and relays over TLS', async (t) => {
  for (const role of ['host', 'guest']) {
    const p = await pair(t, { blocked: { [role]: ['udp'] }, options: { directTimeoutMs: 30000 } });
    await p.connected(3000);
    assert.deepEqual([p.asked, labels(p)], [[role], ['Relayed (TURN)', 'Relayed (TURN)']]);
    assert.equal(p[role].turn.server.secure, true);
    await p.exchange();
    p.host.stop();
    p.guest.stop();
    t.mock.restoreAll();
  }
});

test('UDP blocked on both PCs: two relays talk to each other', async (t) => {
  const p = await pair(t, { blocked: { host: ['udp'], guest: ['udp'] } });
  await p.connected();
  assert.deepEqual([p.asked.sort(), labels(p)], [['guest', 'host'], ['Relayed (TURN)', 'Relayed (TURN)']]);
  await p.exchange();
});

test('the guest gets no credentials: the host tries', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] }, credentials: { guest: { username: null, error: 'the relay refused (rate_limited)' } } });
  await p.connected();
  assert.deepEqual([p.guest.turn, Boolean(p.host.turn)], [null, true]);
  assert.match(p.warn.mock.calls[0].arguments[0], /rate_limited/);
  await p.exchange();
});

test('daily_limit is not asked again and stays the logged reason; other refusals are retried', async (t) => {
  const refused = (reason) => ({ username: null, error: `the relay refused (${reason})`, reason });
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] }, credentials: { guest: refused('daily_limit'), host: refused('rate_limited') } });
  const asked = (role) => p.asked.filter((r) => r === role).length;
  // The guest asks first, so its retry would come before the host's.
  await until(() => asked('host') === 2, 'the host asks again', 8000);
  assert.equal(asked('guest'), 1);
  const warnings = p.warn.mock.calls.map((c) => c.arguments[0]);
  assert.equal(warnings.filter((w) => /No TURN relay: .*daily_limit/.test(w)).length, 1);
});

test('a direct path that opens later replaces the relay, and not the other way round', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] } });
  await p.connected();
  assert.deepEqual(labels(p), ['Relayed (TURN)', 'Relayed (TURN)']);
  await p.exchange(async () => {
    p.down.host.clear();
    p.down.guest.clear();
    await until(() => labels(p).every((l) => l === 'Direct IPv4'), 'upgraded', 9000);
  });
  await tick(3500); // hellos through the relay go on, as a spare
  assert.deepEqual(labels(p), ['Direct IPv4', 'Direct IPv4']);
});

test('before its credentials run out, a relay is replaced without losing anything', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['v4'] }, credentials: { guest: { expiresAt: Date.now() + 5 * 60e3 + 2500 } } });
  await p.connected();
  const old = p.guest.turn;
  await p.exchange(async () => {
    await until(() => p.guest.remoteUdpPeer.turn !== old && p.host.remoteUdpPeer.port !== old.relayed.port, 'both moved', 9000);
  });
  assert.deepEqual([old.retired, labels(p)], [true, ['Relayed (TURN)', 'Relayed (TURN)']]);
});

test('a relay that breaks is replaced', async (t) => {
  const p = await pair(t, { blocked: { host: ['v4'], guest: ['udp'] } });
  await p.connected();
  const old = p.guest.turn;
  for (const c of p.server.conns) c.destroy();
  await until(() => p.guest.turn && p.guest.turn !== old && p.guest.remoteUdpPeer.turn === p.guest.turn, 'a new one', 9000);
  await p.exchange();
});

test('addresses from the other PC are checked', () => {
  const tun = new SC2Tunnel({ role: 'guest', onStream: () => {}, sendControl: () => {} });
  const v6 = '2a02:1234::5';
  tun.handleMessage({ type: 'tunnel_candidates', list: [{ ip: '192.168.1.5', port: 1 }, { ip: v6, port: 2 }, { ip: 'fe80::1', port: 3 }, { ip: '::1', port: 3 }, { ip: v6, port: 70000 }, null] });
  assert.deepEqual(tun.candidates, [{ address: '192.168.1.5', port: 1, via: 'v4' }, { address: v6, port: 2, via: 'v6' }]);
  for (const bad of [{ ip: 'evil.test', port: 5 }, { ip: L, port: 0 }]) {
    tun.handleMessage({ type: 'tunnel_stun', ...bad });
    tun.handleMessage({ type: 'tunnel_relay', ...bad });
  }
  assert.deepEqual([tun.stunPeer, tun.peerRelay], [null, null]);
  assert.deepEqual(['2001:db8::1', '2001:0:1::1', '2001::1', 'fd00::1', '2001:4860::8'].map(isPublicIpv6), [false, false, false, false, true]);
});

// --- Credentials ---

/** A room connection of either kind over a fake WebSocket. */
function room(t, kind, relayUrl = 'https://relay.test') {
  const sent = [];
  const listeners = {};
  const ws = { readyState: 1, addEventListener: (type, fn) => { listeners[type] = fn; }, send: (s) => sent.push(JSON.parse(s)), close() {} };
  const options = { relayUrl, wsFactory: () => ws };
  const link = kind === 'host' ? new RelayLobbyHost('lobby1', options) : new RelayLobbyClient('lobby1', options);
  if (kind === 'host') link.start();
  listeners.open();
  t.after(() => link.close());
  return { link, sent, me: kind === 'host' ? 'host' : link.clientId, receive: (m) => listeners.message({ data: JSON.stringify(m) }) };
}

const username = 'u'.repeat(126);
const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username, credential: 'secret' }];

for (const kind of ['host', 'guest']) {
  test(`credentials (${kind}): only the Worker's own answer counts, and it is reused`, async (t) => {
    const { link, sent: all, me, receive } = room(t, kind);
    const sent = { get list() { return all.filter((m) => m.type !== 'bye'); } }; // the host's answer to strangers
    const other = kind === 'host' ? 'g_1234' : 'host';
    const good = { type: 'turn_credentials', to: me, ttl: 3600, iceServers };
    const forged = { ...good, iceServers: [{ urls: ['turn:evil.test:3478'], username: 'x', credential: 'x' }] };
    receive(forged); // nobody asked
    let result = null;
    const first = link.getTurnCredentials().then((r) => { result = r; });
    const second = link.getTurnCredentials();
    assert.deepEqual(sent.list, [{ type: 'request_turn_credentials' }], 'one question, not in a batch');
    receive({ ...forged, from: other });
    receive({ ...forged, from: null });
    receive({ ...forged, from: other, to: other });
    receive({ from: other, to: me, batch: [forged] });
    receive({ type: 'turn_unavailable', from: other, to: me, reason: 'disabled' });
    receive({ ...forged, to: 'g_someone' });
    await tick(20);
    assert.equal(result, null, 'every forgery is ignored');
    receive(good);
    await first;
    assert.deepEqual([result.username, result.credential, result.iceServers.length], [username, 'secret', 1]);
    assert.equal(await second, result);
    assert.equal(await link.getTurnCredentials(), result);
    assert.equal(sent.list.length, 1);
    result.expiresAt = Date.now() + 60000; // nearly over
    const renewed = link.getTurnCredentials();
    assert.equal(sent.list.length, 2);
    receive({ type: 'turn_unavailable', to: me, reason: 'rate_limited' });
    assert.match((await renewed).error, /rate_limited/);
    const atCap = link.getTurnCredentials();
    receive({ type: 'turn_unavailable', to: me, reason: 'daily_limit' });
    assert.deepEqual(await atCap, { error: 'the relay refused (daily_limit)', reason: 'daily_limit' });
  });
}

test('credentials: unusable answers, no answer and other relays give an error', async (t) => {
  const { link, me, receive } = room(t, 'guest');
  for (const bad of [{ iceServers: 'x' }, { iceServers: [{ urls: [], username: `${username}u`, credential: 'c' }] }, { ttl: 'soon', iceServers }]) {
    const answer = link.getTurnCredentials();
    receive({ type: 'turn_credentials', to: me, ttl: 3600, ...bad });
    assert.match((await answer).error, /unusable/);
  }
  const waiting = link.getTurnCredentials();
  link.close();
  assert.match((await waiting).error, /left/);
  const ntfy = room(t, 'guest', '');
  assert.match((await ntfy.link.getTurnCredentials()).error, /no connection/);
  assert.deepEqual(ntfy.sent, []);
});

// --- Router ports ---

test('router: default route and public addresses', () => {
  const text = `
  Netzwerkziel    Netzwerkmaske          Gateway    Schnittstelle Metrik
          0.0.0.0          0.0.0.0   Auf Verbindung        10.8.0.2      5
          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     35
          0.0.0.0          0.0.0.0      192.168.2.1     192.168.2.20     25
`;
  assert.deepEqual(parseDefaultRoute(text), { gateway: '192.168.2.1', localIp: '192.168.2.20' });
  assert.equal(parseDefaultRoute(''), null);
  assert.deepEqual(['8.8.8.8', '100.64.1.1', '10.0.0.1', '172.20.0.1', '192.168.0.1', '169.254.1.1', 'x', null].map(isPublicIpv4),
    [true, false, false, false, false, false, false, false]);
});

test('NAT-PMP: maps a port and gives it back; the tunnel offers it to the peer', async (t) => {
  t.mock.method(console, 'log', () => {});
  const router = dgram.createSocket('udp4');
  const maps = [];
  router.on('message', (m, from) => {
    const reply = Buffer.alloc(m[1] === 0 ? 12 : 16);
    reply[1] = 128 + m[1];
    if (m[1] === 0) reply.set([203, 0, 113, 7], 8);
    else {
      maps.push([m.readUInt16BE(4), m.readUInt32BE(8)]);
      m.copy(reply, 8, 4, 6);
      reply.writeUInt16BE(40123, 10);
    }
    router.send(reply, from.port, from.address);
  });
  await new Promise((r) => router.bind(0, L, r));
  t.after(() => router.close());
  const mapper = new PortMapper({ find: () => natPmpRouter(L, { port: router.address().port }) });
  const signals = [];
  const tun = new SC2Tunnel({ role: 'guest', onStream: () => {}, sendControl: (m) => signals.push(m), stun: async () => ({ ip: L, port: 9 }), mapPort: (p) => mapper.map(p) });
  t.after(() => tun.stop());
  await tun.start();
  const { port } = tun.wanUdp.address();
  await until(() => signals.some((m) => m.list?.some((c) => c.ip === '203.0.113.7' && c.port === 40123)), 'offered');
  tun.stop();
  await mapper.close();
  assert.deepEqual(maps, [[port, 7200], [port, 0]]);
  assert.equal(await new PortMapper({ find: async () => { throw new Error('none'); } }).map(1), null);
});
