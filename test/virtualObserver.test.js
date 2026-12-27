'use strict';

const dgram = require('dgram');
const net = require('net');
const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const { VirtualObserver, MatchHistory, LobbyWatcher } = require('../src/net/virtualObserver');
const { LocalPlayerRelay } = require('../src/net/nativeMesh');
const { SC2Tunnel } = require('../src/net/sc2Tunnel');
const { buildPortConfig } = require('../src/sc2/launcher');
const fixtures = require('./fixtures/wire/frames.json');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

const { OP, LEAVE_REASON } = wire;
const F = Object.fromEntries(Object.entries(fixtures.frames).map(([k, hex]) => [k, Buffer.from(hex, 'hex')]));
const HOST = wire.senderOf(F.lobby);
const GUEST = 0x1234567;
const NONE = Buffer.alloc(0);
const LOADED = Buffer.from([0x04]);
const BEGIN = Buffer.from([0x10, 0x0d]);
const J = 38; // the roster entry's turn in the fixture
const SESSION = 0xcafe1234;
const tick = (ms = 15) => new Promise((r) => { setTimeout(r, ms); });
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await tick(3);
  }
}

function offerFrame(port) {
  const b = Buffer.alloc(120);
  b[0] = 0x04;
  wire.putBits(b, wire.at(20, 4), 32, SESSION);
  b.writeUInt16BE(port, 42);
  return b;
}

/** A frame as another sender would send it. */
function from(sender, frame, seq = wire.seqOf(frame)) {
  const b = Buffer.from(frame);
  wire.putBits(b, 6, 16, seq);
  wire.putBits(b, 51, 32, sender);
  return b;
}

function rosterFor(joinFrame, turn) {
  const j = wire.parseJoin(joinFrame);
  const b = from(HOST, F.roster, turn); // same name, so only the identity differs
  wire.putBits(b, wire.at(18, 6), 32, j.identity1);
  wire.putBits(b, wire.at(22, 6), 32, j.identity2);
  return b;
}

/** One side of a link to the observer, with everything it received, parsed. */
class FakePlayer {
  constructor(sender) { this.sender = sender; this.frames = []; this.turns = new Map(); this.arrived = []; }

  attach(socket) {
    this.socket = socket;
    const splitter = new wire.FrameSplitter();
    socket.on('error', () => {});
    socket.on('close', () => { this.closed = true; });
    socket.on('data', (d) => {
      for (const f of splitter.push(d)) {
        this.frames.push(f);
        if (wire.opcode(f) === OP.TURN) {
          const t = wire.parseTurn(f);
          assert.equal(this.turns.has(t.seq), false, `turn ${t.seq} sent once`);
          this.turns.set(t.seq, t);
          this.arrived.push(performance.now());
        }
        this.onFrame?.(f);
      }
    });
  }

  raw(...frames) { this.socket.write(Buffer.concat(frames)); }

  turn(n, payload = NONE, hash = (n * 7) & 0xffff) {
    this.raw(wire.buildTurn({ seq: n & 0xffff, ack: n & 0xffff, sender: this.sender, hash, payload }));
  }

  of(op) { return this.frames.filter((f) => wire.opcode(f) === op); }
  got(n) { return this.turns.get(n & 0xffff); }
}

/** A fake Host and Guest around one observer. `joined`: up to the roster entry on both links. */
async function match(t, { joined = true, joinTurn = J, guestFirst = false, ...options } = {}) {
  const host = new FakePlayer(HOST);
  const guest = new FakePlayer(GUEST);
  const server = net.createServer((s) => {
    host.attach(s);
    host.onFrame = (f) => {
      if (wire.opcode(f) === OP.HELLO) {
        host.hello = wire.parseHello(f);
        host.raw(F.helloReply);
      } else if (wire.opcode(f) === OP.JOIN) {
        host.join = f;
        host.raw(F.lobby); // its end shows only with the next frame
        host.onJoin?.();
      }
    };
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const probe = net.createServer();
  await new Promise((r) => { probe.listen(0, '127.0.0.1', r); });
  const listenPort = probe.address().port;
  await new Promise((r) => { probe.close(r); });

  const vo = new VirtualObserver({ hostPort: server.address().port, listenPort, ...options });
  const events = [];
  for (const e of ['started', 'failed', 'warning', 'closed']) vo.on(e, (arg) => events.push([e, arg?.message]));
  t.after(() => { vo.stop(); host.socket?.destroy(); guest.socket?.destroy(); server.close(); });
  await vo.listen();
  const m = {
    vo, host, guest, events, listenPort,
    names: () => events.map(([e]) => e),
    dialGuest: () => new Promise((resolve) => {
      const s = net.connect(listenPort, '127.0.0.1', resolve);
      guest.attach(s);
    }),
    announce: () => host.raw(from(HOST, F.lobbyNext, joinTurn - 1), rosterFor(host.join, joinTurn)),
    /** Both players send turn n, in the given order, and the observer answers. */
    async both(n, h = NONE, g = NONE, first = 'host') {
      const order = first === 'host' ? [[host, h], [guest, g]] : [[guest, g], [host, h]];
      for (const [p, payload] of order) p.turn(n, payload);
      await until(() => host.got(n) && guest.got(n), `answer to turn ${n}`);
    },
    /** Up to and including the state blob; returns the next turn. */
    async load({ blob = Buffer.alloc(1097, 0xab), first = 'host', hostPrefix = NONE, guestPrefix = NONE } = {}) {
      await m.both(joinTurn + 2, NONE, NONE, first);
      await m.both(joinTurn + 3, Buffer.from([0x02]), NONE, first);
      await m.both(joinTurn + 4, NONE, NONE, first);
      await m.both(joinTurn + 5, Buffer.concat([hostPrefix, blob]), Buffer.concat([guestPrefix, blob]), first);
      return joinTurn + 6;
    },
  };
  vo.join(offerFrame(server.address().port));
  await until(() => host.join, 'join request');
  if (joined) {
    if (guestFirst) await m.dialGuest();
    m.announce();
    if (!guestFirst) await m.dialGuest();
    await until(() => host.got(joinTurn + 1) && guest.got(joinTurn + 1), 'first turn');
  }
  return m;
}

// --- Joining ---

test('join: session value, port, name and role; then the first turn and ready', async (t) => {
  const m = await match(t);
  assert.deepEqual([m.host.hello.session, m.host.hello.port, m.host.hello.sender], [SESSION, m.listenPort, m.vo.id]);
  const j = wire.parseJoin(m.host.join);
  assert.deepEqual([j.name, j.role, j.port, j.identity1], ['Observer', wire.ROLE.OBSERVER, m.listenPort, m.vo.id]);
  const ack = m.host.of(OP.SESSION_ACK)[0];
  assert.deepEqual([wire.seqOf(ack), wire.ackOf(ack)], [3, 3], 'the lobby frame is acknowledged');
  for (const p of [m.host, m.guest]) assert.deepEqual([p.got(J + 1).hash, p.got(J + 1).length], [0, 0]);
  await m.both(J + 2);
  for (const p of [m.host, m.guest]) assert.equal(p.got(J + 2).payload.toString('hex'), '00220100');
});

test('join order: no first turn before both the roster entry and the Guest are there', async (t) => {
  for (const first of ['guest', 'host']) {
    const m = await match(t, { joined: false });
    if (first === 'guest') {
      await m.dialGuest();
      m.guest.turn(J - 1);
      m.guest.turn(J);
      m.guest.turn(J + 1);
    } else m.announce();
    await tick(40);
    assert.equal(m.host.turns.size + m.guest.turns.size, 0, `${first} alone`);
    if (first === 'guest') m.announce(); else await m.dialGuest();
    await until(() => m.host.got(J + 1) && m.guest.got(J + 1), 'first turn');
    await m.load({ first });
    await until(() => m.names().includes('started'), 'started');
  }
});

test('another member\'s roster entry is not taken for its own; slot and ready are parameters', async (t) => {
  const m = await match(t, { joined: false, name: 'Observer', slot: 3 });
  await m.dialGuest();
  m.host.raw(from(HOST, F.lobbyNext, J - 2), from(HOST, F.roster, J - 1)); // identity from the capture
  await tick(30);
  assert.equal(m.host.turns.size, 0);
  m.host.raw(rosterFor(m.host.join, J));
  await until(() => m.host.got(J + 1), 'first turn');
  await m.both(J + 2);
  assert.equal(m.host.got(J + 2).payload.toString('hex'), '00230100');
  const lead = await match(t, { ready: null });
  await lead.both(J + 2);
  assert.equal(lead.host.got(J + 2).length, 0, 'never says it is ready');
});

test('a second connection to the Guest port is refused', async (t) => {
  const m = await match(t);
  const stray = net.connect(m.listenPort, '127.0.0.1');
  stray.on('error', () => {});
  await new Promise((r) => { stray.on('close', r); });
  await m.both(J + 2);
});

test('the last match\'s SC2 dials the Guest port and is closed: the Guest of this match still gets in', async (t) => {
  const m = await match(t, { joined: false });
  const old = net.connect(m.listenPort, '127.0.0.1');
  old.on('error', () => {});
  await new Promise((r) => { old.on('connect', r); });
  old.write(wire.buildTurn({ seq: 900, ack: 900, sender: GUEST, hash: 1, payload: NONE }));
  await tick(40);
  old.destroy();
  await tick(40);
  m.announce();
  await m.dialGuest();
  await until(() => m.host.got(J + 1) && m.guest.got(J + 1), 'first turn');
  await m.load();
  await until(() => m.names().includes('started'), 'started');
  const records = m.vo.history.records ?? [];
  assert.ok(records.length, 'there is a history');
  assert.equal(records.some((r) => r.type === 'closed' || r.turn === 900), false, 'nothing of it reaches the viewers');
});

// --- Loading: wait for both players ---

test('from J+3 to the state blob, one player alone gets no answer, whoever comes first', async (t) => {
  for (const first of ['host', 'guest']) {
    const m = await match(t, { guestFirst: first === 'guest' });
    const [a, b] = first === 'host' ? [m.host, m.guest] : [m.guest, m.host];
    a.turn(J + 2);
    await until(() => b.got(J + 2), 'J+2 needs only one player');
    b.turn(J + 2);
    const blob = Buffer.alloc(600, 0x5c);
    const script = {
      host: [Buffer.from([0x02]), NONE, blob],
      guest: [NONE, NONE, Buffer.concat([Buffer.from('7601020304', 'hex'), blob])],
    };
    const [mine, theirs] = first === 'host' ? [script.host, script.guest] : [script.guest, script.host];
    for (let i = 0; i < 3; i++) {
      const n = J + 3 + i;
      a.turn(n, mine[i]);
      await tick(25);
      assert.equal(a.got(n) || b.got(n), undefined, `${first} first: turn ${n} waits for the other player`);
      b.turn(n, theirs[i]);
      await until(() => a.got(n) && b.got(n), `turn ${n}`);
    }
    assert.deepEqual(m.host.got(J + 5).payload, blob);
    assert.deepEqual(m.guest.got(J + 5).payload, blob);
    await until(() => m.names().includes('started'), 'started');
    a.turn(J + 6);
    await until(() => a.got(J + 6) && b.got(J + 6), 'after the blob one player is enough');
  }
});

test('state blob: any prefix on either side and any length up to the maximum', async (t) => {
  for (const [size, hostPrefix, guestPrefix] of [[1097, '', '7601020304'], [40, '7601020304', ''], [2042, '7605060708', 'aa'], [1, '', '']]) {
    const m = await match(t);
    const blob = Buffer.alloc(size, 0x37);
    await m.load({ blob, hostPrefix: Buffer.from(hostPrefix, 'hex'), guestPrefix: Buffer.from(guestPrefix, 'hex') });
    assert.deepEqual(m.host.got(J + 5).payload, blob, `${size} bytes`);
    assert.deepEqual(m.guest.got(J + 5).payload, blob);
  }
});

test('one player\'s payload alone is not a state blob', async (t) => {
  const m = await match(t);
  await m.both(J + 2);
  await m.both(J + 3, Buffer.from([0x02]));
  await m.both(J + 4, Buffer.alloc(30, 1), NONE);
  assert.equal(m.host.got(J + 4).length, 0);
  assert.equal(m.vo.started, false);
  await m.both(J + 5, Buffer.alloc(300, 2), Buffer.alloc(300, 2));
  assert.equal(m.host.got(J + 5).length, 300);
});

test('loaded and match begin are repeated once, also from a turn that was already answered', async (t) => {
  const m = await match(t);
  let n = await m.load();
  // The Guest's payloads arrive after the Host's empty turn has been answered.
  m.host.turn(n);
  await until(() => m.host.got(n), 'answer');
  m.guest.turn(n, LOADED);
  await m.both(n + 1, LOADED);
  await m.both(n + 2);
  const sent = (from_) => [...m.host.turns.values()].filter((x) => x.seq >= from_ && x.length).map((x) => x.payload.toString('hex'));
  assert.deepEqual(sent(n), ['04']);
  n += 3;
  await m.both(n, NONE, NONE);
  await m.both(n + 1, Buffer.concat([BEGIN, Buffer.from('aabb', 'hex')])); // other events in the same payload
  await m.both(n + 2, NONE, BEGIN);
  await m.both(n + 3, Buffer.from('0102030405', 'hex'), Buffer.from('b1000000', 'hex'));
  assert.deepEqual(sent(n), ['100d'], 'commands and cameras are not repeated');
  assert.deepEqual([...m.guest.turns.values()].map((x) => x.payload), [...m.host.turns.values()].map((x) => x.payload), 'both get the same');
});

test('load progress goes to both links, each value once, with one counter per link', async (t) => {
  const m = await match(t);
  const load = (p, seq, value) => p.raw(wire.buildLoad({ seq, ack: 0, sender: p.sender, value: Buffer.from(value, 'hex') }));
  load(m.host, 0, '058200000006');
  load(m.guest, 0, '058200000006');
  load(m.guest, 1, '05820000000f');
  load(m.guest, 1, '05820000000f'); // sent again
  await until(() => m.host.of(OP.LOAD).length === 2 && m.guest.of(OP.LOAD_ACK).length === 3, 'loads');
  for (const p of [m.host, m.guest]) {
    assert.deepEqual(p.of(OP.LOAD).map((f) => [wire.seqOf(f), wire.parseLoad(f).value.toString('hex')]),
      [[0, '058200000006'], [1, '05820000000f']]);
  }
  assert.deepEqual(m.guest.of(OP.LOAD_ACK).map((f) => [wire.seqOf(f), wire.ackOf(f)]), [[1, 1], [2, 2], [2, 2]]);
  // A resumed match also sends texts here: answered, never repeated, and the link goes on.
  const text = Buffer.from('Humanstart takeover');
  m.guest.raw(Buffer.concat([wire.buildLoad({ seq: 2, ack: 0, sender: m.guest.sender, value: Buffer.from('058200000000', 'hex') }).subarray(0, 11), Buffer.from([text.length + 3, 0, 4, 3]), text]));
  load(m.guest, 3, '058200000010');
  await until(() => m.host.of(OP.LOAD).length === 3 && m.guest.of(OP.LOAD_ACK).length === 5, 'the text and the next load');
  assert.equal(wire.parseLoad(m.host.of(OP.LOAD)[2]).value.toString('hex'), '058200000010');
});

// --- Playing ---

test('every turn is answered on the first player\'s frame, with that hash, and only once', async (t) => {
  const m = await match(t);
  const n = await m.load();
  m.guest.turn(n, NONE, 0xbeef);
  await until(() => m.host.got(n) && m.guest.got(n), 'answer');
  assert.equal(m.host.got(n).hash, 0xbeef);
  m.host.turn(n, NONE, 0xbeef);
  m.host.turn(n, NONE, 0xbeef); // sent again
  m.guest.turn(n, NONE, 0xbeef);
  await m.both(n + 1);
  assert.equal(m.host.turns.size, m.guest.turns.size);
});

test('pause and resume: turns keep being answered and nothing is copied', async (t) => {
  const m = await match(t);
  let n = await m.load();
  await m.both(n++, wire.parseTurn(F.turnMenuOpen).payload);
  await m.both(n++, wire.parseTurn(F.turnPause).payload, NONE, 'guest');
  const pausedAt = performance.now();
  for (let i = 0; i < 40; i++) await m.both(n++, NONE, NONE, i % 2 ? 'host' : 'guest');
  assert.ok(performance.now() - pausedAt < 3000, 'no stall while paused');
  await m.both(n++, NONE, wire.parseTurn(F.turnResume).payload);
  await m.both(n++, wire.parseTurn(F.turnMenuClose).payload);
  await m.both(n++);
  for (let i = J + 6; i < n; i++) {
    assert.equal(m.host.got(i).length, 0, `turn ${i}`);
    assert.equal(m.host.got(i).hash, (i * 7) & 0xffff);
  }
});

test('turn numbers wrap at 16384 and 65536', async (t) => {
  for (const wrap of [16384, 65536]) {
    const m = await match(t, { joinTurn: wrap - 10 });
    let n = await m.load();
    for (; n < wrap + 6; n++) await m.both(n, NONE, NONE, n % 2 ? 'host' : 'guest');
    const turns = m.vo.history.records.filter((r) => r.type === 'turn' && r.member === 'host').map((r) => r.turn);
    assert.deepEqual([turns[0], turns.at(-1)], [wrap - 11, wrap + 5], 'the history counts on');
  }
});

test('keepalive and turn acknowledgements are answered with the right numbers', async (t) => {
  const m = await match(t);
  await m.both(J + 2);
  m.host.raw(wire.buildShort(OP.KEEPALIVE, { seq: 7, ack: 2, sender: HOST }));
  m.guest.raw(wire.buildShort(OP.TURN_ACK, { seq: J + 3, ack: J + 3, sender: GUEST }));
  await until(() => m.host.of(OP.KEEPALIVE_REPLY).length && m.guest.of(OP.TURN_ACK).length, 'answers');
  const [k] = m.host.of(OP.KEEPALIVE_REPLY);
  const [a] = m.guest.of(OP.TURN_ACK);
  assert.deepEqual([wire.seqOf(k), wire.ackOf(k), wire.senderOf(k)], [2, 8, m.vo.id]);
  assert.deepEqual([wire.seqOf(a), wire.ackOf(a)], [J + 3, J + 3]);
});

// --- Leaving, crashing, ending ---

const leave = (p, seq, fields) => p.raw(wire.buildLeave({ seq, ack: 0, sender: p.sender, ...fields }));

test('surrender: acknowledged once per copy, the winner goes on alone, the new match begin is copied', async (t) => {
  for (const loser of ['guest', 'host']) {
    const m = await match(t);
    let n = await m.load();
    await m.both(n++, BEGIN, BEGIN);
    await m.both(n++);
    const [out, winner] = loser === 'guest' ? [m.guest, m.host] : [m.host, m.guest];
    const who = loser === 'guest' ? { memberCode: 3, member: 2 } : { memberCode: 1, member: 1 };
    // The winner's new match begin overtakes the leaver's 12, which is on another link.
    winner.turn(n, BEGIN);
    await until(() => winner.got(n), 'answer');
    leave(out, 0, { ...who, lastTurn: n - 1 });
    leave(out, 0, { ...who, lastTurn: n - 1 }); // SC2 repeats it until acknowledged
    out.turn(n); // the one turn a leaver still sends
    await until(() => out.of(OP.SESSION_ACK).filter((f) => wire.seqOf(f) === 1).length === 2, 'acknowledged');
    out.socket.end();
    for (let i = n + 1; i < n + 8; i++) {
      winner.turn(i);
      await until(() => winner.got(i), `turn ${i} for the winner`);
    }
    assert.equal(winner.got(n).payload.toString('hex'), '100d');
    assert.deepEqual([...winner.turns.values()].filter((x) => x.payload.equals(BEGIN)).length, 2);
    assert.equal(winner.of(OP.LEAVE).length + out.of(OP.LEAVE).length, 0);
    const left = m.vo.history.records.filter((r) => r.type === 'leave');
    assert.deepEqual(left.map((r) => [r.member, r.via, r.turn, r.reason]), [[loser, loser, n - 1, LEAVE_REASON.LEFT]]);
    assert.equal(m.names().includes('closed'), false);
    winner.socket.end();
    await until(() => m.names().includes('closed'), 'closed');
    assert.equal(m.vo.stopped, true);
    assert.equal(m.vo.history.records.at(-1).type, 'end');
  }
});

test('crash: the observer announces nothing and waits for SC2\'s own timeout', async (t) => {
  for (const how of ['reset', 'silent']) {
    const m = await match(t);
    let n = await m.load();
    await m.both(n++);
    if (how === 'reset') m.guest.socket.resetAndDestroy();
    m.host.turn(n); // the survivor's last turn before it freezes
    await until(() => m.host.got(n), 'answer');
    const before = m.host.frames.length;
    await tick(400);
    assert.equal(m.host.frames.length, before, 'not one byte while the survivor is frozen');
    assert.equal(m.host.closed, undefined);
    leave(m.host, 4, { memberCode: 3, member: 2, lastTurn: n - 1, reason: LEAVE_REASON.DROPPED });
    for (let i = n + 1; i < n + 5; i++) {
      m.host.turn(i);
      await until(() => m.host.got(i), `turn ${i} after the drop`);
    }
    assert.equal(m.host.of(OP.LEAVE).length, 0, 'never a 12 of its own');
    const [r] = m.vo.history.records.filter((x) => x.type === 'leave');
    assert.deepEqual([r.member, r.via, r.reason], ['guest', 'host', LEAVE_REASON.DROPPED], 'names the other player');
    assert.deepEqual(m.names(), ['started']);
  }
});

test('a player who leaves while loading does not hold up the other one', async (t) => {
  const m = await match(t);
  await m.both(J + 2);
  await m.both(J + 3, Buffer.from([0x02]));
  leave(m.guest, 0, { memberCode: 3, member: 2, lastTurn: J + 3 });
  m.host.turn(J + 4);
  await tick(30);
  assert.equal(m.host.got(J + 4), undefined, 'the leaver still owes one turn');
  m.guest.turn(J + 4);
  await until(() => m.host.got(J + 4), 'turn J+4');
  m.host.turn(J + 5);
  await until(() => m.host.got(J + 5), 'turn J+5 alone');
});

test('failures before the start: reported once, with everything closed', async (t) => {
  const failed = async (m, why) => {
    await until(() => m.names().includes('failed'), String(why));
    assert.match(m.events[0][1], why);
    assert.equal(m.events.length, 1);
    assert.equal(m.vo.stopped, true);
    assert.equal(m.vo._timers.size, 0);
    await assert.rejects(new Promise((r, j) => { net.connect(m.listenPort, '127.0.0.1', r).on('error', j); }), /ECONNREFUSED/);
  };
  const timeouts = { firstTurnMs: 150, lobbyMs: 60, stateBlobMs: 120 };
  await failed(await match(t, { joined: false, timeouts }), /description could not be read/); // 09 never ends
  let m = await match(t, { joined: false, timeouts });
  m.announce(); // but no Guest
  await failed(m, /did not accept it in time/);
  m = await match(t, { timeouts });
  await m.both(J + 2);
  await m.both(J + 3, Buffer.from([0x02]));
  await failed(m, /did not finish loading/);
  m = await match(t, { joined: false });
  m.host.socket.destroy();
  await failed(m, /closed the connection/);
  m = await match(t);
  m.host.socket.destroy();
  m.guest.socket.destroy();
  await failed(m, /both players closed/);

  const busy = net.createServer();
  await new Promise((r) => { busy.listen(0, '127.0.0.1', r); });
  const vo = new VirtualObserver({ hostPort: 1, listenPort: busy.address().port });
  await assert.rejects(vo.listen(), /EADDRINUSE/);
  vo.stop();
  busy.close();
});

test('stop: at any moment, twice, and without events or open handles', async (t) => {
  for (const stage of ['idle', 'joining', 'playing']) {
    const m = await match(t, { joined: stage === 'playing' });
    if (stage === 'playing') await m.load();
    await tick();
    const n = m.events.length;
    m.vo.stop();
    m.vo.stop();
    await until(() => m.host.closed, 'link closed');
    await tick();
    assert.equal(m.events.length, n);
    assert.equal(m.vo._timers.size, 0);
    assert.equal(m.vo._server.listening, false);
  }
});

// --- Malformed input ---

test('unreadable bytes: a failed launch before the start, an ignored link during the match', async (t) => {
  const junk = Buffer.alloc(40, 0x3f); // no such opcode
  let m = await match(t);
  m.guest.raw(junk);
  await until(() => m.names().includes('failed'), 'failed');
  assert.match(m.events[0][1], /unreadable data from SC2 \(guest\)/);

  for (const bad of ['guest', 'host']) {
    m = await match(t);
    let n = await m.load();
    const good = bad === 'guest' ? m.host : m.guest;
    m[bad].turn(n);
    await until(() => m.host.got(n), 'turn');
    n++;
    m[bad].raw(wire.buildTurn({ seq: n, ack: n, sender: 1, hash: 5 }), junk); // the good frame still counts
    await until(() => good.got(n), 'frame before the junk');
    m[bad].raw(junk);
    for (n++; n < J + 14; n++) {
      good.turn(n);
      await until(() => good.got(n) && m[bad].got(n), `turn ${n}: both still served`);
    }
    assert.deepEqual(m.names(), ['started', 'warning']);
  }
});

test('odd but readable frames change nothing', async (t) => {
  const m = await match(t);
  let n = await m.load();
  m.host.raw(F.helloReply, F.turnRelayed, F.turnRelayedPayload, from(HOST, F.keepaliveReply), F.hello);
  m.guest.raw(from(GUEST, F.roster, n - 1), F.join31, F.sessionAck, F.loadAck);
  leave(m.guest, 0, { memberCode: 9, member: 7, lastTurn: n }); // nobody we know
  // One turn frame, byte by byte
  for (const byte of wire.buildTurn({ seq: n, ack: n, sender: HOST, hash: 77 })) {
    m.host.raw(Buffer.from([byte]));
    await tick(1);
  }
  await until(() => m.guest.got(n), 'split frame');
  assert.equal(m.guest.got(n).hash, 77);
  m.guest.turn(n);
  for (n++; n < J + 12; n++) await m.both(n);
  assert.equal(m.host.of(OP.JOIN).length, 1, 'joined once');
  assert.deepEqual(m.names(), ['started']);
});

// --- Viewers ---

test('history: start data first, then the turns from J-1 on, exactly as they came', async (t) => {
  const m = await match(t, { joined: false });
  await m.dialGuest();
  for (const n of [J - 3, J - 2, J - 1]) m.guest.turn(n);
  m.host.raw(from(HOST, F.lobbyNext, J - 2), F.turnRelayed);
  await tick(30);
  m.announce();
  await until(() => m.host.got(J + 1), 'first turn');
  await m.both(J + 2);
  const { records } = m.vo.history;
  const [start] = records;
  assert.equal(start.type, 'start');
  assert.deepEqual([start.joinTurn, start.lobby, start.reply], [J, F.lobby, F.helloReply]);
  assert.equal(wire.parseOffer(start.offer).session, SESSION);
  assert.deepEqual(records.slice(1).map((r) => (r.type === 'turn' ? `${r.member} ${r.turn - J}` : r.type)),
    ['guest -1', 'relayed', 'host -1', 'host 0', 'host 2', 'guest 2']);
  assert.equal(wire.rewriteRoster(records[4].frame, F.viewerJoin).length, records[4].frame.length, 'ready for a viewer');
  assert.deepEqual(m.vo.history.read(1, 2), records.slice(1, 3));
});

test('viewers that throw, hang, lag or leave never delay a turn', async (t) => {
  const m = await match(t);
  const { history } = m.vo;
  let thrown = 0;
  let rejected = 0;
  history.subscribe(() => { thrown++; throw new Error('viewer bug'); });
  history.subscribe(async () => { rejected++; throw new Error('viewer bug'); });
  history.subscribe(() => new Promise(() => {})); // a send that never completes
  let gone = 0;
  const unsubscribe = history.subscribe(() => { gone++; unsubscribe(); });
  const fast = [];
  history.subscribe(() => { fast.push(...history.read(fast.length)); });

  let n = await m.load();
  let worst = 0;
  for (let i = 0; i < 300; i++, n++) {
    const at = performance.now();
    m.host.turn(n);
    m.guest.turn(n);
    while (!(m.host.got(n) && m.guest.got(n))) await new Promise((r) => { setImmediate(r); });
    worst = Math.max(worst, performance.now() - at);
  }
  assert.ok(worst < 150, `longest answer ${worst.toFixed(1)} ms`);
  assert.deepEqual([thrown, rejected, gone], [1, 1, 1], 'dropped after the first error');
  await until(() => fast.length === history.records.length - 1 || fast.length === history.records.length, 'fast viewer');

  // Joins the stream late and reads in small steps: the same records, at its own pace.
  const slow = [];
  for (let part; (part = history.read(slow.length, 50)).length;) slow.push(...part);
  assert.deepEqual(slow, history.records);
  m.vo.stop();
  await until(() => fast.at(-1).type === 'end', 'end reaches the viewer');
});

test('a slow viewer socket fills up alone', async (t) => {
  const m = await match(t);
  const { history } = m.vo;
  const server = net.createServer((s) => { s.pause(); s.on('error', () => {}); t.after(() => s.destroy()); }); // never reads
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  const viewer = net.connect(server.address().port, '127.0.0.1');
  viewer.on('error', () => {});
  let at = 0;
  let blocked = false;
  const pump = () => { // as a feed would: stop at a full buffer, keep only a position
    while (!blocked && at < history.records.length) {
      const { frame } = history.records[at++];
      if (frame) blocked = !viewer.write(Buffer.alloc(65536, frame[0]));
    }
  };
  history.subscribe(pump);
  let n = await m.load();
  for (let i = 0; i < 150; i++) await m.both(n++);
  assert.equal(blocked, true);
  assert.ok(at < history.records.length, 'the viewer is behind');
  viewer.destroy();
  for (let i = 0; i < 5; i++) await m.both(n++);
  assert.deepEqual(m.names(), ['started']);
});

test('MatchHistory: nothing is added after the end', () => {
  const h = new MatchHistory();
  h.append({ type: 'end' });
  h.append({ type: 'turn' });
  assert.deepEqual([h.records.length, h.ended], [1, true]);
});

// --- When to join ---

test('LobbyWatcher: needs the offer and the Guest\'s join request, in any order and any chunks', async () => {
  const run = async (steps) => {
    const ready = [];
    const w = new LobbyWatcher((o) => ready.push(o), { settleMs: 10 });
    for (const s of steps) { s(w); await tick(25); }
    w.stop();
    return ready.length;
  };
  const offer = (w) => w.hostUdp(offerFrame(5679));
  const joinRequest = (w) => { for (const b of Buffer.concat([F.hello, F.join31])) w.guestTcp('g1', Buffer.from([b])); };
  const hello = (w) => w.guestTcp('g1', F.hello);
  assert.equal(await run([offer, joinRequest, offer, joinRequest]), 1);
  assert.equal(await run([joinRequest, offer]), 1);
  assert.equal(await run([offer, hello]), 0, 'the hello alone is too early');
  assert.equal(await run([(w) => w.hostUdp(Buffer.from([1, 2, 3])), joinRequest]), 0);
  assert.equal(await run([offer, (w) => w.guestTcp('g1', Buffer.alloc(20, 0x3f)), (w) => w.guestTcp('g2', Buffer.concat([F.hello, F.join31]))]), 1, 'junk on one connection');
  const ready = [];
  const w = new LobbyWatcher(() => ready.push(1), { settleMs: 20 });
  offer(w);
  joinRequest(w);
  w.stop();
  await tick(40);
  assert.equal(ready.length, 0, 'stopped while waiting');
});

test('one PC: the relay passes both ways, shows Host\'s offer and the Guest\'s TCP, and names its own port', async (t) => {
  const cfg = buildPortConfig(PORT + 560, 2);
  const seen = { udp: [], tcp: [] };
  const relay = new LocalPlayerRelay(cfg, { onHostUdp: (m) => seen.udp.push(m), onGuestTcp: (id, d) => seen.tcp.push([id, d.toString()]) });
  await relay.start();
  const udp = (port) => new Promise((r) => {
    const s = dgram.createSocket('udp4');
    s.got = [];
    s.on('message', (m, a) => s.got.push([m, a.port]));
    s.bind(port, '127.0.0.1', () => r(s));
  });
  const host = await udp(cfg.serverPorts.gamePort);
  const guest = await udp(cfg.clientPorts[0].gamePort);
  const tcp = net.createServer((s) => s.on('data', (d) => s.write(`re:${d}`)));
  await new Promise((r) => { tcp.listen(cfg.serverPorts.basePort, '127.0.0.1', r); });
  t.after(() => { relay.stop(); host.close(); guest.close(); tcp.close(); });

  const forHost = relay.portConfigFor('host');
  const forGuest = relay.portConfigFor('guest');
  host.send(offerFrame(cfg.serverPorts.basePort), forHost.clientPorts[0].gamePort, '127.0.0.1');
  await until(() => guest.got.length, 'offer');
  const [offer, port] = guest.got[0];
  assert.deepEqual([wire.parseOffer(offer).port, port], [forGuest.serverPorts.basePort, forGuest.serverPorts.gamePort]);
  assert.equal(wire.parseOffer(seen.udp[0]).port, cfg.serverPorts.basePort, 'the observer dials Host itself');
  guest.send('q', port, '127.0.0.1');
  await until(() => host.got.length, 'query');

  const s = net.connect(wire.parseOffer(offer).port, '127.0.0.1');
  let back = '';
  s.on('data', (d) => { back += d; });
  s.write('hi');
  await until(() => back === 're:hi', 'TCP both ways');
  assert.deepEqual(seen.tcp, [[1, 'hi']]);
  const closed = new Promise((r) => { s.on('close', r); });
  relay.stop();
  await closed;
  const again = new LocalPlayerRelay(cfg, { onHostUdp: () => {}, onGuestTcp: () => {} });
  await again.start(); // every port is free again
  again.stop();
});

/** Two tunnels joined in memory (lobby WebSocket) or over loopback UDP (relay mode). */
async function tunnels(t, base, { relayMode, hostExtra, guestExtra, hooks = {} }) {
  const make = (role, portConfig, extraTcp, extra) => new SC2Tunnel({
    role, portConfig, relayMode, wanUdpPort: base + 60, remoteHostIp: '127.0.0.1', extraTcp, ...extra,
    sendControl: (m) => { if (!relayMode) setImmediate(() => pair[role === 'host' ? 1 : 0].handleMessage(m)); },
  });
  const cfgs = [buildPortConfig(base, 2), buildPortConfig(base + 20, 2)];
  const pair = [make('host', cfgs[0], hostExtra?.(cfgs[0]), hooks), make('guest', cfgs[1], guestExtra?.(cfgs[1]))];
  t.after(() => pair.forEach((x) => x.stop()));
  for (const x of pair) await x.start();
  if (relayMode) await until(() => pair.every((x) => x.directUdpReady), 'punch');
  return { pair, cfgs };
}

test('tunnel: the extra TCP link reaches the observer, beside the players\' own link', async (t) => {
  for (const [relayMode, base] of [[false, PORT + 600], [true, PORT + 700]]) {
    const seen = [];
    const vo = (cfg) => cfg.clientPorts[0].basePort + 2;
    const { pair, cfgs } = await tunnels(t, base, {
      relayMode,
      hostExtra: (c) => ({ target: vo(c) }),
      guestExtra: (c) => ({ bind: vo(c) }),
      hooks: { onTcpData: (id, d, inbound) => seen.push([id[0], d.toString(), inbound]) },
    });
    const echo = (tag, port) => new Promise((r) => {
      const s = net.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => c.write(`${tag}:${d}`)); });
      t.after(() => s.close());
      s.listen(port, '127.0.0.1', r);
    });
    await echo('host', cfgs[0].serverPorts.basePort);
    await echo('vo', vo(cfgs[0]));
    const ask = async (port, text) => {
      const s = net.connect(port, '127.0.0.1');
      let got = '';
      s.on('data', (d) => { got += d; });
      s.write(text);
      await until(() => got, text);
      return { got, s };
    };
    const main = await ask(cfgs[1].serverPorts.basePort, 'a');
    const extra = await ask(vo(cfgs[1]), 'b');
    assert.deepEqual([main.got, extra.got], ['host:a', 'vo:b']);
    assert.deepEqual(seen, [['g', 'a', true], ['g', 'host:a', false], ['x', 'b', true], ['x', 'vo:b', false]]);
    const closed = new Promise((r) => { main.s.on('close', r); });
    extra.s.destroy();
    await until(() => pair[0].tcpSockets.size === 1, 'only the extra link closes');
    pair[1].stop();
    await closed;
    const free = net.createServer();
    await new Promise((r, j) => { free.on('error', j); free.listen(vo(cfgs[1]), '127.0.0.1', r); });
    free.close();
  }
});

test('tunnel: an unexpected extra link is closed, and a busy extra port leaves the players connected', async (t) => {
  const { cfgs } = await tunnels(t, PORT + 800, { relayMode: false, guestExtra: (c) => ({ bind: c.clientPorts[0].basePort + 2 }) });
  const s = net.connect(cfgs[1].clientPorts[0].basePort + 2, '127.0.0.1');
  s.on('error', () => {});
  await new Promise((r) => { s.on('close', r); });

  const warn = t.mock.method(console, 'warn', () => {});
  const busy = net.createServer();
  await new Promise((r) => { busy.listen(PORT + 890, '127.0.0.1', r); });
  t.after(() => busy.close());
  const { pair } = await tunnels(t, PORT + 860, { relayMode: false, guestExtra: () => ({ bind: PORT + 890 }) });
  assert.equal(pair[1].failed, false);
  assert.equal(pair[1].tcpServer.listening, true);
  assert.equal(warn.mock.callCount(), 1);
});

// --- Lead Observer ---

test('lead: pan, zoom and rotation go into its next turn, the same for both players and the viewers', async (t) => {
  const sent = [];
  const m = await match(t, { name: 'LeadObs', ready: null, history: { append() {} }, onTurn: (n, frame) => sent.push([n, frame]) });
  let n = await m.load();
  m.vo.moveCamera({ target: { x: 10, y: 20 } });
  await m.both(n++);
  assert.equal(m.host.got(n - 1).length, 0, 'not before the match has begun');
  await m.both(n++, BEGIN, BEGIN);
  assert.equal(m.host.got(n - 1).payload.toString('hex'), '100d', 'the match itself comes first');
  const next = async () => {
    await m.both(n++);
    const { payload } = m.host.got(n - 1);
    assert.deepEqual(m.guest.got(n - 1).payload, payload);
    assert.deepEqual(wire.parseTurn(sent.at(-1)[1]).payload, payload);
    assert.equal(sent.at(-1)[0], n - 1);
    return payload.length ? wire.plainCamera(payload) : null;
  };
  assert.deepEqual(await next(), { target: { x: 10, y: 20 } });
  assert.equal(await next(), null, 'once');
  // Several moves between two turns: the newest of each field, in one event.
  m.vo.moveCamera({ target: { x: 11, y: 20 }, distance: 34 });
  m.vo.moveCamera({ target: { x: 12.5, y: 20 } });
  m.vo.moveCamera({ pitch: 1300 });
  assert.deepEqual(await next(), { target: { x: 12.5, y: 20 }, distance: 34, pitch: 1300 });
  // The Caster's PC always sends the whole camera; only what changed is passed on.
  m.vo.moveCamera({ target: { x: 12.5, y: 20 }, distance: 34, pitch: 1300, yaw: 700 });
  assert.deepEqual(await next(), { yaw: 700 });
  m.vo.moveCamera({ target: { x: 12.5, y: 20 }, distance: 34, pitch: 1300, yaw: 700 });
  assert.equal(await next(), null);
  // Every field can change again and again, also when nothing else does.
  for (const fields of [{ distance: 30 }, { distance: 29.5 }, { pitch: 1200 }, { pitch: 1100 }, { yaw: 650 }, { yaw: 600 }, { target: { x: 12.5, y: 21 } }]) {
    m.vo.moveCamera(fields);
    assert.deepEqual(await next(), fields);
  }
  m.vo.moveCamera({ yaw: 1 });
  m.vo.releaseCamera();
  assert.equal(await next(), null, 'released');
  assert.equal(m.host.got(J + 2).length, 0, 'never says it is ready');
});

test('lead: a flood of moves, or none, does not change when turns are answered', async (t) => {
  const m = await match(t, { ready: null });
  let n = await m.load();
  await m.both(n++, BEGIN, BEGIN);
  const longest = async (each) => {
    let worst = 0;
    for (let i = 0; i < 150; i++, n++) {
      each(i);
      const at = performance.now();
      m.host.turn(n);
      while (!(m.host.got(n) && m.guest.got(n))) await new Promise((r) => { setImmediate(r); });
      worst = Math.max(worst, performance.now() - at);
    }
    return worst;
  };
  const without = await longest(() => {});
  const flood = await longest((i) => { for (let k = 0; k < 200; k++) m.vo.moveCamera({ target: { x: i, y: k } }); });
  assert.ok(without < 150 && flood < 150, `${without.toFixed(1)} and ${flood.toFixed(1)} ms`);
  assert.deepEqual(wire.plainCamera(m.host.got(n - 1).payload), { target: { x: 149, y: 199 } });
});

test('tunnel: two extra links, one per observer', async (t) => {
  const port = (c, i) => c.clientPorts[0].basePort + 2 + 2 * i;
  const { cfgs } = await tunnels(t, PORT + 900, {
    relayMode: false, hostExtra: (c) => [{ target: port(c, 0) }, { target: port(c, 1) }], guestExtra: (c) => [{ bind: port(c, 0) }, { bind: port(c, 1) }],
  });
  for (const i of [0, 1]) {
    const s = net.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => c.write(`vo${i}:${d}`)); });
    t.after(() => s.close());
    await new Promise((r) => { s.listen(port(cfgs[0], i), '127.0.0.1', r); });
  }
  for (const i of [1, 0]) {
    const s = net.connect(port(cfgs[1], i), '127.0.0.1');
    let got = '';
    s.on('data', (d) => { got += d; });
    s.write('hi');
    await until(() => got === `vo${i}:hi`, `link ${i}`);
    s.destroy();
  }
});
