'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const wire = require('../src/net/sc2Wire');
const { CountdownLock } = require('../src/net/countdownLock');
const { ViewerFeed } = require('../src/net/viewerFeed');

const hex = (s = '') => Buffer.from(s, 'hex');
const START = '0f0f100f';
const DONE = '100d';
const J = 100;

/** Turns J+1..`to`; `events`: { turn: [host, guest] } as hex, one entry: only Host is left. Returns { turn: what the lock adds }. */
function run(events, { turnMs = 65, to = J + 130, resumed = true, } = {}) {
  const lock = new CountdownLock({ resumed });
  const out = {};
  const payload = (n, i) => hex(events[n]?.[i] ?? '');
  for (let n = J + 1; n <= to; n++) {
    const players = ['host', 'guest'].slice(0, events[n]?.length ?? 2).map((name, i) => ({ name, payload: payload(n, i) }));
    const add = lock.turn(n, players, turnMs);
    if (add) out[n] = add.toString('hex');
  }
  return out;
}

test('lock: from the turn after the countdown to the first DONE of a player, in that very turn', () => {
  const at = (h, g) => run({ [J + 1]: [START, ''], ...(h === g ? { [h]: [DONE, DONE] } : { [h]: [DONE, ''], [g]: ['', DONE] }) });
  assert.deepEqual(at(168, 168), { 102: '0f00', 168: '1000' });
  assert.deepEqual(at(169, 168), { 102: '0f00', 168: '1000' });
  assert.deepEqual(at(167, 168), { 102: '0f00', 167: '1000' });
  for (const [turnMs, turns] of [[65, 67], [78, 56], [91, 48], [143, 31]]) {
    const done = J + 1 + turns;
    assert.deepEqual(run({ [J + 1]: [START, ''], [done]: ['', DONE] }, { turnMs }), { 102: '0f00', [done]: '1000' }, `${turnMs} ms`);
  }
});

test('lock: a normal match starts it once both players have loaded, and only once', () => {
  for (const [turnMs, turns] of [[62, 70], [100, 43], [150, 29]]) {
    const done = 110 + turns;
    assert.deepEqual(run({ 105: ['04', ''], 110: ['', '04'], [done]: [DONE, ''], [done + 1]: ['', DONE] }, { resumed: false, turnMs }),
      { 111: '0f00', [done]: '1000' }, `${turnMs} ms`);
  }
  const again = { 110: ['04', '04'], 170: [DONE, DONE], 180: ['04', '04'] };
  assert.deepEqual(run(again, { resumed: false }), { 111: '0f00', 170: '1000' });
  assert.deepEqual(run({ 110: ['04', ''], 170: [DONE, DONE] }, { resumed: false }), {}, 'one player alone does not start it');
  assert.deepEqual(run({ 110: [START, ''], 170: [DONE, DONE] }, { resumed: false }), {});
});

test('lock: nothing without a countdown', () => {
  assert.deepEqual(run({ 110: [DONE, DONE], 120: ['0f11', ''], 130: ['1011', ''] }), {});
});

test('lock: DONE counts behind events of known length, and not where it is part of one', () => {
  const at = (payload) => run({ [J + 1]: [START, ''], 150: [payload, ''], 168: [DONE, DONE] });
  assert.deepEqual(at(`77d6601f5f${DONE}`), { 102: '0f00', 150: '1000' });
  assert.deepEqual(at('77d6100d5f'), { 102: '0f00', 168: '1000' }, 'a clock value');
  assert.deepEqual(at('f100df'), { 102: '0f00', 168: '1000' }, 'across the border of two bytes');
});

test('lock: unclear bytes never count, whatever the time and whatever comes later', () => {
  const unclear = `aa${DONE}bb`;
  const cases = {
    'early, before both DONEs': { 120: [unclear, ''], 168: [DONE, DONE] },
    'when a DONE is due, only the other player\'s comes later': { 168: [unclear, ''], 170: ['', DONE] },
    'the same from Guest': { 168: ['', unclear], 170: [DONE, ''] },
    'more than 8 s after the start': { 240: [unclear, ''], 250: ['', DONE] },
    'in the last turn there is': { 230: [unclear, ''] },
    'both players at once': { 168: [unclear, unclear] },
    'behind a known event and an unknown one': { 168: [`77d6601f5f${unclear}`, ''] },
  };
  for (const [name, events] of Object.entries(cases)) {
    for (const [resumed, first] of [[true, START], [false, '04']]) {
      assert.throws(() => run({ [J + 1]: [first, first], ...events }, { resumed, to: J + 150 }), /countdown was unclear/, `${name}, ${resumed ? 'resumed' : 'normal'}`);
    }
  }
});

test('lock: unclear bytes do no harm next to a clear DONE, outside the 3-2-1 or once a player is gone', () => {
  const unclear = `aa${DONE}`;
  assert.deepEqual(run({ [J + 1]: [START, ''], 168: [unclear, DONE] }), { 102: '0f00', 168: '1000' });
  assert.deepEqual(run({ [J + 1]: [START, ''], 168: [`${DONE}${unclear}`, ''] }), { 102: '0f00', 168: '1000' });
  assert.deepEqual(run({ 101: [unclear, ''], 110: [START, ''], 168: [DONE, ''], 169: ['', unclear] }), { 111: '0f00', 168: '1000' });
  assert.deepEqual(run({ [J + 1]: [START, ''], 120: [unclear] }), { 102: '0f00', 120: '1000' });
});

test('lock: without a DONE it gives up and never unlocks by itself; a pause does not count', () => {
  for (const [turnMs, resumed, first] of [[65, true, START], [143, true, START], [62, false, '04'], [150, false, '04']]) {
    const start = { [J + 1]: [first, first] };
    const turns = Math.floor(15000 / turnMs);
    assert.deepEqual(run(start, { turnMs, resumed, to: J + 1 + turns }), { 102: '0f00' });
    assert.throws(() => run(start, { turnMs, resumed, to: J + 2 + turns }), /countdown was not found/);
  }
  assert.deepEqual(run({ [J + 1]: [START, ''], 120: ['0f11', ''], 900: ['', '1011'], 950: [DONE, ''] }, { to: 960 }), { 102: '0f00', 950: '1000' });
});

test('lock: opens when a player is gone; a second countdown of a resumed match locks again', () => {
  assert.deepEqual(run({ [J + 1]: [START, ''], 120: [''] }), { 102: '0f00', 120: '1000' });
  assert.deepEqual(run({ [J + 1]: [START, ''], 102: [DONE, ''] }), {}, 'over before it was locked');
  const twice = run({ [J + 1]: [START, ''], 168: [DONE, ''], 170: [START, ''], 200: [DONE, ''] }, { to: 210 });
  assert.deepEqual(twice, { 102: '0f00', 168: '1000', 171: '0f00', 200: '1000' });
});

// --- In the feed ------------------------------------------------------------------------------------

/** A joined feed without sockets; `sent[member]`: { turn: payload }. The viewer is always ready for more. */
function joined({ resumed = true, live = J, members = ['host', 'guest'] } = {}) {
  const feed = new ViewerFeed({ turnMs: 65, resumed, members });
  const sent = Object.fromEntries(members.map((m) => [m, {}]));
  feed._start = { joinTurn: live };
  feed._next = live + 1;
  for (const m of feed._all()) {
    m.link = {
      sender: 5, closed: false, socket: { end() {}, destroy() {} }, sendLeave() {},
      send: (f) => { const t = wire.parseTurn(f); sent[m.name][wire.unwrap(t.seq, live)] = t; },
    };
  }
  feed.limit = Infinity;
  const push = (n, member, payload = '') => feed.push({ type: 'turn', member, turn: n, frame: wire.buildTurn({ seq: n & 0xffff, ack: 7, sender: member === 'host' ? 3 : 4, hash: n * 3 & 0xffff, payload: hex(payload) }) });
  const play = (to, events = {}) => {
    for (let n = live + 1; n <= to; n++) {
      feed._viewerFinished(wire.buildTurn({ seq: n & 0xffff, ack: 0, sender: 9, hash: 0 }));
      push(n, 'host', events[n]?.[0]);
      push(n, 'guest', events[n]?.[1]);
      if (members.includes('lead')) push(n, 'lead', events[n]?.[2]);
    }
  };
  return { feed, sent, play, push };
}
const added = (sent, original = {}) => Object.entries(sent).filter(([n, t]) => t.payload.toString('hex') !== (original[n] ?? '')).map(([n, t]) => [Number(n), t.payload.toString('hex')]);

test('feed: adds the lock to what its own SC2 gets, and changes nothing else', () => {
  const s = joined();
  s.play(J + 80, { 101: [START, ''], 168: ['', DONE] });
  assert.deepEqual(added(s.sent.host, { 101: START }), [[102, '0f00'], [168, '1000']]);
  assert.deepEqual(added(s.sent.guest, { 168: DONE }), []);
  const t = s.sent.host[102];
  assert.deepEqual([t.seq, t.ack, t.sender, t.hash], [102, 7, 3, 306]);
  assert.equal(Object.keys(s.sent.host).length, 80);
  s.feed.stop();
});

test('feed: the same across the 16-bit wrap; and in a normal match; none without a countdown', () => {
  const live = 65500;
  const wrap = joined({ live });
  wrap.play(live + 80, { [live + 1]: [START, ''], [live + 68]: [DONE, DONE] });
  assert.deepEqual(added(wrap.sent.host, { [live + 1]: START }), [[live + 2, '0f00'], [live + 68, '1000100d']]);
  const normal = joined({ resumed: false });
  normal.play(J + 80, { 101: ['04', '04'], 168: [DONE, DONE] });
  assert.deepEqual(added(normal.sent.host, { 101: '04' }), [[102, '0f00'], [168, '1000100d']]);
  assert.deepEqual(added(normal.sent.guest, { 101: '04', 168: DONE }), []);
  const off = joined();
  off.play(J + 80);
  assert.deepEqual(added(off.sent.host), []);
  for (const s of [wrap, normal, off]) s.feed.stop();
});

test('feed: a player who leaves during the countdown does not leave the spectator locked', () => {
  const s = joined();
  s.play(J + 20, { 101: [START, ''] });
  s.feed._members.guest.gone = { last: J + 20, left: true };
  s.feed._viewerFinished(wire.buildTurn({ seq: J + 21, ack: 0, sender: 9, hash: 0 }));
  s.push(J + 21, 'host');
  assert.deepEqual(added(s.sent.host, { 101: START }), [[102, '0f00'], [121, '1000']]);
  s.feed.stop();
});

test('feed: unclear bytes end the live view before that turn is passed on; the real DONE after it changes nothing', () => {
  const s = joined();
  const failed = [];
  s.feed.on('failed', (err) => failed.push(err.message));
  s.play(J + 80, { 101: [START, ''], 168: [`aa${DONE}`, ''], 170: ['', DONE] });
  assert.equal(failed.length, 1);
  assert.match(failed[0], /countdown was unclear/);
  assert.deepEqual(added(s.sent.host, { 101: START }), [[102, '0f00']], 'no unlock');
  assert.equal(Math.max(...Object.keys(s.sent.guest)), 167);
});

test('feed: a Lead Observer is no player: its events neither start nor end the lock, and pass unchanged', () => {
  for (const [resumed, start] of [[false, '04'], [true, START]]) {
    const s = joined({ resumed, members: ['host', 'guest', 'lead'] });
    const lead = { 103: '04', 104: START, 107: '04', 140: DONE, 150: `aa${DONE}`, 169: DONE };
    const events = { 101: [resumed ? '' : '04', ''], 105: [start, resumed ? '' : '04'], 168: ['', DONE], 170: [DONE, ''] };
    for (const [n, payload] of Object.entries(lead)) (events[n] ??= ['', ''])[2] = payload;
    s.play(J + 80, events);
    assert.deepEqual(added(s.sent.host, { 101: events[101][0], 105: start, 170: DONE }), [[106, '0f00'], [168, '1000']], `resumed ${resumed}`);
    assert.deepEqual(added(s.sent.guest, { 105: events[105][1], 168: DONE }), []);
    assert.deepEqual(added(s.sent.lead, lead), []);
    s.feed.stop();
  }
});

test('feed: one player and a Lead Observer are not two players: loading of both is needed, and a leave unlocks', () => {
  const members = ['host', 'guest', 'lead'];
  const half = joined({ resumed: false, members });
  half.play(J + 80, { 101: ['04', '', '04'], 168: [DONE, '', DONE] });
  assert.deepEqual(added(half.sent.host, { 101: '04', 168: DONE }), []);
  const s = joined({ resumed: false, members });
  s.play(J + 20, { 101: ['04', '04'], 102: ['', '', '04'] });
  s.feed._members.guest.gone = { last: J + 20, left: true };
  s.feed._viewerFinished(wire.buildTurn({ seq: J + 21, ack: 0, sender: 9, hash: 0 }));
  s.push(J + 21, 'host');
  s.push(J + 21, 'lead');
  assert.deepEqual(added(s.sent.host, { 101: '04' }), [[102, '0f00'], [121, '1000']]);
  for (const x of [half, s]) x.feed.stop();
});

test('feed: without a DONE the live view fails, and its SC2 never gets an unlock', () => {
  const s = joined({ resumed: false });
  const failed = [];
  s.feed.on('failed', (err) => failed.push(err.message));
  s.play(J + 300, { 101: ['04', '04'] });
  assert.equal(failed.length, 1);
  assert.match(failed[0], /countdown was not found/);
  assert.deepEqual(added(s.sent.host, { 101: '04' }), [[102, '0f00']]);
  s.feed.stop();
});
