'use strict';

const dgram = require('dgram');
const net = require('net');
const { EventEmitter } = require('events');
const wire = require('./sc2Wire');
const { PlayerLink } = require('./virtualObserver');
const { ViewerPacer, normalValues } = require('./viewerPacer');
const { CountdownLock } = require('./countdownLock');

/**
 * Plays a match history into the SC2 on a viewer's PC. It imitates the match's members on
 * 127.0.0.1; that SC2 joins as an observer and runs the match by itself, at normal speed, however
 * old the first record is. Nothing goes back to the players.
 * Rules and evidence: docs/VIRTUAL_OBSERVER_PLAN.md section 3.8.
 */
const { OP, LEAVE_REASON } = wire;
const LOCAL = '127.0.0.1';
const NONE = Buffer.alloc(0);
const NAME = 'Observer'; // must be the Virtual Observer's name, see rewriteRoster()
const LEAVE_CODES = {
  host: { memberCode: 1, member: 1 },
  guest: { memberCode: 3, member: 2 },
  lead: { memberCode: 5, member: 3 }, // the Lead Observer, if the match has one
};
const PLAYERS = ['host', 'guest'];
// Host's lobby announcement; the same bytes in every capture of this build.
const ANNOUNCE = Buffer.from('01000533020105100100181b0900181b09000000010570', 'hex');
const ANNOUNCE_MS = 200;
const ANSWER = 0x02; // the joiner's answer to it
const FIRST_PORT = 5740; // clear of a match on this PC (5677-5695)
const LAST_PORT = 5900;
const BLOCK = 4; // imitated Host UDP and TCP, then the viewer's own UDP and TCP

const close = (s) => { try { s?.close(); } catch { /* not open */ } };

const listenUdp = (port) => new Promise((resolve, reject) => {
  const s = dgram.createSocket('udp4');
  s.once('error', (err) => { close(s); reject(err); });
  s.bind(port, LOCAL, () => resolve(s));
});

const listenTcp = (port) => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(port, LOCAL, () => resolve(s));
});

/**
 * Events:
 *  - `finished` ({ cut }): everything has been played. `cut`: the history stopped before anyone
 *    had left, so this SC2 waits for players who will never answer and has to be closed.
 *  - `camera` (fields): the person at this SC2 moved the camera.
 *  - `failed` (Error): the history does not fit together.
 */
class ViewerFeed extends EventEmitter {
  /** @param {boolean} [o.resumed]  a resumed match: the ResumeViewer says by `limit` how far to play */
  constructor({ turnMs, members = ['host', 'guest'], firstPort = FIRST_PORT, resumed = false, now = () => performance.now() }) {
    super();
    this._now = now;
    this._pacer = null; // see startPacing()
    this._hold = null; // { turn, until, over }: `turn` is passed on at `until`; those after it with the viewer's next frame, or at `over`
    this._holdTimer = null;
    this._lock = new CountdownLock({ resumed });
    this.turnMs = turnMs;
    this.name = NAME;
    /**
     * This viewer steers the Lead Observer. Its camera is then hidden from this SC2, which could
     * otherwise follow it and send the same moves round and round.
     */
    this.steersLead = false;
    this.portConfig = null; // for this viewer's SC2, after open()
    this._firstPort = firstPort;
    this._members = Object.fromEntries(members.map((name) => [name, {
      name, link: null, turns: new Map(), newest: null, closedAt: null, gone: null, early: null,
    }]));
    this._start = null;
    this._relayed = [];
    this._leaves = [];
    this._ended = false;
    this._join = null; // the viewer's join request
    this._next = null; // the turn to pass on next
    this._beginTurn = null; // the turn that started the clock, after loading
    this._viewerTurn = null; // the newest turn the viewer's SC2 has finished
    this._limit = resumed ? null : Infinity; // no turn after this one is passed on; null: none after the start of the clock
    this._waiting = []; // { check, resolve, reject }
    this._finished = false;
    this._stopped = false;
    this.ready = new Promise((resolve, reject) => { this._setReady = resolve; this._notReady = reject; });
    this.ready.catch(() => {});
  }

  /** Takes four free ports. `ready` resolves later, when there is a lobby to join. */
  async open() {
    for (let p = this._firstPort; p + BLOCK <= LAST_PORT && !this.portConfig; p += BLOCK) {
      const open = [];
      try {
        for (const [listen, port] of [[listenUdp, p], [listenTcp, p + 1], [listenUdp, p + 2], [listenTcp, p + 3]]) {
          open.push(await listen(port));
        }
      } catch {
        open.forEach(close);
        continue;
      }
      open.slice(2).forEach(close); // these two are for SC2
      [this._udp, this._server] = open;
      this.portConfig = {
        sharedPort: 5677,
        serverPorts: { gamePort: p, basePort: p + 1 },
        clientPorts: [{ gamePort: p + 2, basePort: p + 3 }],
      };
    }
    if (this._stopped) this._close();
    if (!this.portConfig) throw new Error('no free local ports for the live view');
    this._udp.on('error', () => {});
    this._udp.on('message', (msg) => this._answerQuery(msg));
    this._server.on('error', () => {});
    this._server.on('connection', (socket) => {
      const { host } = this._members;
      if (this._stopped || !this._start || host.link) socket.destroy();
      else host.link = this._link(host, socket, wire.senderOf(this._start.reply), wire.next(wire.seqOf(this._start.lobby)));
    });
    return this.portConfig;
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._notReady(new Error('the live view was stopped'));
    this._close();
  }

  _close() {
    this._stopPacing();
    for (const { reject } of this._waiting.splice(0)) reject(new Error('the live view was stopped'));
    clearInterval(this._announcer);
    close(this._udp);
    close(this._server);
    for (const m of this._all()) {
      m.link?.socket.destroy();
      m.turns.clear();
    }
  }

  /** The next history record. */
  push(record) {
    if (this._stopped || this._ended) return;
    try {
      this._take(record);
    } catch (err) {
      this._fail(err);
    }
    this._pump();
  }

  _take(record) {
    const m = this._members[record.member];
    switch (record.type) {
      case 'start':
        if (this._start) return;
        this._offer = wire.withOfferPort(record.offer, this.portConfig.serverPorts.basePort);
        this._start = record;
        this._announce();
        this._setReady();
        break;
      case 'turn':
        if (!m) return;
        m.turns.set(record.turn, record.frame);
        if (wire.eventKind(wire.parseTurn(record.frame)?.payload ?? NONE) === 'matchBegin') this._beginTurn ??= record.turn;
        m.newest = Math.max(record.turn, m.newest ?? record.turn);
        break;
      case 'relayed':
        if (this._next === null) this._relayed.push(record.frame);
        break;
      case 'leave':
        this._addLeave(record);
        break;
      case 'closed':
        if (m) m.closedAt = record.turn ?? -1;
        break;
      case 'end':
        this._ended = true;
        break;
      default:
    }
  }

  /** How far this viewer is behind the newest turn that has arrived here, or null before the start. */
  get behindMs() {
    if (!this._start) return null;
    const newest = Math.max(this._start.joinTurn, ...this._all().map((m) => m.newest ?? 0));
    return Math.max(0, newest - (this._viewerTurn ?? this._start.joinTurn)) * this.turnMs;
  }

  /** The newest turn this viewer's SC2 has finished, or null. */
  get turn() { return this._viewerTurn; }

  /** The viewer's SC2 has loaded the map and is playing the match. */
  get playing() { return this._beginTurn !== null && this._viewerTurn >= this._beginTurn; }

  /** The last turn to pass on for now. */
  get limit() { return this._limit ?? this._beginTurn ?? Infinity; }

  set limit(turn) {
    this._limit = turn;
    this._pump();
  }

  /**
   * From turn `turn` on, times what is passed on so that this SC2 runs evenly: see ViewerPacer. A
   * normal match starts it by itself; for a resumed one the caller has the values from SC2. Without
   * a decision, turns go out as always.
   */
  startPacing(values) {
    this._stopPacing();
    if (this._stopped || this._finished) return;
    try {
      this._pacer = new ViewerPacer(values);
    } catch { /* unknown values: normal delivery */ }
  }

  _stopPacing() {
    this._pacer = null;
    this._release();
  }

  _release() {
    clearTimeout(this._holdTimer);
    this._holdTimer = null;
    this._hold = null;
  }

  /** The viewer's SC2 has just sent its frame for `turn`, so a hold for the turn before is over. */
  _pace(turn) {
    this._release();
    if (!this._pacer || turn <= this._pacer.firstTurn) return;
    let ms;
    try {
      const ahead = Math.min(...this._all().map((m) => (m.gone ? Infinity : m.newest - turn + 1)));
      ms = this._pacer.take(this._now(), turn, ahead);
    } catch {
      ms = NaN;
    }
    if (!(ms >= 0 && ms < this._pacer.turnMs)) this._stopPacing(); // never again in this match
    else if (ms > 0) {
      const now = this._now();
      this._hold = { turn, until: now + ms, over: now + 2 * this._pacer.turnMs };
      this._holdTimer = setTimeout(() => {
        this._hold.until = -Infinity;
        this._holdTimer = setTimeout(() => { this._release(); this._pump(); }, 2 * this._pacer.turnMs - ms);
        this._pump();
      }, ms);
    }
  }

  /** The last turn that pacing lets through now. Should the timer fail, any new record will do. */
  get _paced() {
    const now = this._now();
    if (!this._hold || now >= this._hold.over) return Infinity;
    return now < this._hold.until ? this._hold.turn - 1 : this._hold.turn;
  }

  whenPlaying() { return this._when(() => this.playing); }

  /** Every member's turns up to `turn` have arrived here. */
  whenReceived(turn) { return this._when(() => this._all().every((m) => m.newest >= turn || m.gone)); }

  _when(check) {
    if (this._stopped) return Promise.reject(new Error('the live view was stopped'));
    if (check()) return Promise.resolve();
    return new Promise((resolve, reject) => { this._waiting.push({ check, resolve, reject }); });
  }

  _wake() {
    this._waiting = this._waiting.filter(({ check, resolve }) => {
      if (!check()) return true;
      resolve();
      return false;
    });
  }

  _all() { return Object.values(this._members); }

  // --- The viewer's SC2 joins ---

  _announce() {
    const send = () => this._udp?.send(ANNOUNCE, this.portConfig.clientPorts[0].gamePort, LOCAL, () => {});
    this._announcer = setInterval(send, ANNOUNCE_MS);
  }

  _answerQuery(msg) {
    if (msg[0] !== ANSWER || !this._start || this._stopped) return;
    clearInterval(this._announcer);
    this._udp.send(this._offer, this.portConfig.clientPorts[0].gamePort, LOCAL, () => {});
  }

  _link(member, socket, sender, session) {
    const loads = new Set();
    const link = new PlayerLink(socket, sender, {
      session,
      onFrame: (frame) => {
        if (this._stopped) return;
        const op = wire.opcode(frame);
        if (op === OP.HELLO && member.name === 'host') link.send(this._start.reply);
        else if (op === OP.JOIN && member.name === 'host') this._welcome(frame);
        else if (op === OP.TURN) this._viewerFinished(frame);
        else if (op === OP.LOAD) {
          const value = wire.parseLoad(frame)?.value;
          if (!value) return; // a text about a resumed match: acknowledged, not repeated
          const key = value.toString('hex');
          if (!loads.has(key)) link.sendLoad(value);
          loads.add(key);
        }
      },
      onBroken: (err) => this._fail(err),
      onClose: () => {}, // SC2 exits, or this feed closed it; the match runner reports the exit
    });
    return link;
  }

  _welcome(joinFrame) {
    if (this._join) return;
    this._join = joinFrame;
    this._pump();
  }

  _viewerFinished(frame) {
    if (this._next === null) return;
    const turn = wire.unwrap(wire.seqOf(frame), this._viewerTurn ?? this._start.joinTurn);
    if (this._viewerTurn !== null && turn <= this._viewerTurn) return; // the same turn on another link
    this._viewerTurn = turn;
    this._pace(turn);
    const fields = this.playing && wire.lastCamera(wire.parseTurn(frame)?.payload ?? NONE);
    if (fields) this.emit('camera', fields);
    this._pump();
  }

  /** Enough is here to let the viewer in. Once a member's first turn is here, so is everything before it. */
  _playable() {
    if (!this._start) return false;
    const { joinTurn } = this._start;
    return this._members.host.turns.has(joinTurn)
      && this._all().every((m) => m.name === 'host' || (m.newest ?? 0) > joinTurn);
  }

  /** Host's side of joining, then the connections of the others, who dial the viewer. */
  _admit() {
    const { host } = this._members;
    const { joinTurn, lobby } = this._start;
    const others = this._all().filter((m) => m !== host);
    this._next = joinTurn + 1;
    const before = (m) => [joinTurn - 1, joinTurn].map((n) => m.turns.get(n));
    const [previous, roster] = before(host);
    for (const frame of [lobby, previous, ...this._relayed, wire.rewriteRoster(roster, this._join)]) {
      if (frame) host.link.send(frame);
    }
    const { port } = wire.parseJoin(this._join);
    for (const m of others) {
      const socket = net.connect(port, LOCAL);
      const sender = wire.turnHeader(m.turns.get(m.newest)).sender;
      m.link = this._link(m, socket, sender, 0);
      for (const frame of before(m)) if (frame) m.link.send(frame);
    }
    for (const m of this._all()) for (const n of m.turns.keys()) if (n <= joinTurn) m.turns.delete(n);
  }

  // --- The match ---

  _addLeave({ via, turn, frame }) {
    const leave = wire.parseLeave(frame);
    const [name] = Object.entries(LEAVE_CODES).find(([, c]) => c.member === leave?.member) || [];
    const m = this._members[name];
    if (!m || !this._members[via]) return;
    const left = leave.reason === LEAVE_REASON.LEFT;
    this._leaves.push({ m, via, last: turn, left, leave, passed: false });
    // One who leaves sends one more turn, one who is dropped does not.
    m.gone ??= { last: left ? turn + 1 : turn, left };
  }

  _pump() {
    if (this._stopped || this._finished) return;
    this._wake();
    try {
      if (this._next === null && this._join && this._playable()) this._admit();
      if (this._next !== null) this._play();
      else if (this._ended && !this._playable()) this._finish(true); // else SC2 may still join and see it all
    } catch (err) {
      this._fail(err);
    }
  }

  _play() {
    const first = this._start.joinTurn + 1;
    for (;;) {
      this._passLeaves();
      const n = this._next;
      if (n > this.limit) return undefined;
      const needed = this._all().filter((m) => !(m.gone && n > m.gone.last));
      if (!needed.length) return this._finish(false);
      // Nobody records a goodbye of the Lead Observer, and SC2 would wait for it on the result screen.
      if (!needed.some((m) => PLAYERS.includes(m.name)) && needed.some((m) => !m.gone)) {
        this._leaveNow(needed, n);
        continue;
      }
      if (n > first && !(this._viewerTurn >= n - 1)) return undefined; // the viewer's SC2 sets the pace
      if (!needed.every((m) => m.turns.has(n) || m.early === n)) {
        if (!this._ended) return undefined;
        if (!PLAYERS.some((name) => this._members[name]?.gone)) return this._finish(true);
        this._leaveNow(needed, n);
        continue;
      }
      if (n > this._paced) return undefined;
      this._passLock(n, needed.filter((m) => PLAYERS.includes(m.name) && m.early !== n));
      for (const m of needed) if (m.early !== n) m.link.send(this._turnFor(m, n));
      for (const m of this._all()) m.turns.delete(n);
      this._next += 1;
    }
  }

  /** Adds to turn `n` what the 3-2-1 needs. With it, the clock of a normal match starts: so does its pacing. */
  _passLock(n, players) {
    const events = this._lock.turn(n, players.map((m) => ({ name: m.name, payload: wire.parseTurn(m.turns.get(n))?.payload ?? NONE })), this.turnMs);
    if (this._lock.loadedTurn === n) this.startPacing(normalValues(this.turnMs, n));
    if (events && players.length) players[0].turns.set(n, wire.withEvents(players[0].turns.get(n), events));
  }

  _turnFor(m, n) {
    const frame = m.turns.get(n);
    const t = m.name === 'lead' && this.steersLead && wire.parseTurn(frame);
    return t && wire.eventKind(t.payload) === 'camera' ? wire.buildTurn({ ...t, payload: NONE }) : frame;
  }

  /**
   * The match has a result, but the goodbye of its last members was not recorded. Without one, the
   * viewer's SC2 would cover the result with "Waiting for players".
   */
  _leaveNow(members, n) {
    for (const m of members) {
      if (!m.gone) {
        const leave = { ...LEAVE_CODES[m.name], lastTurn: (n - 1) & 0xffff, reason: LEAVE_REASON.LEFT };
        m.gone = { last: n, left: true };
        this._leaves.push({ m, via: m.name, last: n - 1, left: true, leave, passed: false });
      }
      if (!m.turns.has(n)) {
        m.turns.set(n, wire.buildTurn({ seq: n & 0xffff, ack: n & 0xffff, sender: m.link.sender, hash: 0, payload: NONE }));
      }
    }
  }

  _passLeaves() {
    for (const m of this._all()) {
      // The connection of a member who vanished closes before anyone says so.
      const end = Math.min(m.closedAt ?? Infinity, m.gone && !m.gone.left ? m.gone.last : Infinity);
      if (this._next > end && !m.link.closed) m.link.socket.end();
    }
    for (const l of this._leaves) {
      if (l.passed || this._next <= l.last) continue;
      const own = l.left && l.via === l.m.name;
      const final = l.last + 1;
      if (own && !l.m.turns.has(final) && l.m.early !== final && !this._ended) continue; // comes with the goodbye
      l.passed = true;
      // Whoever is still there has to confirm a dropped member, not only the one who was recorded.
      const from = l.left ? [this._members[l.via]] : this._all().filter((m) => m.name === l.via || !m.gone);
      for (const m of from) m.link.sendLeave(l.leave);
      if (own && this._next === final && l.m.turns.has(final)) {
        l.m.link.send(l.m.turns.get(final));
        l.m.early = final;
      }
    }
  }

  _finish(cut) {
    this._finished = true;
    this._stopPacing();
    this.emit('finished', { cut });
  }

  _fail(err) {
    if (this._stopped || this._finished) return;
    this.stop();
    this.emit('failed', err);
  }
}

module.exports = { ViewerFeed, NAME };
