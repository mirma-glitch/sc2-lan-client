'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const fixtures = require('./fixtures/wire/frames.json');

const { OP, ROLE, LEAVE_REASON, FrameSplitter } = wire;
const F = Object.fromEntries(Object.entries(fixtures.frames).map(([k, hex]) => [k, Buffer.from(hex, 'hex')]));
const camera = Object.fromEntries(Object.entries(fixtures.camera).map(([k, hex]) => [k, Buffer.from(hex, 'hex')]));
const hex = (frames) => frames.map((f) => f.toString('hex'));
const SENDER = 0x89abcdef;

/** Small deterministic generator, so that a failing split can be repeated. */
function random(seed) {
  let s = seed;
  return (max) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 8) % max; };
}

test('bit fields survive every offset and width', () => {
  for (let pos = 0; pos < 8; pos++) for (const width of [1, 5, 8, 11, 16, 32]) {
    const b = Buffer.alloc(8, 0xff);
    const value = Math.floor(0x9e3779b9 / 2 ** (32 - width));
    wire.putBits(b, pos, width, value);
    assert.equal(wire.bitsAt(b, pos, width), value);
    wire.putBits(b, pos, width, 2 ** width - 1);
    assert.ok(b.every((x) => x === 0xff), 'neighbouring bits are untouched');
  }
});

test('captured plain turns parse and rebuild byte for byte', () => {
  const turns = Object.entries(F).filter(([k]) => /^turn(?!Ack|Relayed)/.test(k));
  assert.equal(turns.length, 12);
  for (const [name, f] of turns) {
    const t = wire.parseTurn(f);
    assert.equal(t.relayed || t.roster, false, name);
    assert.deepEqual(wire.buildTurn(t), f, name);
    assert.equal(wire.frameLength(f), f.length, name);
  }
});

test('the state hash starts at bit 83 and does not disturb its neighbours', () => {
  const f = wire.buildTurn({ seq: 0, ack: 0, sender: 0, hash: 0xffff });
  assert.equal(f.toString('hex'), '0b000000000000000000f8ff070000');
  const t = wire.parseTurn(wire.buildTurn({ seq: 7, ack: 8, sender: 0xffffffff, hash: 0x1234, payload: Buffer.alloc(0x7ff, 1) }));
  assert.deepEqual([t.seq, t.ack, t.sender, t.hash, t.length], [7, 8, 0xffffffff, 0x1234, 0x7ff]);
});

test('relayed turns are read 4 bits later', () => {
  const empty = wire.parseTurn(F.turnRelayed);
  assert.equal(empty.relayed, true);
  assert.equal(empty.payload.length, 0);
  const ready = wire.parseTurn(F.turnRelayedPayload);
  assert.equal(ready.relayed, true);
  assert.equal(ready.payload.toString('hex'), '00210100');
});

test('sequence numbers wrap at 16384 and 65536', () => {
  for (const [seq, first] of [[16383, 0x0b], [16384, 0x4b], [65535, 0xcb], [0, 0x0b]]) {
    const f = F[`turnSeq${seq}`];
    assert.equal(f[0], first);
    assert.equal(wire.opcode(f), OP.TURN);
    assert.equal(wire.seqOf(f), seq);
    assert.equal(wire.ackOf(f), seq);
  }
  assert.equal(wire.next(65535), 0);
  assert.equal(wire.newer(0, 65535), true);
  assert.equal(wire.newer(65535, 0), false);
  assert.equal(wire.newer(5, 5), false);
  assert.equal(wire.unwrap(0, 65535), 65536);
  assert.equal(wire.unwrap(65535, 65536), 65535);
  assert.equal(wire.unwrap(2, 3 * 65536 + 1), 3 * 65536 + 2);
});

test('header-only, load and leave frames rebuild byte for byte', () => {
  for (const [name, op] of [['sessionAck', OP.SESSION_ACK], ['turnAck', OP.TURN_ACK], ['loadAck', OP.LOAD_ACK],
    ['keepalive', OP.KEEPALIVE], ['keepaliveReply', OP.KEEPALIVE_REPLY]]) {
    const f = F[name];
    assert.deepEqual(wire.buildShort(op, { seq: wire.seqOf(f), ack: wire.ackOf(f), sender: wire.senderOf(f) }), f, name);
  }
  assert.throws(() => wire.buildShort(OP.TURN, { seq: 0, ack: 0, sender: 0 }), RangeError);
  const load = wire.parseLoad(F.load);
  assert.equal(load.value.toString('hex'), '058200000006');
  assert.deepEqual(wire.buildLoad(load), F.load);
  assert.throws(() => wire.buildLoad({ ...load, value: Buffer.alloc(5) }), RangeError);
});

test('12 carries both member fields, the last turn and the reason', () => {
  const expected = {
    leaveHost: { memberCode: 1, member: 1, lastTurn: 143, reason: LEAVE_REASON.LEFT, seq: 3 },
    leaveGuest: { memberCode: 3, member: 2, lastTurn: 162, reason: LEAVE_REASON.LEFT, seq: 0 },
    leaveDropped: { memberCode: 3, member: 2, lastTurn: 138, reason: LEAVE_REASON.DROPPED, seq: 4 },
  };
  for (const [name, fields] of Object.entries(expected)) {
    const { ack, sender, ...rest } = wire.parseLeave(F[name]);
    assert.deepEqual(rest, fields, name);
    assert.deepEqual(wire.buildLeave({ ...rest, ack, sender }), F[name], name);
  }
  // Host reports the lost Guest: the member is not the sender
  assert.equal(wire.parseLeave(F.leaveDropped).member, 2);
  assert.throws(() => wire.buildLeave({ seq: 0, ack: 0, sender: 1, memberCode: 32, member: 1, lastTurn: 0 }), RangeError);
});

test('hello rebuilds byte for byte', () => {
  const h = wire.parseHello(F.hello);
  assert.equal(h.port > 0, true);
  assert.deepEqual(wire.buildHello(h), F.hello);
  assert.throws(() => wire.buildHello({ ...h, port: 65536 }), RangeError);
});

test('07 with captured names of 8, 15, 31 and 32 bytes', () => {
  const names = {
    viewerJoin: 'Observer', joinKorean: '나는관전자',
    join31: 'MaximilianTheThird_1234567890ab', join32: 'abcdefghijklmnopqrstuvwxyz012345',
  };
  for (const [key, name] of Object.entries(names)) {
    const j = wire.parseJoin(F[key]);
    assert.equal(j.name, name);
    assert.equal(j.identity1, j.sender);
    assert.equal(j.role, key === 'viewerJoin' ? ROLE.OBSERVER : ROLE.PLAYER);
    assert.equal(wire.frameLength(F[key]), F[key].length);
    const built = wire.buildJoin(j);
    j.afterName.copy(built, 47 + Buffer.byteLength(name)); // arbitrary bytes that differ per PC start
    assert.deepEqual(built, F[key], key);
  }
});

test('07 with every name length from 1 to 32, and clan tags', () => {
  const names = Array.from({ length: 32 }, (_, i) => 'N'.repeat(i + 1)).concat('[ABC] Käse★', '<한국> 선수');
  for (const name of names) {
    const f = wire.buildJoin({ sender: SENDER, identity2: 0xfedcba98, port: 5683, name });
    const bytes = Buffer.byteLength(name);
    assert.equal(f.length, 64 + bytes);
    assert.equal(wire.bitsAt(f, wire.at(45, 3), 8), bytes);
    const j = wire.parseJoin(f);
    assert.deepEqual([j.name, j.sender, j.identity2, j.port, j.role], [name, SENDER, 0xfedcba98, 5683, ROLE.OBSERVER]);
    assert.deepEqual([f[40], f[41]], [5683 >> 7, 5683 & 0x7f]);
    assert.equal(wire.frameLength(Buffer.concat([f, F.turnEmpty])), f.length);
  }
  for (const name of ['', 'N'.repeat(33), '가'.repeat(11)]) {
    assert.throws(() => wire.buildJoin({ sender: 1, identity2: 1, port: 1, name }), RangeError);
  }
});

test('a roster turn is rewritten to the viewer exactly as SC2 accepted it', () => {
  const before = Buffer.from(F.roster);
  assert.equal(wire.parseRoster(F.roster).name, 'Observer');
  assert.deepEqual(wire.rewriteRoster(F.roster, F.viewerJoin), F.viewerRoster);
  assert.deepEqual(F.roster, before, 'the stored frame is not modified');
  assert.equal(wire.parseRoster(F.memberJoinedNext).name, 'LeadObs');
  assert.throws(() => wire.rewriteRoster(F.memberJoinedNext, F.viewerJoin), /different names/);
  assert.throws(() => wire.rewriteRoster(F.turnEmpty, F.viewerJoin), RangeError);
});

test('09 ends at the next header, with and without its optional byte', () => {
  assert.equal(F.lobby.length, 950 + (59 + 1) + (59 + 31));
  assert.equal(F.lobbyShort.length, 950 + (59 + 14) + (59 + 32) - 1);
  for (const [frame, following] of [[F.lobby, F.lobbyNext], [F.lobbyShort, F.lobbyShortNext], [F.memberJoined, F.memberJoinedNext]]) {
    assert.equal(wire.frameLength(frame), 0, 'undecided until the next header is there');
    assert.equal(wire.frameLength(Buffer.concat([frame, following.subarray(0, 10)])), 0);
    assert.equal(wire.frameLength(Buffer.concat([frame, following])), frame.length);
    const other = Buffer.from(following);
    wire.putBits(other, 51, 32, SENDER);
    assert.equal(wire.frameLength(Buffer.concat([frame, other])), 0, "another sender's header is no boundary");
  }
});

test('09 also ends at a keepalive or at a turn past 16384', () => {
  const sender = wire.senderOf(F.lobby);
  for (const following of [
    wire.buildShort(OP.KEEPALIVE, { seq: 3, ack: 2, sender }),
    wire.buildTurn({ seq: 16384, ack: 16384, sender, hash: 1 }),
  ]) assert.equal(wire.frameLength(Buffer.concat([F.lobby, following])), F.lobby.length);
});

test('any chunking gives the same frames', () => {
  const frames = [F.helloReply, F.lobby, F.lobbyNext, F.turnPause, F.roster, F.keepalive, F.load, F.turnRelayedPayload,
    F.join32, F.leaveDropped, F.turnSeq16384, F.turnSeq65535];
  const stream = Buffer.concat(frames);
  const whole = new FrameSplitter();
  assert.deepEqual(hex(whole.push(stream)), hex(frames));
  assert.equal(whole.pending, 0);
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed);
    const s = new FrameSplitter();
    const out = [];
    const largest = [1, 7, 40, 700][seed % 4];
    for (let i = 0; i < stream.length;) {
      const n = 1 + rnd(largest);
      out.push(...s.push(stream.subarray(i, i + n)));
      i += n;
    }
    assert.deepEqual(hex(out), hex(frames), `seed ${seed}`);
  }
});

test('the splitter returns copies and holds back incomplete frames', () => {
  const s = new FrameSplitter();
  const chunk = Buffer.concat([F.turnPause, F.turnResume.subarray(0, 16)]);
  const [first] = s.push(chunk);
  chunk.fill(0);
  assert.deepEqual(first, F.turnPause);
  assert.equal(s.pending, 16);
  assert.deepEqual(s.push(Buffer.alloc(0)), []);
  assert.deepEqual(hex(s.push(F.turnResume.subarray(16))), hex([F.turnResume]));
});

test('unknown opcodes and endless frames stop the splitter', () => {
  assert.throws(() => wire.frameLength(Buffer.from([0x3f])), /unknown opcode 0x3f/);
  const s = new FrameSplitter();
  assert.throws(() => s.push(Buffer.concat([F.turnEmpty, Buffer.from([0x08, 0, 0])])), (err) => {
    assert.match(err.message, /unknown opcode 0x08/);
    assert.deepEqual(hex(err.frames), hex([F.turnEmpty]));
    return true;
  });
  assert.throws(() => s.push(F.turnEmpty), /unknown opcode 0x08/);
  const endless = new FrameSplitter();
  endless.push(F.lobby);
  assert.throws(() => endless.push(Buffer.alloc(wire.MAX_PENDING)), /no frame end/);
});

test('truncated or wrong frames are never parsed', () => {
  assert.equal(wire.frameLength(Buffer.alloc(0)), 0);
  const parsers = [
    [wire.parseTurn, F.turnPause], [wire.parseTurn, F.turnRelayedPayload], [wire.parseRoster, F.roster],
    [wire.parseHello, F.hello], [wire.parseJoin, F.join32], [wire.parseLoad, F.load], [wire.parseLeave, F.leaveHost],
  ];
  for (const [parse, f] of parsers) {
    assert.ok(parse(f));
    for (let n = 0; n < f.length; n++) {
      assert.equal(parse(f.subarray(0, n)), null, `${parse.name} at ${n} bytes`);
      assert.equal(wire.frameLength(f.subarray(0, n)), 0, `frameLength of ${parse.name} at ${n} bytes`);
    }
    assert.equal(parse(Buffer.concat([f, Buffer.alloc(1)])), null, `${parse.name} with an extra byte`);
    const wrongOpcode = Buffer.from(f);
    wrongOpcode[0] = OP.SESSION_ACK;
    assert.equal(parse(wrongOpcode), null, `${parse.name} with another opcode`);
  }
  for (const length of [0, 33]) { // a name length SC2 never accepts, in a frame of matching size
    const join = Buffer.concat([F.join32, Buffer.alloc(1)]).subarray(0, 64 + length);
    wire.putBits(join, wire.at(45, 3), 8, length);
    assert.equal(wire.parseJoin(join), null);
  }
});

test('builders refuse values that do not fit', () => {
  const turn = { seq: 0, ack: 0, sender: 0, hash: 0 };
  for (const bad of [{ seq: 65536 }, { ack: -1 }, { sender: 2 ** 32 }, { hash: 1.5 }, { hash: undefined }, { payload: Buffer.alloc(2048) }]) {
    assert.throws(() => wire.buildTurn({ ...turn, ...bad }), RangeError);
  }
});

test('turn events: pause, resume, menu, start, load and match begin', () => {
  const kindOf = (f) => wire.eventKind(wire.parseTurn(f).payload);
  assert.deepEqual(
    [F.turnPause, F.turnResume, F.turnMenuOpen, F.turnMenuClose, F.turnStart, F.turnLoaded, F.turnMatchBegin, F.turnEmpty].map(kindOf),
    ['pause', 'resume', 'menuOpen', 'menuClose', 'start', 'loaded', 'matchBegin', null],
  );
  const kind = (h) => wire.eventKind(Buffer.from(h, 'hex'));
  assert.equal(kind('100d31023803'), 'matchBegin', 'other events may follow');
  assert.equal(kind(fixtures.camera.move), 'camera');
  for (const h of ['', '0f', '10', '0410', '0200', '00220100', '100eb82e', 'b11f']) assert.equal(kind(h), null, h);
});

test('the state blob is the shared ending of both payloads', () => {
  // A made-up blob with the real sizes: the frame headers and the 5-byte prefix are captured.
  const rnd = random(7);
  const blob = Buffer.concat([Buffer.from('100eb82e', 'hex'), Buffer.from(Array.from({ length: 1093 }, () => rnd(256)))]);
  const host = wire.parseTurn(Buffer.concat([F.blobTurnHostHeader, blob]));
  const guest = wire.parseTurn(Buffer.concat([F.blobTurnGuestHeader, F.blobGuestPrefix, blob]));
  assert.deepEqual([host.length, guest.length], [1097, 1102]);
  assert.deepEqual(wire.sharedEnding(host.payload, guest.payload), blob);
  assert.deepEqual(wire.sharedEnding(guest.payload, host.payload), blob);
  assert.deepEqual(wire.sharedEnding(blob, blob), blob);
  const a = Buffer.concat([Buffer.from([1, 2, 3]), blob]);
  const b = Buffer.concat([Buffer.from([9]), blob]);
  assert.deepEqual(wire.sharedEnding(a, b), blob, 'both have a prefix');
  assert.equal(wire.sharedEnding(Buffer.from([1]), Buffer.from([2])), null);
  assert.equal(wire.sharedEnding(Buffer.alloc(0), blob), null);
});

test('captured camera events decode and encode byte for byte', () => {
  for (const [name, p] of Object.entries(camera)) assert.deepEqual(wire.encodeCamera(wire.decodeCamera(p)), p, name);
  const fields = (p) => Object.keys(wire.decodeCamera(p)).join();
  assert.equal(fields(camera.move), 'target,follow');
  assert.equal(fields(camera.zoom), 'distance,pitch,follow');
  assert.equal(fields(camera.pitch), 'pitch,follow');
  assert.equal(fields(camera.rotate), 'yaw,follow');
  assert.equal(fields(camera.full), 'target,distance,pitch,yaw,follow');
  assert.deepEqual([camera.move.length, camera.zoom.length, camera.rotate.length, camera.full.length], [6, 6, 4, 12]);
});

test('camera moves use 8.8 fixed point, and every field combination round-trips', () => {
  assert.equal(wire.encodeCamera({ target: { x: 88.5, y: 86 } }).toString('hex'), 'b15880560000');
  const all = { target: { x: 255.99609375, y: 0 }, distance: 34, pitch: 65535, yaw: 1024, reason: 9, follow: true };
  const keys = Object.keys(all);
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    const e = Object.fromEntries(keys.filter((_, i) => mask & (1 << i)).map((k) => [k, all[k]]));
    assert.deepEqual(wire.decodeCamera(wire.encodeCamera(e)), { follow: false, ...e });
  }
  for (const bad of [{ target: { x: 256, y: 0 } }, { target: { x: -1, y: 0 } }, { target: { x: 1 } }, { yaw: 65536 }, { distance: NaN }]) {
    assert.throws(() => wire.encodeCamera(bad), RangeError);
  }
});

test('damaged camera events are refused', () => {
  for (const [name, p] of Object.entries(camera)) {
    for (let n = 0; n < p.length; n++) assert.equal(wire.decodeCamera(p.subarray(0, n)), null, `${name} at ${n} bytes`);
    assert.equal(wire.decodeCamera(Buffer.concat([p, Buffer.alloc(1)])), null, `${name} with an extra byte`);
    const padded = Buffer.from(p);
    padded[p.length - 1] |= 0x80;
    assert.equal(wire.decodeCamera(padded), null, `${name} with non-zero padding`);
  }
  assert.equal(wire.decodeCamera(F.turnPause.subarray(15)), null);
});

test('offer: session value and TCP port are read and the port can be replaced', () => {
  const offer = Buffer.alloc(100, 0xff);
  offer[0] = 0x04;
  wire.putBits(offer, wire.at(20, 4), 32, 0x89abcdef);
  offer.writeUInt16BE(5679, 42);
  assert.deepEqual(wire.parseOffer(offer), { session: 0x89abcdef, port: 5679 });
  const moved = wire.withOfferPort(offer, 40001);
  assert.deepEqual(wire.parseOffer(moved), { session: 0x89abcdef, port: 40001 });
  assert.equal(offer.readUInt16BE(42), 5679, 'the original is not modified');
  assert.equal(wire.parseOffer(offer.subarray(0, 43)), null);
  assert.equal(wire.parseOffer(Buffer.alloc(100, 1)), null);
  assert.throws(() => wire.withOfferPort(Buffer.alloc(4), 1), RangeError);
});

// --- Resumed matches ----------------------------------------------------------------------------

const resumed = require('./fixtures/wire/resumed.json');
const bytes = (s) => Buffer.from(s, 'hex');

test('load channel: texts of any length are framed, however the bytes are cut', () => {
  for (const [name, text] of [['startingFromFrame', 'Starting from frame 6000'], ['humanstartTakeover', 'Humanstart takeover']]) {
    const stream = bytes(resumed.streams[name]);
    const whole = new wire.FrameSplitter().push(stream);
    assert.equal(whole.length, 3, name);
    assert.deepEqual(Buffer.concat(whole), stream, 'nothing lost or left over');
    const load = wire.parseLoad(whole[1]);
    assert.deepEqual([load.text, load.value], [text, null]);
    for (let size = 1; size < 20; size++) {
      const splitter = new wire.FrameSplitter();
      const frames = [];
      for (let i = 0; i < stream.length; i += size) frames.push(...splitter.push(stream.subarray(i, i + size)));
      assert.deepEqual([frames, splitter.pending], [whole, 0], `${name} in pieces of ${size}`);
    }
  }
});

test('load channel: every body size keeps the stream in step; progress and text are told apart', () => {
  for (const size of [1, 4, 5, 6, 100, 255]) {
    const body = Buffer.alloc(size);
    const frame = Buffer.concat([F.load.subarray(0, 11), Buffer.from([size]), body]);
    const splitter = new wire.FrameSplitter();
    assert.deepEqual(splitter.push(Buffer.concat([frame, F.turnEmpty])), [frame, F.turnEmpty], `body of ${size}`);
    assert.equal(wire.parseLoad(frame).value, null, 'not progress');
    assert.equal(wire.parseLoad(frame.subarray(0, -1)), null, 'truncated');
    assert.equal(wire.parseLoad(Buffer.concat([frame, Buffer.alloc(1)])), null, 'too long');
  }
  assert.equal(wire.parseLoad(F.load).text, null);
  assert.equal(wire.parseLoad(F.load).value.length, 6);
  assert.throws(() => wire.buildLoad({ ...wire.parseLoad(F.load), value: Buffer.alloc(6) }), RangeError);
});

test('lobby seed: each join continues a CRC-32 over the member\'s own seed', () => {
  for (const [before, afterName, after] of resumed.seedChains) {
    assert.equal(wire.nextLobbySeed(wire.memberSeed(bytes(afterName)), before), after);
  }
  assert.throws(() => wire.memberSeed(Buffer.alloc(4)), RangeError);
});

test('lobby seed: a resumed lobby\'s seed for the next member follows from what the Guest got', () => {
  const [toGuest, guestRoster, toObserver] = ['toGuest', 'guestRoster', 'toObserver'].map((k) => bytes(resumed.lobby[k]));
  const guest = wire.parseRoster(guestRoster);
  assert.equal(guest.name, wire.resumedName(guest.name.slice(3)));
  const next = wire.nextLobbySeed(wire.memberSeed(guest.afterName), wire.parseLobbySeed(toGuest));
  assert.equal(next, wire.parseLobbySeed(toObserver));
  assert.deepEqual(wire.withLobbySeed(toObserver, next), toObserver, 'packed as SC2 packs it');
  for (const seed of [0, 1, 0x80000000, 0xffffffff]) assert.equal(wire.parseLobbySeed(wire.withLobbySeed(toGuest, seed)), seed);
  assert.equal(wire.parseLobbySeed(F.turnEmpty), null);
  assert.throws(() => wire.withLobbySeed(F.turnEmpty, 1), RangeError);
  assert.throws(() => wire.withLobbySeed(toGuest, 2 ** 32), RangeError);
});

test('roster: in a resumed lobby the viewer\'s own foo<port> name is put in', () => {
  const name = wire.resumedName(5663);
  assert.equal(name, 'foo5663');
  const join = wire.buildJoin({ sender: 0x1234, identity2: 0x5678, port: 5743, name });
  for (const source of [F.roster, bytes(resumed.lobby.guestRoster), bytes(resumed.roster)]) {
    const frame = wire.rewriteRoster(source, join);
    const [was, now, mine] = [wire.parseRoster(source), wire.parseRoster(frame), wire.parseJoin(join)];
    assert.deepEqual([now.name, now.identity1, now.identity2, now.afterName], [name, mine.identity1, mine.identity2, mine.afterName]);
    assert.deepEqual([now.seq, now.ack, now.sender, now.hash, now.port], [was.seq, was.ack, was.sender, was.hash, was.port]);
    assert.deepEqual(new wire.FrameSplitter().push(Buffer.concat([frame, F.turnEmpty])), [frame, F.turnEmpty]);
  }
  for (const other of ['foo', 'foo0', 'foo5663x', 'Someone']) {
    assert.throws(() => wire.rewriteRoster(F.roster, wire.buildJoin({ sender: 1, identity2: 2, port: 3, name: other })), /different names/);
  }
});
