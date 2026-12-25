'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const { MatchHistory } = require('../src/net/virtualObserver');
const { ViewerFeed } = require('../src/net/viewerFeed');
const {
  encodeRecord, encodeChunk, StreamReader, webSocketLink, streamBytes, DirectPath, ViewerStream, HIGH_WATER,
} = require('../src/net/observerStream');
const { LiveViewer } = require('../src/liveViewer');
const fixtures = require('./fixtures/wire/frames.json');

const { OP, LEAVE_REASON } = wire;
const F = Object.fromEntries(Object.entries(fixtures.frames).map(([k, hex]) => [k, Buffer.from(hex, 'hex')]));
const HOST = wire.senderOf(F.lobby);
const GUEST = 0x1234567;
const J = 38;
const L = '127.0.0.1';
const NONE = Buffer.alloc(0);
const tick = (ms = 15) => new Promise((r) => { setTimeout(r, ms); });
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await tick(3);
  }
}

function offer() {
  const b = Buffer.alloc(120);
  b[0] = 0x04;
  b.writeUInt16BE(1111, 42);
  return b;
}
function resender(sender, frame, seq) {
  const b = Buffer.from(frame);
  wire.putBits(b, 6, 16, seq);
  wire.putBits(b, 51, 32, sender);
  return b;
}
const turn = (member, n, payload = NONE) => ({
  type: 'turn', member, turn: n,
  frame: wire.buildTurn({ seq: n & 0xffff, ack: n & 0xffff, sender: member === 'host' ? HOST : GUEST, hash: (n * 7) & 0xffff, payload }),
});
const CODES = { host: [1, 1], guest: [3, 2] };
const leave = (member, last, { via = member, reason = LEAVE_REASON.LEFT } = {}) => ({
  type: 'leave', via, member, turn: last, reason,
  frame: wire.buildLeave({
    seq: 9, ack: 9, sender: via === 'host' ? HOST : GUEST, memberCode: CODES[member][0], member: CODES[member][1], lastTurn: last & 0xffff, reason,
  }),
});
const opening = (joinTurn = J) => [
  { type: 'start', offer: offer(), reply: F.helloReply, lobby: F.lobby, joinTurn },
  { type: 'turn', member: 'host', turn: joinTurn - 1, frame: resender(HOST, F.lobbyNext, (joinTurn - 1) & 0xffff) },
  { type: 'relayed', frame: F.turnRelayed },
  { type: 'turn', member: 'host', turn: joinTurn, frame: resender(HOST, F.roster, joinTurn & 0xffff) },
];
/** Turns `from`..`to` of both players. */
function play(from, to) {
  const out = [];
  for (let n = from; n <= to; n++) out.push(turn('host', n), turn('guest', n));
  return out;
}

/** What a viewer's SC2 does on the network: finds the lobby, joins, and answers complete turns. */
class FakeSc2 {
  constructor(ports, { joinTurn = J } = {}) {
    Object.assign(this, { ports, joinTurn, frozen: false, links: {}, mine: joinTurn, frames: { host: [], guest: [] } });
    this.gone = new Map(); // member number -> last turn
    this.id = wire.randomId();
  }

  async start() {
    const own = this.ports.clientPorts[0];
    this.server = net.createServer((s) => { this.attach('guest', s); });
    await new Promise((r) => { this.server.listen(own.basePort, L, r); });
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (m) => {
      if (m[0] === 1) this.udp.send(Buffer.from([2]), this.ports.serverPorts.gamePort, L);
      else if (m[0] === 4 && !this.links.host) {
        this.attach('host', net.connect(wire.parseOffer(m).port, L));
        this.send('host', wire.buildHello({ sender: this.id, session: 1, port: own.basePort }));
      }
    });
    await new Promise((r) => { this.udp.bind(own.gamePort, L, r); });
    return this;
  }

  send(who, frame) { this.links[who].socket.write(frame); }

  attach(who, socket) {
    const link = { socket, turns: new Set(), closed: false };
    this.links[who] = link;
    const splitter = new wire.FrameSplitter();
    socket.on('error', () => {});
    socket.on('close', () => { link.closed = true; });
    socket.on('data', (d) => { for (const f of splitter.push(d)) this.receive(who, f); });
  }

  receive(who, f) {
    this.frames[who].push(f);
    const op = wire.opcode(f);
    if (op === OP.HELLO_REPLY) {
      this.identity2 = wire.randomId();
      this.send('host', wire.buildJoin({ sender: this.id, identity2: this.identity2, port: this.ports.clientPorts[0].basePort, name: 'Observer' }));
    } else if (op === OP.LEAVE) {
      const l = wire.parseLeave(f);
      this.gone.set(l.member, wire.unwrap(l.lastTurn, this.mine) + (l.reason === LEAVE_REASON.LEFT ? 1 : 0));
    } else if (op === OP.TURN && !wire.turnHeader(f).relayed) {
      const { turns } = this.links[who];
      const n = wire.unwrap(wire.seqOf(f), this.mine);
      assert.equal(turns.has(n), false, `${who} turn ${n} arrives once`);
      if (turns.size && n > this.joinTurn + 1) assert.ok(turns.has(n - 1), `${who} turn ${n} in order`);
      turns.add(n);
      if (wire.parseRoster(f)) { this.roster = wire.parseRoster(f); this.answer(this.joinTurn + 1); }
    }
    this.advance();
  }

  answer(n) {
    this.mine = n;
    const frame = wire.buildTurn({ seq: n & 0xffff, ack: n & 0xffff, sender: this.id, hash: 1 });
    for (const [who, l] of Object.entries(this.links)) if (!l.closed) this.send(who, frame);
  }

  has(who, member, n) { return n > (this.gone.get(member) ?? Infinity) || this.links[who]?.turns.has(n); }

  advance() {
    while (!this.frozen && this.roster && this.gone.size < 2 && this.has('host', 1, this.mine) && this.has('guest', 2, this.mine)) this.answer(this.mine + 1);
  }

  of(who, op) { return this.frames[who].filter((f) => wire.opcode(f) === op); }

  kill() {
    if (this.killed) return;
    this.killed = true;
    this.frozen = true;
    this.udp?.close();
    this.server?.close();
    for (const l of Object.values(this.links)) l.socket.destroy();
  }
}

/** A feed and an SC2 joined to it. */
async function viewer(t, records, { joinTurn = J } = {}) {
  const feed = new ViewerFeed({ turnMs: 62 });
  const events = [];
  feed.on('finished', (e) => events.push(e));
  feed.on('failed', (e) => events.push(e));
  const sc2 = new FakeSc2(await feed.open(), { joinTurn });
  t.after(() => { feed.stop(); sc2.kill(); });
  records.forEach((r) => feed.push(r));
  await sc2.start();
  return { feed, sc2, events };
}

// --- Feed ---

test('feed: joins at the match start with the viewer\'s own identity, then follows live turns', async (t) => {
  const { feed, sc2, events } = await viewer(t, opening());
  await feed.ready;
  await until(() => sc2.of('host', OP.HELLO_REPLY).length, 'reply');
  await tick(30);
  assert.equal(sc2.roster, undefined, 'not let in before the Guest\'s first turn is known');
  play(J + 1, J + 5).forEach((r) => feed.push(r));
  await until(() => sc2.mine === J + 6, 'five turns');
  assert.deepEqual([sc2.roster.identity1, sc2.roster.identity2, sc2.roster.name], [sc2.id, sc2.identity2, 'Observer']);
  const ops = sc2.frames.host.slice(0, 5).map((f) => wire.opcode(f));
  assert.deepEqual(ops, [OP.HELLO_REPLY, OP.LOBBY, OP.TURN, OP.TURN, OP.TURN]);
  assert.equal(wire.turnHeader(sc2.frames.host[3]).relayed, true, 'relayed frames come before the roster entry');
  assert.equal(feed.behindMs, 0);
  assert.equal(feed.playing, false, 'still loading');
  feed.push(turn('host', J + 6, Buffer.from([0x10, 0x0d])));
  feed.push(turn('guest', J + 6));
  await until(() => feed.playing, 'the clock starts');

  const value = Buffer.from('010203040506', 'hex');
  for (const who of ['host', 'guest']) sc2.send(who, wire.buildLoad({ seq: 0, ack: 0, sender: sc2.id, value }));
  sc2.send('host', wire.buildShort(OP.KEEPALIVE, { seq: 5, ack: 3, sender: sc2.id }));
  await until(() => sc2.of('host', OP.KEEPALIVE_REPLY).length && sc2.of('guest', OP.LOAD).length, 'answers');
  assert.deepEqual(wire.parseLoad(sc2.of('host', OP.LOAD)[0]).value, value);
  assert.deepEqual(events, []);
});

test('feed: catches up from the first record, across the 16-bit turn wrap, at the viewer\'s pace', async (t) => {
  const joinTurn = 65500;
  const { feed, sc2 } = await viewer(t, [...opening(joinTurn), ...play(joinTurn + 1, joinTurn + 600)], { joinTurn });
  assert.ok(feed.behindMs >= 599 * 62, `${feed.behindMs}`);
  await until(() => sc2.mine > joinTurn + 100, 'some turns');
  sc2.frozen = true;
  await tick(50);
  const at = sc2.mine;
  assert.ok(Math.max(...sc2.links.host.turns) <= at + 1, 'a stopped SC2 is not flooded');
  sc2.frozen = false;
  sc2.advance();
  await until(() => sc2.mine === joinTurn + 601, 'all turns');
  assert.equal(feed.behindMs, 0);
});

test('feed: a player who surrenders and leaves: last turn, goodbye, final turn; then the other one', async (t) => {
  const N = J + 40;
  const { sc2, events } = await viewer(t, [
    ...opening(), ...play(J + 1, N), leave('guest', N), turn('guest', N + 1), { type: 'closed', member: 'guest', turn: N + 1 },
    ...[1, 2, 3].map((i) => turn('host', N + i)), leave('host', N + 3), turn('host', N + 4), { type: 'end' },
  ]);
  await until(() => events.length, 'finished');
  assert.deepEqual(events, [{ cut: false }]);
  await until(() => sc2.gone.size === 2 && sc2.links.host.turns.has(N + 4), 'both goodbyes');
  const tail = sc2.frames.guest.filter((f) => [OP.TURN, OP.LEAVE].includes(wire.opcode(f))).slice(-3);
  assert.deepEqual(tail.map((f) => wire.opcode(f)), [OP.TURN, OP.LEAVE, OP.TURN]);
  assert.deepEqual(tail.filter((f) => wire.opcode(f) === OP.TURN).map(wire.seqOf), [N, N + 1]);
  const l = wire.parseLeave(tail[1]);
  assert.deepEqual([l.memberCode, l.member, l.lastTurn, l.reason, l.seq], [3, 2, N, LEAVE_REASON.LEFT, 0]);
  assert.equal(wire.seqOf(sc2.of('host', OP.LEAVE)[0]), wire.next(wire.seqOf(F.lobby)));
});

test('feed: a player who vanished: their connection closes, and the one still there confirms it', async (t) => {
  const N = J + 10;
  const { feed, sc2, events } = await viewer(t, [...opening(), ...play(J + 1, N), { type: 'closed', member: 'host', turn: N }]);
  await until(() => sc2.links.host?.closed, 'Host link closed');
  assert.equal(sc2.gone.size, 0);
  feed.push(leave('host', N, { via: 'guest', reason: LEAVE_REASON.DROPPED }));
  for (let i = 1; i <= 5; i++) feed.push(turn('guest', N + i));
  await until(() => sc2.links.guest.turns.has(N + 5), 'the survivor goes on');
  assert.equal(sc2.gone.get(1), N);
  // The recording stops here: the survivor says goodbye too, so nobody waits for them.
  feed.push({ type: 'end' });
  await until(() => events.length, 'finished');
  assert.deepEqual(events, [{ cut: false }]);
  await until(() => sc2.gone.get(2) === N + 6 && sc2.links.guest.turns.has(N + 6), 'the survivor\'s goodbye');
});

test('feed: an end without a result is reported, before or after joining, and bad data stops it', async (t) => {
  const a = await viewer(t, [...opening(), ...play(J + 1, J + 5), { type: 'end' }]);
  await until(() => a.events.length, 'finished');
  assert.deepEqual([a.events, a.sc2.mine], [[{ cut: true }], J + 6]);

  const b = new ViewerFeed({ turnMs: 62 });
  t.after(() => b.stop());
  const done = new Promise((r) => { b.once('finished', r); });
  await b.open();
  b.push({ type: 'end' });
  assert.deepEqual(await done, { cut: true });

  const c = new ViewerFeed({ turnMs: 62 });
  const failed = new Promise((r) => { c.once('failed', r); });
  await c.open();
  c.push({ type: 'start', offer: NONE, reply: NONE, lobby: NONE, joinTurn: 1 });
  assert.match((await failed).message, /offer/);
  await assert.rejects(c.ready);
});

test('feed: SC2 killed at any point only ends this feed; two on one PC use different ports', async (t) => {
  const records = [...opening(), ...play(J + 1, J + 50)];
  const [a, b] = [await viewer(t, records), await viewer(t, records)];
  const ports = [a, b].flatMap(({ feed }) => [feed.portConfig.serverPorts, ...feed.portConfig.clientPorts].flatMap((s) => [s.gamePort, s.basePort]));
  assert.equal(new Set(ports).size, 8);
  assert.ok(ports.every((p) => p >= 5740 && p < 5900));
  await until(() => a.sc2.mine > J + 5, 'a plays');
  a.sc2.kill();
  play(J + 51, J + 80).forEach((r) => { a.feed.push(r); b.feed.push(r); });
  await until(() => b.sc2.mine === J + 81, 'b unaffected');
  assert.deepEqual([...a.events, ...b.events], []);
});

// --- Stream ---

const full = () => {
  const N = J + 20;
  return [...opening(), ...play(J + 1, N), leave('guest', N), turn('guest', N + 1), { type: 'closed', member: 'guest', turn: null }, { type: 'end' }];
};
const historyOf = (records) => {
  const h = new MatchHistory();
  records.forEach((r) => h.append(r));
  return h;
};
const memoryLink = () => {
  const link = { chunks: [], pending: 0, send: (c) => link.chunks.push(c), queued: () => link.pending };
  link.records = () => new StreamReader().push(Buffer.concat(link.chunks)).map((x) => x.record);
  return link;
};

test('stream: every record survives, in any cut; malformed bytes throw', () => {
  const records = full();
  const bytes = Buffer.concat([encodeChunk(7, records.slice(0, 5).map(encodeRecord)), encodeChunk(8, records.slice(5).map(encodeRecord))]);
  for (const size of [1, 13, 960, bytes.length]) {
    const reader = new StreamReader();
    const out = [];
    for (let i = 0; i < bytes.length; i += size) out.push(...reader.push(bytes.subarray(i, i + size)));
    assert.deepEqual(out.map((x) => x.record), records);
    assert.deepEqual([out[4].streamId, out[5].streamId], [7, 8]);
  }
  const record = encodeRecord(turn('host', 1));
  const wrong = (change) => { const r = Buffer.from(record); change(r); return () => new StreamReader().push(encodeChunk(1, [r])); };
  assert.throws(wrong((r) => { r[0] = 99; }), /unknown record/);
  assert.throws(wrong((r) => { r[1] = 0; }), /bad turn/);
  assert.throws(wrong((r) => { r.writeUInt32BE(5000, 8); }), /truncated/);
  assert.throws(() => new StreamReader().push(Buffer.alloc(8, 0xff)), /too large/);
});

test('stream: match data never goes to a relay connection', () => {
  assert.throws(() => webSocketLink({ isRelay: true, send() {} }), /never sent through a relay/);
  const sent = [];
  const link = webSocketLink({ send: (b) => sent.push(b), socket: { writableLength: 5 } });
  link.send(Buffer.from('abc'));
  assert.deepEqual([streamBytes(sent[0]).toString(), link.queued(), streamBytes(Buffer.from([1, 2]))], ['abc', 5, null]);
});

test('stream: several viewers at their own pace; a full queue pauses one, a stalled or broken one is given up', async (t) => {
  const history = new MatchHistory();
  const done = {};
  const open = (name, link, stallMs = 150) => {
    const s = new ViewerStream({ id: 1, history, link, stallMs, onDone: (reason) => { done[name] = reason; } });
    t.after(() => s.stop());
    s.start();
    return s;
  };
  const [good, slow, stuck, late] = [memoryLink(), memoryLink(), memoryLink(), memoryLink()];
  open('good', good);
  const slowStream = open('slow', slow, 60000);
  open('stuck', stuck);
  open('broken', { send: () => { throw new Error('socket gone'); }, queued: () => 0 });
  open('unreadable', { send: () => {}, queued: () => { throw new Error('no queue'); } });
  open('badReport', memoryLink())._onDone = () => { throw new Error('listener'); };
  await tick(20);
  slow.pending = HIGH_WATER + 1;
  stuck.pending = HIGH_WATER + 1;
  const records = [...opening(), ...play(J + 1, J + 3000)];
  let longest = 0;
  for (const r of records) {
    const from = performance.now();
    history.append(r); // what the turn loop does
    longest = Math.max(longest, performance.now() - from);
  }
  assert.ok(longest < 20, `the turn loop waited ${longest} ms`);
  await until(() => good.records().length === records.length && 'stuck' in done, 'the good one has all, the stuck one is gone');
  assert.match(done.stuck, /stopped taking data/);
  assert.deepEqual([done.broken, done.unreadable], ['socket gone', 'no queue']);
  assert.deepEqual([slow.chunks.length, slowStream.done, stuck.chunks.length], [0, false, 0]);

  open('late', late);
  slow.pending = 0;
  history.append({ type: 'end' });
  await until(() => done.good === null && done.slow === null && done.late === null, 'all three complete');
  for (const link of [good, slow, late]) assert.deepEqual(link.records(), [...records, { type: 'end' }]);
  assert.ok(Math.max(...late.chunks.map((c) => c.length)) < 70 * 1024, 'sent in pieces');
  assert.equal(history._listeners.size, 0);
});

// --- Direct path ---

/** Two ends; `filter(packet, n)` false drops a packet of the host's end. */
async function paths(t, { token = crypto.randomBytes(16), guestToken = token, filter = null, ...options } = {}) {
  const got = [];
  const ends = {};
  const signals = [];
  const make = (role, other, tok) => {
    ends[role] = new DirectPath({
      role, token: tok, onBytes: (b) => got.push(b), signal: (m) => { signals.push(m); setImmediate(() => ends[other]?.handle(m)); }, ...options,
    });
  };
  make('host', 'guest', token);
  make('guest', 'host', guestToken);
  t.after(() => { ends.host.close(); ends.guest.close(); });
  if (filter) {
    await until(() => ends.host._tunnel.wanUdp, 'socket');
    const { wanUdp } = ends.host._tunnel;
    const send = wanUdp.send.bind(wanUdp);
    let n = 0;
    wanUdp.send = (b, ...rest) => { const v = filter(b, n++); if (v) { send(b, ...rest); if (v === 2) send(b, ...rest); } };
  }
  // On this PC the LAN addresses may be missing, so give both ends the loopback address too.
  await until(() => ends.host._tunnel.wanUdp && ends.guest._tunnel.wanUdp, 'sockets');
  await tick(30);
  for (const [a, b] of [['host', 'guest'], ['guest', 'host']]) {
    ends[a].handle({ type: 'tunnel_candidates', list: [{ ip: L, port: ends[b]._tunnel.wanUdp.address().port }] });
  }
  return { ...ends, got, signals, bytes: () => Buffer.concat(got) };
}

test('direct path: a whole match arrives in order despite loss and duplicates', async (t) => {
  const p = await paths(t, { filter: (b, n) => (n % 7 === 3 ? 0 : n % 5 === 1 ? 2 : 1) });
  await until(() => p.host.state === 'ok' && p.guest.state === 'ok', 'both ways', 8000);
  const records = [...opening(), turn('host', J + 1, crypto.randomBytes(2000)), ...play(J + 2, J + 1500), { type: 'end' }];
  let result;
  const s = new ViewerStream({ id: 3, history: historyOf(records), link: p.host, onDone: (r) => { result = r; } });
  t.after(() => s.stop());
  s.start();
  await until(() => result === null && p.host.queued() === 0, 'sent and confirmed', 20000);
  assert.deepEqual(new StreamReader().push(p.bytes()).map((x) => x.record), records);
  assert.ok(p.signals.every((m) => ['tunnel_stun', 'tunnel_candidates'].includes(m.type)), 'only addresses go through the lobby');
});

test('direct path: without the right token, or without an answer, it is blocked', async (t) => {
  const states = [];
  const p = await paths(t, { guestToken: crypto.randomBytes(16), timeoutMs: 900, onChange: (s) => states.push(s) });
  p.host.send(Buffer.from('secret'));
  await until(() => states.length === 2, 'both give up');
  assert.deepEqual([states, p.got.length], [['blocked', 'blocked'], 0]);
  assert.equal(p.host._tunnel.remoteUdpPeer, null, 'no address was accepted');
});

test('direct path: a vanished viewer is noticed', async (t) => {
  const states = [];
  const p = await paths(t, { silenceMs: 700, onChange: (s) => states.push(s) });
  await until(() => p.host.state === 'ok' && p.guest.state === 'ok', 'both ways', 8000);
  p.guest._tunnel.wanUdp.send = () => {};
  await until(() => p.host.state === 'blocked', 'silence');
});

// --- The viewer's PC ---

function pc(t) {
  const sent = [];
  const log = [];
  const runners = [];
  const v = new LiveViewer({
    send: (m) => sent.push(m),
    prepareFiles: async () => 'C:/map',
    onView: (x) => log.push(x),
    onRunner: (r, message, failed) => log.push({ open: Boolean(r), message, failed }),
    createRunner: () => {
      const r = new (require('events').EventEmitter)();
      r.abortLaunch = async () => { r.killed = true; r.sc2?.kill(); };
      r.launchMatch = async (o) => {
        r.options = o;
        await o.native.lobbyOpen;
        r.sc2 = await new FakeSc2(o.portConfig).start();
      };
      runners.push(r);
      return r;
    },
  });
  t.after(() => v.close());
  const msg = (stream) => ({ type: 'observer_launch', stream, turnMs: 62, map: { name: 'M' }, slots: [] });
  const feed = (id, records) => v.receive(encodeChunk(id, records.map(encodeRecord)));
  return { v, sent, log, runners, msg, feed };
}

test('viewer PC: asks for the stream, plays it, and stops for the user, the lobby host and a new match', async (t) => {
  const { v, sent, log, runners, msg, feed } = pc(t);
  await Promise.race([v.launch(msg(1)), until(() => sent.length, 'ready')]);
  assert.deepEqual(sent.pop(), { type: 'observer_ready', stream: 1 });
  assert.deepEqual([runners[0].options.native.role, runners[0].options.mySlot.name], ['observer', 'Observer']);
  feed(9, full()); // another match: ignored
  assert.equal(v.session.feed.behindMs, null);
  feed(1, [...opening(), ...play(J + 1, J + 30)]);
  await until(() => runners[0].sc2?.mine === J + 31, 'plays');

  v.launch(msg(2));
  assert.equal(runners[0].killed, true);
  await until(() => sent.at(-1)?.stream === 2, 'ready again');
  v.stopped({ stream: 1 });
  assert.equal(v.active, true, 'a late stop for the old match changes nothing');
  v.stopped({ stream: 2, reason: 'Launch stopped' });
  assert.deepEqual([v.active, runners[1].killed, log.at(-1), log.at(-2).message], [false, true, null, 'Launch stopped']);

  v.launch(msg(3));
  await until(() => sent.at(-1)?.stream === 3, 'third');
  runners[2].emit('ended', { reason: 'observer_closed' });
  assert.deepEqual(sent.at(-1), { type: 'observer_left', stream: 3, failed: false });

  v.launch(msg(4));
  await until(() => sent.at(-1)?.stream === 4, 'fourth');
  v.receive(Buffer.alloc(8, 0xff));
  assert.deepEqual([sent.at(-1).type, sent.at(-1).failed, v.active], ['observer_left', true, false]);
});

test('viewer PC: after losing the lobby it still plays what it has', async (t) => {
  const { v, sent, runners, msg, feed } = pc(t);
  const N = J + 200;
  v.launch(msg(1));
  await until(() => sent.length, 'ready');
  feed(1, [...opening(), ...play(J + 1, N), leave('guest', N), turn('guest', N + 1)]);
  v.disconnected();
  await until(() => v.session.ended, 'finished');
  assert.equal(runners[0].killed, undefined, 'SC2 stays on the result');
  assert.equal(runners[0].sc2.gone.size, 2);
});
