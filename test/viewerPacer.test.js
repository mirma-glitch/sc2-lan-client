'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const { ViewerPacer, normalValues, STAY_TURNS } = require('../src/net/viewerPacer');
const { ViewerFeed } = require('../src/net/viewerFeed');

// turn length: [units per turn, the spectator's ClientTurnBuffer], as the memory helper reports them
const LENGTHS = { 65: [265, 512], 78: [318, 0], 91: [371, 1472], 143: [583, 1024] };
const values = (turnMs, turn = 100) => ({ turnMs, perTurn: LENGTHS[turnMs][0], buffer: LENGTHS[turnMs][1], turn });
const pacer = (turnMs, turn) => new ViewerPacer(values(turnMs, turn));

// --- The decision -----------------------------------------------------------------------------------

/** Holds for `count` turns taken exactly on time, each with `ahead` turns waiting. */
function holds(p, count, ahead, from = p._turn ?? p.firstTurn) {
  const out = [];
  for (let n = from + 1; n <= from + count; n++) out.push(p.take(n * p.turnMs, n, ahead));
  return out;
}

test('pacer: on only for a spectator that is behind, by a turn more where SC2 is smooth by itself', () => {
  for (const [turnMs, needed] of [[65, 2], [78, 1], [91, 2], [143, 1]]) {
    assert.deepEqual(holds(pacer(turnMs), 40, needed - 1), Array(40).fill(0), `${turnMs} ms, keeping up`);
    const [first] = holds(pacer(turnMs), 1, needed);
    assert.ok(first > 0 && first < turnMs, `${turnMs} ms, behind: held for part of a turn`);
  }
});

test('pacer: a normal match has the values SC2 works out, and is paced once it is behind', () => {
  assert.deepEqual(normalValues(62, 174), { turnMs: 62, perTurn: 258, buffer: 0, turn: 175 });
  assert.deepEqual([100, 150].map((turnMs) => normalValues(turnMs, 0).perTurn), [413, 618]);
  for (const [turnMs, needed] of [[62, 2], [100, 1], [150, 1]]) {
    const p = () => new ViewerPacer(normalValues(turnMs, 99));
    assert.deepEqual(holds(p(), 40, needed - 1), Array(40).fill(0), `${turnMs} ms, keeping up`);
    assert.ok(holds(p(), 1, needed)[0] > 0, `${turnMs} ms, behind`);
  }
});

test('pacer: stays on for eight turns after the last waiting one, and comes back at once', () => {
  const p = pacer(78);
  const on = (ahead, count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      p.reserve = 0; // always wants more reserve here, so only the rule decides
      out.push(...holds(p, 1, ahead));
    }
    return out.map((ms) => ms > 0);
  };
  assert.deepEqual(on(1, 3), Array(3).fill(true));
  assert.deepEqual(on(0, STAY_TURNS + 3), [...Array(8).fill(true), false, false, false]);
  assert.deepEqual(on(1, 1), [true]);
  assert.deepEqual(on(-5, STAY_TURNS + 1).at(-1), false, 'a dry feed counts as not waiting');
});

test('pacer: lets SC2 catch up again once the reserve is large, whatever is waiting', () => {
  const p = pacer(78);
  assert.ok(holds(p, 1, 5)[0] > 0);
  assert.equal(p.take(102 * 78 + 70, 102, 5), 0, 'taken 70 ms late: the loops trail by most of a turn');
  assert.equal(p._refill, false);
});

test('pacer: a long standstill starts the turn timer again instead of counting as reserve for ever', () => {
  const p = pacer(78);
  holds(p, 5, 5);
  p.take(105 * 78 + 60000, 106, 5);
  for (let n = 107; n < 130; n++) {
    const ms = p.take(n * 78 + 60000, n, 5);
    assert.ok(ms >= 0 && ms < 78 && Math.abs(p.reserve) <= 78 * 2);
  }
});

test('pacer: turn numbers far beyond 16 bits give the same decisions', () => {
  const low = pacer(91, 100);
  const high = pacer(91, 65536 * 3 + 65530);
  assert.deepEqual(holds(high, 60, 3).map((x) => x > 0), holds(low, 60, 3).map((x) => x > 0));
});

test('pacer: refuses values it cannot work with', () => {
  for (const wrong of [{ turnMs: 0 }, { perTurn: undefined }, { perTurn: 0 }, { buffer: NaN }, { turn: null }]) {
    assert.throws(() => new ViewerPacer({ ...values(78), ...wrong }), /bad pacing values/);
  }
});

// --- With a model of SC2's main loop ----------------------------------------------------------------

/**
 * SC2 in whole-ms frames: clock rounded down, turn timer, loop budget, catch-up. `arrives(n)`: when
 * turn n is on this PC. Measured against the real one in probes/pace.
 */
function model(turnMs, { fps = 144, arrives, paced = true, seconds = 120, pause = [Infinity, 0], normal = false }) {
  const { perTurn, buffer } = normal ? normalValues(turnMs, 0) : values(turnMs);
  const add = Math.floor((perTurn * 4096) / 182);
  const p = new ViewerPacer({ turnMs, perTurn, buffer, turn: 0 });
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let [clock, before, budget, due, prev, loop, turn, there, still, trail, pictures] = Array(11).fill(0);
  let last = -turnMs;
  let dry = false;
  let shown = null;
  for (let t = 0.5; t < seconds * 1000; t += (1000 / fps) * (0.85 + 0.3 * random())) {
    const ms = Math.floor(t);
    clock += Math.floor(((ms - before) * 4096) / 1000);
    before = ms;
    if (clock - due > 4096) due = clock - 4096;
    for (;;) {
      if (budget < 4096) {
        if (ms - last >= turnMs && t >= there) {
          last = ms - last > 2 * turnMs ? ms : last + turnMs;
          turn += 1;
          let ahead = 0;
          while (ahead < 5 && arrives(turn + 1 + ahead) <= t) ahead += 1;
          const hold = paced ? p.take(t, turn, ahead) : 0;
          there = Math.max(arrives(turn + 1), t + (hold && hold + 8));
          budget += add;
          if (dry) { due = clock; dry = false; }
        } else if (due < clock) dry = true;
      }
      if (budget < 4096 || due > clock) break;
      budget -= 4096;
      prev = due;
      due += Math.floor((182 * 4096) / Math.max(4096, budget - (there <= t ? 0 : 4096) - Math.floor((add * buffer) / 4096)));
      loop += 1;
    }
    const picture = loop + Math.min(1, (clock - prev) / Math.max(1, due - prev));
    if (t > 8000 && !(t > pause[0] && t < pause[1])) {
      if (shown !== null && picture - shown[0] < 0.005) still += t - shown[1];
      pictures = t - 8000;
      trail += (t - turn * turnMs) * 0.001;
    }
    shown = [picture, t];
  }
  return { frozen: (100 * still) / pictures, turns: turn, trail };
}
const late = (turnMs, turns) => (n) => (n - turns) * turnMs; // here that many turns early

test('model: a spectator that is behind runs at full speed without standing still', () => {
  for (const turnMs of [65, 78, 91, 143]) {
    for (const fps of [60, 144, 240]) {
      const r = model(turnMs, { fps, arrives: late(turnMs, 14) });
      const least = turnMs === 143 ? (fps === 60 ? 1.5 : 0.2) : 0.05; // 143 ms: its buffer value leaves a rest
      assert.ok(r.frozen < least, `${turnMs} ms at ${fps} FPS: ${r.frozen.toFixed(2)}% frozen`);
      assert.ok(Math.abs(r.turns - 120000 / turnMs) < 3, `${turnMs} ms at ${fps} FPS: no growing delay`);
    }
  }
  for (const turnMs of [78, 143]) assert.ok(model(turnMs, { paced: false, arrives: late(turnMs, 14) }).frozen > 5, 'without pacing it does stand still');
});

test('model: a spectator that keeps up plays every turn exactly when it would without pacing', () => {
  for (const turnMs of [65, 78, 91, 143]) {
    for (const turns of [0.3, 0.6]) {
      const arrives = (n) => (n - turns) * turnMs + ((n * 7919) % 13);
      assert.deepEqual(model(turnMs, { arrives }), model(turnMs, { arrives, paced: false }), `${turnMs} ms, ${turns} turns early`);
    }
  }
});

test('model: normal matches without pacing stand still as much as the real SC2 did', () => {
  // turn length, FPS, turns early, measured with SC2 (probes/pace/norm.py)
  for (const [turnMs, fps, turns, measured] of [[62, 80, 14, 2.2], [62, 124, 14, 0.84], [100, 132, 14, 14.6], [150, 127, 14, 30.5], [150, 117, 0.3, 11.3], [100, 114, 0.3, 0]]) {
    const r = model(turnMs, { fps, normal: true, paced: false, arrives: late(turnMs, turns) });
    assert.ok(Math.abs(r.frozen - measured) < 1, `${turnMs} ms, ${turns} turns early: ${r.frozen.toFixed(2)}%, measured ${measured}%`);
  }
});

test('model: a spectator of a normal match that is behind runs evenly, at any turn length up to 100 ms', () => {
  for (const turnMs of [62, 65, 70, 78, 85, 91, 100]) {
    for (const fps of [60, 144, 240]) {
      const r = model(turnMs, { fps, normal: true, arrives: late(turnMs, 14) });
      assert.ok(r.frozen < (fps === 60 ? 0.4 : 0.1), `${turnMs} ms at ${fps} FPS: ${r.frozen.toFixed(2)}% frozen`);
      assert.ok(Math.abs(r.turns - 120000 / turnMs) < 3, `${turnMs} ms at ${fps} FPS: no growing delay`);
    }
  }
  // Longer turns also stand still for a spectator that keeps up. Pacing brings one that is behind back to that.
  for (const turnMs of [120, 143, 150]) {
    const [off, on, keepsUp] = [[14, false], [14, true], [0.3, false]].map(([turns, paced]) => model(turnMs, { normal: true, paced, arrives: late(turnMs, turns) }).frozen);
    assert.ok(on < off / 2 && on < keepsUp + 0.5, `${turnMs} ms: ${off.toFixed(1)}% -> ${on.toFixed(1)}%, keeping up ${keepsUp.toFixed(1)}%`);
  }
});

test('model: a spectator of a normal match that keeps up is not held', () => {
  for (const turnMs of [62, 78, 100, 150]) {
    const arrives = (n) => (n - 0.3) * turnMs + ((n * 7919) % 13);
    assert.deepEqual(model(turnMs, { normal: true, arrives }), model(turnMs, { normal: true, arrives, paced: false }), `${turnMs} ms`);
  }
});

test('model: after the feed ran dry, the spectator is behind and evenly paced again', () => {
  for (const turnMs of [78, 91]) {
    const arrives = (n) => (n * turnMs > 20000 && n * turnMs < 23000 ? 23000 : (n - 0.5) * turnMs);
    const r = model(turnMs, { arrives, pause: [19000, 27000] });
    assert.ok(r.frozen < 0.1, `${turnMs} ms: ${r.frozen.toFixed(2)}% frozen`);
  }
});

// --- In the feed ------------------------------------------------------------------------------------

const J = 100; // the viewer joins here; live from the next turn on
/** A joined feed with a fake SC2 and a fake clock. `sent`: Host's turns that went out. */
function joined(t, { live = J, turnMs = 78, pacing = {}, last = J + 40, resumed = true, members } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = { ms: 1000, sent: [], frames: [], ended: [] };
  const feed = new ViewerFeed({ turnMs, resumed, members, now: () => s.ms });
  feed._start = { joinTurn: live };
  feed._next = live + 1;
  for (const m of feed._all()) {
    m.link = {
      sender: 5, closed: false, socket: { end() {}, destroy() {} }, sendLeave() {},
      send: (f) => { if (m.name === 'host') { s.sent.push(wire.seqOf(f)); s.frames.push(f); } },
    };
  }
  feed.on('finished', (e) => s.ended.push(e));
  const push = (from, to, payload = Buffer.alloc(0)) => {
    for (let n = from; n <= to; n++) for (const member of ['host', 'guest']) feed.push({ type: 'turn', member, turn: n, frame: wire.buildTurn({ seq: n & 0xffff, ack: 0, sender: 5, hash: 0, payload }) });
  };
  const pass = (ms) => { for (let i = 0; i < ms; i++) { s.ms += 1; t.mock.timers.tick(1); } };
  const finished = (n) => feed._viewerFinished(wire.buildTurn({ seq: n & 0xffff, ack: 0, sender: 9, hash: 0 }));
  if (pacing) feed.startPacing({ ...values(turnMs, live), ...pacing });
  feed.limit = Infinity;
  if (last) push(live + 1, last);
  t.after(() => feed.stop());
  return Object.assign(s, { feed, push, pass, finished, take: () => s.sent.splice(0) });
}

test('feed: holds one turn for part of its length and nothing goes out beyond it', (t) => {
  const s = joined(t);
  assert.deepEqual(s.take(), [101], 'the first turn is not held');
  s.finished(101);
  s.finished(102); // SC2 took 101 and has all it needs
  assert.deepEqual(s.take(), []);
  s.pass(30);
  assert.deepEqual(s.take(), []);
  s.pass(20);
  assert.deepEqual(s.take(), [102]);
  s.pass(60);
  assert.deepEqual(s.take(), [], '103 waits for the next frame of SC2');
  s.finished(103);
  s.pass(50);
  assert.deepEqual(s.take(), [103]);
});

test('feed: a spectator that keeps up, a normal match and unknown values all get turns at once', (t) => {
  const keeps = joined(t, { last: null });
  for (let n = J + 1; n < J + 30; n++) { // each turn arrives after SC2 asked for it
    keeps.finished(n);
    assert.equal(keeps.feed._holdTimer, null);
    keeps.pass(40);
    keeps.push(n, n);
    assert.deepEqual(keeps.take(), [n]);
    keeps.pass(38);
  }
  for (const pacing of [null, { perTurn: undefined }]) {
    t.mock.timers.reset();
    const s = joined(t, { pacing });
    for (let n = J + 1; n < J + 20; n++) { s.finished(n); assert.equal(s.sent.at(-1), n + 1); }
  }
});

test('feed: a pacer that fails or talks nonsense is dropped for good, and the held turn goes out', (t) => {
  for (const broken of [() => { throw new Error('x'); }, () => NaN, () => undefined, () => 1e9, () => -1]) {
    t.mock.timers.reset();
    const s = joined(t);
    s.finished(101);
    assert.deepEqual(s.take(), [101], 'held');
    s.feed._pacer.take = broken;
    s.finished(102);
    assert.deepEqual(s.take(), [102, 103]);
    s.finished(103);
    assert.deepEqual([s.take(), s.feed._pacer, s.feed._holdTimer], [[104], null, null]);
  }
});

test('feed: if the timer never fires, the next record releases the turn', (t) => {
  const s = joined(t);
  s.finished(101);
  s.finished(102);
  s.take();
  clearTimeout(s.feed._holdTimer);
  s.push(J + 41, J + 41);
  assert.deepEqual(s.take(), [], 'not yet due');
  s.ms += 60;
  s.push(J + 42, J + 42);
  assert.deepEqual(s.take(), [102]);
});

test('feed: no hold outlives the viewer, the match or a new start', (t) => {
  const held = () => {
    t.mock.timers.reset();
    const s = joined(t);
    s.finished(101);
    s.finished(102);
    assert.ok(s.feed._holdTimer);
    s.take();
    return s;
  };
  const gone = (s) => {
    assert.deepEqual([s.feed._holdTimer, s.feed._hold], [null, null]);
    s.pass(5000);
    assert.deepEqual(s.take(), []);
  };
  for (const end of [(f) => f.stop(), (f) => f._fail(new Error('x')), (f) => f._finish(false)]) {
    const s = held();
    s.feed.on('failed', () => {});
    end(s.feed);
    gone(s);
    s.feed.startPacing(values(78));
    assert.equal(s.feed._pacer, null, 'and it cannot be started again');
  }
  const again = held();
  again.feed.startPacing(values(78, 102));
  assert.equal(again.feed._holdTimer, null);
});

test('feed: a hold is over after two turns, even if SC2 sends nothing more', (t) => {
  const s = joined(t);
  s.finished(101);
  s.finished(102);
  s.take();
  s.pass(43);
  assert.deepEqual(s.take(), [102]);
  s.pass(114);
  assert.deepEqual(s.take(), [103], 'as without pacing: one turn ahead of SC2');
  assert.deepEqual([s.feed._hold, s.feed._holdTimer], [null, null]);
});

test('feed: the end of a match comes through a paced feed', (t) => {
  const s = joined(t, { last: J + 6 });
  s.feed.push({ type: 'end' });
  for (let n = J + 1; n <= J + 6; n++) { s.finished(n); s.pass(78); }
  assert.deepEqual([s.sent.at(-1), s.ended], [J + 6, [{ cut: true }]]);
  assert.equal(s.feed._holdTimer, null);
});

test('feed: the same frame on another link or an old one does not hold a turn again', (t) => {
  const s = joined(t);
  s.finished(101);
  s.finished(102);
  s.pass(30);
  s.finished(102);
  s.finished(101);
  s.pass(15);
  assert.deepEqual(s.take(), [101, 102]);
  s.finished(102);
  assert.equal(s.feed._hold.until, -Infinity, 'released stays released');
});

test('feed: every turn goes out once and in order across the 16-bit wrap, a dry feed and a burst', (t) => {
  const live = 65530;
  const s = joined(t, { live, last: live + 12 });
  let n = live;
  const step = () => { n += 1; s.finished(n); s.pass(78); };
  while (n < live + 12) step();
  assert.deepEqual(s.sent.map((x) => wire.unwrap(x, live)), Array.from({ length: 12 }, (_, i) => live + 1 + i));
  s.finished(n + 1);
  s.pass(3000); // nothing arrives
  assert.deepEqual([s.feed._hold, s.feed._holdTimer], [null, null]);
  s.push(live + 13, live + 40);
  s.pass(78);
  assert.equal(wire.unwrap(s.sent.at(-1), live), live + 14, 'one turn ahead of SC2, as without pacing');
  n += 1;
  while (n < live + 40) step();
  assert.deepEqual(s.sent.map((x) => wire.unwrap(x, live)), Array.from({ length: 40 }, (_, i) => live + 1 + i));
});

test('feed: pause, resume and the 3-2-1 are turns like any other and arrive unchanged', (t) => {
  const s = joined(t, { last: J + 3 });
  const marks = { 104: '0f11', 108: '1011', 110: '0f0f100f' };
  for (let n = J + 4; n <= J + 20; n++) s.push(n, n, Buffer.from(marks[n] ?? '', 'hex'));
  for (let n = J + 1; n <= J + 20; n++) { s.finished(n); s.pass(78); }
  assert.deepEqual(s.sent, Array.from({ length: 20 }, (_, i) => J + 1 + i));
  for (const [n, hex] of Object.entries(marks)) assert.equal(wire.parseTurn(s.frames[n - J - 1]).payload.toString('hex'), hex);
});

// --- Its start in a normal match ----------------------------------------------------------------------

/** Both players' turns from J + 1 on; `loaded`: [Host's, the Guest's] turn with "loaded". */
function normalMatch(t, { turnMs = 62, loaded = [J + 3, J + 5], last = J + 40, ...options } = {}) {
  const s = joined(t, { turnMs, pacing: null, last: null, resumed: false, ...options });
  const turn = (n, member, payload = '') => s.feed.push({ type: 'turn', member, turn: n, frame: wire.buildTurn({ seq: n & 0xffff, ack: 0, sender: 5, hash: 0, payload: Buffer.from(payload, 'hex') }) });
  for (let n = J + 1; n <= last; n++) {
    turn(n, 'host', n === loaded[0] ? '04' : '');
    turn(n, 'guest', n === loaded[1] ? '04' : '');
    if (options.members) turn(n, 'lead', n === J + 2 ? '04' : '');
  }
  return s;
}

test('feed: a normal match starts pacing by itself, from the turn after both players had loaded', (t) => {
  for (const turnMs of [62, 100, 150]) {
    for (const members of [undefined, ['host', 'guest', 'lead']]) {
      t.mock.timers.reset();
      const s = normalMatch(t, { turnMs, members });
      for (let n = J + 1; n <= J + 3; n++) s.finished(n);
      assert.deepEqual(s.take(), [101, 102, 103, 104], 'nothing is held before the match runs');
      assert.equal(s.feed._pacer, null, 'one player is still loading');
      s.finished(J + 4); // 105, with the Guest's "loaded", goes out
      assert.deepEqual([s.feed._pacer.firstTurn, s.feed._pacer.turnMs], [J + 6, turnMs]);
      s.finished(J + 5);
      s.finished(J + 6);
      assert.deepEqual(s.take(), [105, 106, 107], 'the first turn is not held');
      s.finished(J + 7); // 107 is out already: 108 waits for the next frame of SC2, and then for the pacer
      s.finished(J + 8);
      assert.deepEqual(s.take(), []);
      s.pass(Math.ceil(0.55 * turnMs));
      assert.deepEqual(s.take(), [108]);
    }
  }
});

test('feed: no pacing if a player never loads, and a resumed match still waits for its own values', (t) => {
  const alone = normalMatch(t, { loaded: [J + 3, null] });
  for (let n = J + 1; n <= J + 30; n++) alone.finished(n);
  assert.equal(alone.feed._pacer, null);
  assert.equal(alone.take().length, 31);
  t.mock.timers.reset();
  const resumed = normalMatch(t, { resumed: true });
  for (let n = J + 1; n <= J + 30; n++) resumed.finished(n);
  assert.equal(resumed.feed._pacer, null);
});

test('feed: values a normal match cannot be paced with leave its turns alone', (t) => {
  const s = normalMatch(t, { turnMs: 40 });
  assert.equal(s.feed.turnMs, 40);
  for (let n = J + 1; n <= J + 30; n++) s.finished(n);
  assert.equal(s.feed._pacer, null);
  assert.equal(s.take().length, 31);
});
