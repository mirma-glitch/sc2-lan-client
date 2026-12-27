'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const wire = require('../src/net/sc2Wire');
const { ConnectionHealth, StallNotice, describe, routeTo } = require('../src/net/connectionHealth');
const { encodeRequest } = require('../src/proto/sc2proto');

const TURN_MS = 60;
const turn = (seq) => wire.buildTurn({ seq, ack: 0, sender: 1, hash: 0 });
const keepalive = wire.buildShort(wire.OP.KEEPALIVE, { seq: 0, ack: 0, sender: 1 });

/** Two SC2s in lockstep, as one PC sees them, on a clock of its own. */
function match() {
  let now = 1000;
  let seq = 0;
  let pingAt = 0;
  const health = new ConnectionHealth({ now: () => now });
  const m = {
    health, seen: null, kinds: new Set(), opts: {},
    get now() { return now; },
    jump(ms) { now += ms; },
    /** What still arrives while `ms` pass. `ahead`: our SC2 has sent one turn more than it got. */
    run(ms, { turns = true, pings = true, ahead = true, waits = true, tick = 500 } = {}) {
      if (!turns && m.turns !== false && ahead) health.bytes('c1', turn(++seq & 0xffff), false);
      m.turns = turns;
      for (const end = now + ms; now < end;) {
        now += TURN_MS;
        if (turns) {
          seq += 1;
          health.bytes('c1', turn(seq & 0xffff), false);
          health.bytes('c1', turn(seq & 0xffff), true);
        } else if (waits && now % 300 < TURN_MS) health.bytes('c1', keepalive, false);
        if (pings && now - pingAt >= 2000) { pingAt = now; health.heard(); }
        if (Math.floor(now / tick) !== Math.floor((now - TURN_MS) / tick)) {
          m.seen = health.tick(m.opts);
          if (m.seen) m.kinds.add(m.seen.kind);
        }
      }
      return m.seen;
    },
  };
  return m;
}

const CUT = { turns: false, pings: false };
const FROZEN = { turns: false };

test('a normal match, however long, is no stall', () => {
  const m = match();
  assert.equal(m.run(120000), null);
  assert.equal(m.kinds.size, 0);
});

test('before both sides have played for a moment, nothing counts: loading takes as long as it takes', () => {
  const m = match();
  m.run(300);
  assert.equal(m.run(60000, CUT), null);
  assert.equal(m.kinds.size, 0);
});

test('a cut connection names nobody, counts the seconds, and is over by itself', () => {
  const m = match();
  m.run(5000);
  assert.equal(m.run(3500, CUT), null, 'SC2 itself waits as long');
  m.run(2500, CUT);
  assert.equal(m.seen.kind, 'link');
  const { seconds } = m.seen;
  m.run(5000, CUT);
  assert.ok(Math.abs(m.seen.seconds - seconds - 5) <= 1);
  assert.ok(!m.kinds.has('peer_game') && !m.kinds.has('own_network'));
  assert.equal(m.run(1000), null);
  assert.equal(m.run(20000), null);
});

test('a frozen game of the other player is told from a cut connection', () => {
  const m = match();
  m.run(5000);
  assert.deepEqual(m.run(12000, FROZEN).kind, 'peer_game');
  assert.deepEqual([...m.kinds], ['peer_game']);
  assert.equal(m.run(1500), null);
});

test('if the other SC2 owes nothing, something else is waited for, and nobody is named', () => {
  const m = match();
  m.run(5000);
  m.run(12000, { ...FROZEN, ahead: false });
  assert.deepEqual([...m.kinds], ['waiting']);
});

test('without pings, silence means nothing', () => {
  const m = match();
  m.opts = { pings: false };
  m.run(5000);
  m.run(12000, CUT);
  assert.deepEqual([...m.kinds], ['waiting']);
});

test('network spikes and short stalls below four seconds show nothing', () => {
  const m = match();
  m.run(3000);
  for (let i = 0; i < 20; i++) { m.run(3300, CUT); m.run(400); }
  assert.equal(m.kinds.size, 0);
});

test('our own SC2 or network is named only when this PC sees it', () => {
  const m = match();
  m.run(5000);
  m.opts = { sc2Answers: false };
  assert.equal(m.run(6000, FROZEN).kind, 'own_game');
  m.opts = { routeLost: true };
  assert.equal(m.run(6000, CUT).kind, 'own_network');
  m.run(3000);
  assert.equal(m.run(6000, FROZEN).kind, 'peer_game', 'the other PC is heard, so our way to it works');
});

test('after this app itself stood still, silence is counted anew', () => {
  const m = match();
  m.run(5000);
  m.jump(60000);
  m.run(3000, CUT);
  assert.equal(m.kinds.size, 0);
  m.run(4000, CUT);
  assert.ok(m.seen);
});

test('nothing is shown once a player has left', () => {
  const m = match();
  m.run(5000);
  m.health.bytes('c1', wire.buildLeave({ seq: 1, ack: 1, sender: 1, ...wire.LEAVE_CODES.guest, lastTurn: 5 }), true);
  assert.equal(m.run(20000, CUT), null);
});

test('turn numbers may wrap, chunks may be cut anywhere, and unreadable bytes only cost the name', () => {
  const m = match();
  m.run(TURN_MS * 65530);
  assert.equal(m.run(9000, FROZEN).kind, 'peer_game');

  const cut = match();
  cut.run(5000);
  const both = Buffer.concat([turn(200), turn(201)]);
  cut.health.bytes('c1', both.subarray(0, 5), true);
  cut.health.bytes('c1', both.subarray(5), true);
  assert.equal(cut.run(9000, { ...FROZEN, ahead: false }).kind, 'waiting', 'theirs is ahead');

  const bad = match();
  bad.run(5000);
  bad.health.bytes('c1', Buffer.from([0x3f, 1, 2]), true);
  bad.run(3000);
  assert.equal(bad.run(9000, FROZEN).kind, 'waiting');
});

test('a crash of the other SC2 is told from a lost connection, and never hides a normal end', () => {
  const m = match();
  m.run(5000);
  m.health.peerClosed();
  assert.equal(m.run(3000, CUT), null);
  assert.equal(m.run(9000, CUT).kind, 'peer_closed');
  m.health.reset();
  m.run(5000);
  assert.equal(m.run(9000, CUT).kind, 'link');
});

test('a new pair of SC2s starts from nothing', () => {
  const m = match();
  m.run(5000);
  m.health.reset();
  assert.equal(m.run(20000, CUT), null);
});

test('texts: short lines, seconds, and no name that SC2 cannot draw', () => {
  for (const kind of ['own_network', 'own_game', 'peer_closed', 'link', 'peer_game', 'waiting']) {
    for (const name of ['A name of 24 characters!', 'Łukasz', '이름', undefined]) {
      const lines = describe({ kind, seconds: 75 }, name);
      assert.match(lines[0], /1:15$/);
      for (const line of lines) assert.match(line, /^[\x20-\x7e]{1,40}$/);
    }
  }
  assert.match(describe({ kind: 'peer_game', seconds: 5 }, 'Bob').join(), /Waiting for Bob/);
});

// --- Shown in SC2 ---------------------------------------------------------------------------------

function notice({ sc2Answers = () => true, route } = {}) {
  const drawn = [];
  const told = [];
  const states = [];
  let result = null;
  const link = { directUdpReady: true, remoteUdpPeer: { address: '10.0.0.2', port: 5 }, health: { start() {}, tick: (o) => { states.push(o); return result; } } };
  const n = new StallNotice({ link, peerName: 'Bob', sc2Answers, route: route ?? (async () => '10.0.0.1'), draw: async (lines) => { drawn.push(lines); }, onChange: (s) => told.push(s) });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  return { n, drawn, told, states, tick: async (r) => { result = r; n.tick(); await settle(); await settle(); } };
}

test('the text is drawn once a second at most, cleared on recovery, and cleared when the match ends', async () => {
  const { n, drawn, told, tick } = notice();
  await tick(null);
  assert.equal(drawn.length, 0, 'nothing is sent to SC2 while all is well');
  for (let i = 0; i < 4; i++) await tick({ kind: 'peer_game', seconds: 4 });
  await tick({ kind: 'peer_game', seconds: 5 });
  assert.equal(drawn.length, 2);
  await tick(null);
  assert.deepEqual(drawn.at(-1), []);
  assert.equal(told.at(-1), null);
  await tick({ kind: 'link', seconds: 6 });
  n.stop();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(drawn.at(-1), []);
  assert.equal(told.at(-1), null);
});

test('a frozen SC2 gets no text, but the app says so', async () => {
  const { drawn, told, tick } = notice({ sc2Answers: () => false });
  await tick({ kind: 'own_game', seconds: 4 });
  assert.equal(drawn.length, 0);
  assert.equal(told[0].kind, 'own_game');
});

test('an SC2 that refuses the text is asked again, never twice at once', async () => {
  let open = 0;
  let most = 0;
  let calls = 0;
  const { n, tick } = notice();
  n._draw = async () => {
    calls += 1; open += 1; most = Math.max(most, open);
    await new Promise((resolve) => { setImmediate(resolve); });
    open -= 1;
    throw new Error('busy');
  };
  for (let i = 0; i < 6; i++) await tick({ kind: 'link', seconds: i });
  assert.ok(calls > 1);
  assert.equal(most, 1);
});

test('our own network: only if the way to the other PC was there and is gone or another one', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const cut = async (address, { checks = [1000], at = 20000, seconds = 6 } = {}) => {
    now = 0;
    const own = { address: '10.0.0.1' };
    const { states, tick } = notice({ route: async () => own.address });
    for (const time of checks) { // the last ones may already see the cut
      now = time;
      if (time >= at) own.address = address;
      await tick(null);
    }
    own.address = address;
    now = at + seconds * 1000 + 100;
    await tick({ kind: 'link', seconds });
    await tick({ kind: 'link', seconds });
    return states.at(-1).routeLost;
  };
  assert.equal(await cut('10.0.0.1'), false);
  assert.equal(await cut(null), true);
  assert.equal(await cut('192.168.7.7'), true, 'another adapter');
  assert.equal(await cut(null, { checks: [1000, 12000, 22500] }), true, 'a check between the cut and the notice');
  assert.equal(await cut('10.0.0.1', { checks: [1000, 12000, 22500] }), false);
  assert.equal(await cut(null, { checks: [22500] }), false, 'never seen while all was well');
});

test('the way to a PC is found without sending anything', async () => {
  assert.equal(await routeTo({ address: '127.0.0.1', port: 9 }), '127.0.0.1');
});

test('fair play: of all debug requests, only short text at a place on the screen can be encoded', () => {
  const line = { text: 'Hi', x: 0.5, y: 0.25, size: 20, color: [255, 0, 1] };
  const plain = encodeRequest({ drawText: { lines: [line] } });
  // Whatever else is asked for is not sent
  const more = { worldPos: { x: 1, y: 2, z: 3 }, lines: [], gameState: 1, createUnit: {}, killUnit: {}, endGame: {} };
  assert.deepEqual(encodeRequest({ drawText: { ...more, lines: [{ ...line, ...more }] }, debug: more, gameState: 1 }), plain);
  for (const payload of [{ debug: more }, { gameState: 1 }, { createUnit: {} }, { endGame: {} }]) assert.equal(encodeRequest(payload).length, 0);
  const bad = [[{ ...line, text: 'x'.repeat(61) }], [{ ...line, text: 'a\nb' }], [{ ...line, text: '' }], Array(7).fill(line)];
  for (const lines of bad) assert.throws(() => encodeRequest({ drawText: { lines } }), /short text/);

  // Nobody else in the app writes a debug request (field 20), or bytes of their own to SC2's API
  const files = fs.readdirSync(path.join(__dirname, '../src'), { recursive: true }).filter((f) => f.endsWith('.js'));
  const uses = (re) => files.filter((f) => re.test(fs.readFileSync(path.join(__dirname, '../src', f), 'utf8'))).map((f) => path.basename(f));
  assert.deepEqual(uses(/fieldMessage\(20,/), ['sc2proto.js']);
  assert.equal(fs.readFileSync(path.join(__dirname, '../src/proto/sc2proto.js'), 'utf8').match(/fieldMessage\(20,/g).length, 1);
  assert.deepEqual(uses(/\.drawText\(/), ['launcher.js']);
  assert.deepEqual(uses(/encodeRequest\b[^;]*sc2proto/).sort(), ['sc2Client.js']);
});

test('drawing is a debug request with the text, its colour and its place; none clears it', () => {
  assert.equal(encodeRequest({ drawText: { lines: [] } }, 3).toString('hex'), 'a201040a020a00880603');
  const one = encodeRequest({ drawText: { lines: [{ text: 'Hi', x: 0.5, y: 0.25, size: 20, color: [255, 0, 1] }] } });
  assert.equal(one.toString('hex'), 'a201210a1f0a1d0a1b0a0708ff01100018011202' + '48691a0a0d0000003f150000803e2814');
});
