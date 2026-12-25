'use strict';

const dgram = require('dgram');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  decodeMessage, encodeMessage, encodeAddress, decodeAddress, longTermKey, parseTurnUrls, connectTurn, StreamFramer, encodeChannelData, ATTR,
} = require('../src/net/turnClient');
const { FakeTurn, PSK_TLS, until } = require('./helper/fakeTurn');

async function server(t, options) {
  const s = await new FakeTurn(options).start();
  t.after(() => s.stop());
  return s;
}

const connect = (s, options = {}) => connectTurn({
  iceServers: [{ urls: [s.udpUrl, s.tlsUrl] }], username: 'user', credential: 'pass', tlsOptions: PSK_TLS, ...options,
});

async function peer(t) {
  const socket = dgram.createSocket('udp4');
  const got = [];
  socket.on('message', (m, from) => got.push({ text: m.toString(), port: from.port }));
  await new Promise((r) => socket.bind(0, '127.0.0.1', r));
  t.after(() => socket.close());
  return { got, address: '127.0.0.1', port: socket.address().port, send: (text, to) => socket.send(text, to.port, to.address) };
}

test('STUN codec: the RFC 5769 long-term request and address samples', () => {
  const sample = Buffer.from('000100602112a44278ad3433c6ad72c029da412e'
    + '00060012e3839ee38388e383aae38383e382afe382b90000'
    + '0015001c662f2f3439396b39353464364f4c33346f4c39465354767936347341'
    + '0014000b6578616d706c652e6f726700'
    + '00080014f67024656dd64a3e02b8e0712e85c9a28ca89666', 'hex');
  const key = longTermKey('マトリックス', 'example.org', 'TheMatrIX');
  const msg = decodeMessage(sample);
  assert.equal(msg.verify(key), true);
  assert.equal(msg.verify(longTermKey('x', 'example.org', 'TheMatrIX')), false);
  const attrs = [ATTR.username, ATTR.nonce, ATTR.realm].map((a) => [a, msg.attrs.get(a)]);
  assert.deepEqual(encodeMessage(1, msg.txId, attrs, key), sample);

  const address = { address: '192.0.2.1', port: 32853 };
  assert.equal(encodeAddress(address).toString('hex'), '0001a147e112a643');
  assert.deepEqual(decodeAddress(encodeAddress(address)), address);
  assert.equal(decodeMessage(sample.subarray(0, 60)), null, 'cut off');
});

test('TCP framing: messages come out whole, however the stream is cut', () => {
  const messages = [encodeMessage(1, Buffer.alloc(12, 7), [[ATTR.data, Buffer.from('abc')]]), encodeChannelData(0x4000, Buffer.from('hello'), true)];
  const stream = Buffer.concat([...messages, ...messages]);
  for (const size of [1, 3, 7, stream.length]) {
    const framer = new StreamFramer();
    const out = [];
    for (let i = 0; i < stream.length; i += size) out.push(...framer.push(stream.subarray(i, i + size)));
    assert.deepEqual(out, [...messages, ...messages]);
  }
  assert.throws(() => new StreamFramer().push(Buffer.from([0x80, 0, 0, 0])));
});

test('server list: UDP 3478 first, then TLS 443 and 5349; unsupported kinds are skipped', () => {
  const list = parseTurnUrls([{ urls: 'stun:stun.cloudflare.com:3478' }, {
    urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp', 'turns:turn.cloudflare.com:5349?transport=tcp',
      'turn:turn.cloudflare.com:443?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp', 'turn:bad host:1', null],
  }]);
  assert.deepEqual(list.map((s) => [s.port, s.secure]), [[3478, false], [443, false], [443, true], [5349, true]]);
});

test('TURN over UDP: credentials, stale nonce, permission, both directions, channel, release', async (t) => {
  const s = await server(t);
  const turn = await connect(s);
  assert.deepEqual([s.errors, s.log], [[401], ['allocate']]);
  const p = await peer(t);
  const got = [];
  turn.on('message', (data, from) => got.push([data.toString(), from.port]));

  p.send('too early', turn.relayed);
  await until(() => s.dropped === 1, 'nobody gets in without a permission');
  s.nonce = 'n2';
  assert.equal(await turn.permit(p.address), true);
  assert.deepEqual(s.errors, [401, 438]);
  p.send('one', turn.relayed);
  turn.send(Buffer.from('two'), p);
  await until(() => got.length && p.got.length, 'by indication');
  assert.deepEqual([got, p.got], [[['one', p.port]], [{ text: 'two', port: turn.relayed.port }]]);

  await turn.bind(p);
  p.send('three', turn.relayed);
  turn.send(Buffer.from('four!'), p);
  await until(() => got.length === 2 && p.got.length === 2, 'by channel');
  assert.deepEqual([got[1], p.got[1].text, s.viaChannel], [['three', p.port], 'four!', 1]);

  turn.close();
  await until(() => s.allocations.size === 0, 'released');
});

test('TURN over TLS takes over when UDP is blocked, at once if that is known', async (t) => {
  const s = await server(t);
  const p = await peer(t);
  const deaf = dgram.createSocket('udp4'); // swallows everything, as a firewall does
  await new Promise((r) => deaf.bind(0, '127.0.0.1', r));
  t.after(() => deaf.close());
  const iceServers = [{ urls: [`turn:127.0.0.1:${deaf.address().port}?transport=udp`, s.tlsUrl] }];
  for (const [udpBlocked, min, max] of [[true, 0, 900], [false, 900, 3000]]) {
    const from = Date.now();
    const turn = await connect(s, { iceServers, udpBlocked });
    const took = Date.now() - from;
    assert.ok(took >= min && took < max, `${took} ms`);
    assert.equal(turn.server.secure, true);
    await turn.permit(p.address);
    await turn.bind(p);
    const got = [];
    turn.on('message', (data) => got.push(data.toString()));
    p.got.length = 0;
    for (let i = 0; i < 50; i++) { turn.send(Buffer.from('x'.repeat(i + 1)), p); p.send(`p${i}`, turn.relayed); }
    await until(() => got.length === 50 && p.got.length === 50, 'both ways');
    assert.equal(p.got[2].text, 'xxx', 'padding is not delivered');
    turn.close();
    await until(() => s.allocations.size === 0, 'released');
  }
});

test('a wrong password, a forged answer and a silent server give an error, never a relay', async (t) => {
  const s = await server(t);
  await assert.rejects(connect(s, { credential: 'wrong' }), /TURN error 401/);
  s.forge = true;
  await assert.rejects(connect(s, { timeoutMs: 700 }));
  s.mute = true;
  await assert.rejects(connect(s, { timeoutMs: 300 }), /no TURN server answered/);
  await assert.rejects(connect(s, { signal: AbortSignal.abort() }), /cancelled/);
  await assert.rejects(connect(s, { iceServers: [{ urls: 'stun:x' }] }), /no usable/);
});

test('an allocation is refreshed in time, and its loss is reported', async (t) => {
  const s = await server(t, { lifetimeS: 1 });
  const turn = await connect(s);
  await until(() => s.log.filter((m) => m === 'refresh').length >= 2, 'refreshed twice');
  let lost = null;
  turn.on('close', (err) => { lost = err; });
  for (const a of s.allocations) s._free(a.client);
  await until(() => lost, 'reported');
  assert.match(lost.message, /437/);
});
