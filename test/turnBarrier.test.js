'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { TurnBarrier } = require('../src/net/turnBarrier');
const { buildTurn, buildShort, OP } = require('../src/net/sc2Wire');

const turn = (n, { hash = n & 0xffff, payload } = {}) => buildTurn({ seq: n & 0xffff, ack: 0, sender: 7, hash, payload });
const ack = (n) => buildShort(OP.TURN_ACK, { seq: n, ack: n, sender: 7 });
const joined = (parts) => Buffer.concat(parts);

test('barrier: passes everything through unchanged and reports the newest turns and hashes', () => {
  const b = new TurnBarrier();
  const bytes = joined([turn(1), ack(1), turn(2)]);
  assert.deepStrictEqual(b.outgoing('h1', bytes), [bytes]);
  b.incoming('h1', joined([turn(1), turn(2, { hash: 99 }), turn(3)]));
  assert.deepStrictEqual(b.report(), { sent: 2, received: 3, recent: [[1, 1, 1], [2, 2, 99]] });
});

test('barrier: holds turns after the agreed one, in order with what follows, and releases every byte', () => {
  const b = new TurnBarrier();
  b.outgoing('h1', turn(10));
  b.hold(12);
  const frames = [turn(11), ack(5), turn(12), turn(13, { payload: Buffer.from('abc') }), ack(6), turn(14)];
  const passed = frames.flatMap((f) => b.outgoing('h1', f));
  assert.deepStrictEqual(joined(passed), joined(frames.slice(0, 3)));
  assert.strictEqual(b.report().sent, 14); // sent by SC2, but not passed on
  assert.deepStrictEqual(joined(b.release().map(([, bytes]) => bytes)), joined(frames.slice(3)));
  assert.deepStrictEqual(b.outgoing('h1', turn(15)), [turn(15)]);
});

test('barrier: no byte is lost, doubled or moved, wherever the stream is cut and the hold starts or ends', () => {
  const stream = joined([1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => [turn(n, { payload: Buffer.alloc(n * 3, n) }), ack(n)]));
  for (let size = 1; size < 60; size += 7) {
    for (const [from, to] of [[1, 6], [2, 9], [3, 5]]) {
      const b = new TurnBarrier();
      const out = [];
      let i = 0;
      for (let at = 0; at < stream.length; at += size, i++) {
        if (i === from + 5 && b.sent !== null) b.hold(b.sent + 1);
        if (i === to + 12 && b.stopTurn !== null) out.push(...b.release().map(([, x]) => x));
        out.push(...b.outgoing('h1', stream.subarray(at, at + size)));
      }
      if (b.stopTurn !== null) out.push(...b.release().map(([, x]) => x));
      assert.deepStrictEqual(joined(out), stream, `chunks of ${size}, hold ${from}-${to}`);
    }
  }
});

test('barrier: turn numbers go on across the 16-bit wrap', () => {
  const b = new TurnBarrier();
  for (let n = 1; n < 0x10003; n += 0x3fff) b.outgoing('h1', turn(n));
  b.outgoing('h1', turn(0xffff));
  b.hold(0x10000);
  assert.strictEqual(b.outgoing('h1', turn(0x10000)).length, 1);
  assert.strictEqual(b.outgoing('h1', turn(0x10001)).length, 0);
  assert.strictEqual(b.report().sent, 0x10001);
});

test('barrier: unknown bytes or a closed link during a hold are an error, not a silent loss', () => {
  const b = new TurnBarrier();
  b.outgoing('h1', turn(1));
  b.outgoing('h1', Buffer.alloc(20, 0x3f)); // outside a hold: passed on, and framing goes on after it
  b.outgoing('h1', turn(2));
  assert.strictEqual(b.report().sent, 2);
  b.hold(2);
  assert.deepStrictEqual(b.outgoing('h1', Buffer.alloc(20, 0x3f)), []);
  assert.throws(() => b.release(), /could not follow/i);

  const c = new TurnBarrier();
  c.outgoing('h1', turn(1));
  c.hold(1);
  c.outgoing('h1', turn(2));
  c.close('h1');
  assert.throws(() => c.report(), /closed while turns were held back/);
});

test('barrier: after a reset, late bytes of the old SC2s do not count', () => {
  let now = 0;
  const b = new TurnBarrier({ now: () => now });
  b.incoming('g1', turn(50));
  b.reset();
  b.incoming('g1', turn(51));
  assert.strictEqual(b.received, null);
  now = 40;
  assert.strictEqual(b.quietMs, 40);
  b.incoming('g2', turn(1));
  assert.deepStrictEqual([b.received, b.quietMs], [1, 0]);
});
