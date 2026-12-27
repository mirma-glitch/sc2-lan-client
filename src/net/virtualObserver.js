'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const wire = require('./sc2Wire');

/**
 * Virtual Observer: joins a match as its third lobby member, without an SC2, and answers every
 * turn so that no spectator can hold up the players. Rules and evidence:
 * docs/VIRTUAL_OBSERVER_PLAN.md sections 3.5, 3.6 and 4.
 *
 * Both players pass turn n only with this observer's turn n, so nothing slow may run in this
 * process during a match, and nothing about a viewer may be awaited here.
 */
const { OP, LEAVE_REASON } = wire;
const LOCAL = '127.0.0.1';
const NONE = Buffer.alloc(0);
const MEMBER = { 1: 'host', 2: 'guest' }; // member numbers in a leave frame (12)
const TIMEOUTS = Object.freeze({
  firstTurnMs: 6000, // from dialling Host
  lobbyMs: 2000, // from the start of the lobby frame (09) to its end
  stateBlobMs: 60000, // from Host's start command; the map loads in between
});
const CAMERA_FIELDS = ['target', 'distance', 'pitch', 'yaw'];
const sameField = (a, b) => a === b || Boolean(a?.x !== undefined && a.x === b?.x && a.y === b.y); // a number, or a target

/** Everything a viewer's feed needs, in order. Viewers read at their own pace; nobody waits for them. */
class MatchHistory {
  constructor() {
    this.records = [];
    this.ended = false;
    this._listeners = new Set();
    this._scheduled = null;
  }

  append(record) {
    if (this.ended) return;
    this.records.push(record);
    if (record.type === 'end') this.ended = true;
    if (!this._scheduled && this._listeners.size) this._scheduled = setImmediate(() => this._notify());
  }

  /** Up to `max` records from index `from`. The caller keeps its own position. */
  read(from, max = 256) {
    return this.records.slice(from, from + max);
  }

  /**
   * `listener` is called after new records, never from inside the turn loop. One that throws or
   * rejects is dropped. Returns the function that ends the subscription.
   */
  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify() {
    this._scheduled = null;
    for (const listener of [...this._listeners]) {
      const drop = () => this._listeners.delete(listener);
      try {
        Promise.resolve(listener()).catch(drop);
      } catch {
        drop();
      }
    }
  }
}

/**
 * One TCP link to an SC2: framing, sequence numbers and the acknowledgements it expects.
 * `session`: number of the next session frame from here, needed by whoever sends a leave frame.
 */
class PlayerLink {
  constructor(socket, sender, { onFrame, onData = () => {}, onBroken, onClose, session = null }) {
    this.socket = socket;
    this.closed = false;
    this._session = session;
    this._sessionExpected = 0;
    this.newestTurn = null; // full counter value, not the 16 bits on the wire
    this.sender = sender;
    this._loadSent = 0;
    this._loadExpected = 0;
    this._lastLeave = null;
    const splitter = new wire.FrameSplitter();
    let broken = false;
    socket.setNoDelay(true);
    socket.on('error', () => {}); // 'close' follows
    socket.on('close', () => {
      this.closed = true;
      onClose();
    });
    socket.on('data', (chunk) => {
      if (broken) return;
      let frames;
      try {
        frames = splitter.push(chunk);
      } catch (err) {
        frames = err.frames;
        broken = err;
      }
      for (const frame of frames) if (this._acknowledge(frame)) onFrame(frame);
      if (broken) onBroken(broken);
      else onData(splitter.pending);
    });
  }

  send(frame) {
    if (this.socket.writable) this.socket.write(frame);
  }

  sendLoad(value) {
    this.send(wire.buildLoad({ seq: this._loadSent, ack: this._loadExpected, sender: this.sender, value }));
    this._loadSent = wire.next(this._loadSent);
  }

  /** Passes on another member's parsed leave frame with this link's own numbers. */
  sendLeave({ memberCode, member, lastTurn, reason }) {
    this.send(wire.buildLeave({
      seq: this._nextSession(), ack: this._sessionExpected, sender: this.sender, memberCode, member, lastTurn, reason,
    }));
  }

  _nextSession() {
    const n = this._session;
    this._session = wire.next(n);
    return n;
  }

  _short(op, seq, ack) {
    this.send(wire.buildShort(op, { seq, ack, sender: this.sender }));
  }

  /** Answers what needs an answer. False: a repeated leave frame, already handled. */
  _acknowledge(frame) {
    const op = wire.opcode(frame);
    const seq = wire.seqOf(frame);
    const expected = wire.next(seq);
    if ([OP.HELLO, OP.JOIN, OP.KEEPALIVE, OP.KEEPALIVE_REPLY, OP.LEAVE].includes(op)) this._sessionExpected = expected;
    if (op === OP.KEEPALIVE) {
      this._short(OP.KEEPALIVE_REPLY, this._session === null ? wire.ackOf(frame) : this._nextSession(), expected);
    } else if (op === OP.TURN_ACK) {
      const n = wire.next((this.newestTurn ?? 0) & 0xffff);
      this._short(OP.TURN_ACK, n, n);
    } else if (op === OP.LOAD) {
      if (wire.newer(expected, this._loadExpected)) this._loadExpected = expected;
      this._short(OP.LOAD_ACK, this._loadExpected, this._loadExpected);
    } else if ([OP.LOBBY, OP.MEMBER_JOINED, OP.KEEPALIVE_REPLY, OP.LEAVE].includes(op)) {
      this._short(OP.SESSION_ACK, expected, expected);
      if (op === OP.LEAVE) {
        if (this._lastLeave !== null && !wire.newer(seq, this._lastLeave)) return false;
        this._lastLeave = seq;
      }
    }
    return true;
  }
}

/**
 * Events:
 *  - `joined`: its first turn is out, so the next member may join.
 *  - `started`: the match state has been passed on; from here only the players' SC2s decide.
 *  - `failed` (Error): could not get that far. Everything is closed already.
 *  - `warning` (Error): a player's bytes became unreadable during the match.
 *  - `closed`: both players are gone. Everything is closed already.
 */
class VirtualObserver extends EventEmitter {
  constructor({
    hostPort, listenPort, name = 'Observer', slot = 2,
    ready = Buffer.from([0x00, 0x20 | slot, 0x01, 0x00]), // null: never says it is ready
    timeouts = {},
    history = new MatchHistory(),
    onTurn = null, // (turn, frame) for every turn it sends; must be quick
  }) {
    super();
    Object.assign(this, { hostPort, listenPort, name, ready, history });
    this.id = wire.randomId();
    this._onTurn = onTurn;
    this._camera = null; // newest wanted camera fields, not sent yet
    this._cameraSent = {};
    this.stopped = false;
    this.started = false; // the state blob is out
    this._timeouts = { ...TIMEOUTS, ...timeouts };
    this._timers = new Map();
    this._server = null;
    this._links = { host: null, guest: null };
    this._pending = { host: new Map(), guest: new Map() }; // turn -> { hash, payload }, not answered yet
    this._early = []; // history records from before the roster entry
    this._offer = null;
    this._reply = null;
    this._lobby = null;
    this._joinTurn = null; // Host's turn that announced this observer
    this._next = null; // the turn to send next
    this._startTurn = null;
    this._loads = new Set();
    this._echo = []; // 'loaded' and 'matchBegin' still to be repeated
    this._loadedSeen = false;
    this._begins = { host: 0, guest: 0, echoed: 0 };
    this._lastTurn = {}; // member who left or was dropped -> their last turn
  }

  /** Opens the port that the Guest dials. Rejects if it is taken. */
  listen() {
    return new Promise((resolve, reject) => {
      if (this.stopped) return reject(new Error('stopped'));
      const server = net.createServer((socket) => {
        if (this.stopped || this._links.guest) return socket.destroy();
        this._links.guest = this._link('guest', socket);
        return this._begin();
      });
      this._server = server;
      server.once('error', reject);
      return server.listen(this.listenPort, LOCAL, () => {
        server.off('error', reject);
        server.on('error', () => {});
        resolve();
      });
    });
  }

  /** Joins Host's lobby. Call after listen(), once the Guest holds its slot. `offer`: Host's UDP frame 04. */
  join(offer) {
    if (this.stopped || this._links.host) return;
    const { session } = wire.parseOffer(offer);
    this._offer = Buffer.from(offer);
    this._arm('firstTurn', this._timeouts.firstTurnMs, 'the SC2 lobby did not accept it in time');
    const socket = net.connect(this.hostPort, LOCAL);
    this._links.host = this._link('host', socket);
    this._links.host.send(wire.buildHello({ sender: this.id, session, port: this.listenPort }));
  }

  /** Closes every socket and timer. No event follows. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    this._server?.close();
    for (const link of Object.values(this._links)) link?.socket.destroy();
    for (const waiting of Object.values(this._pending)) waiting.clear();
    this.history.append({ type: 'end' });
  }

  /** A turn of another observer in the same match, for the viewers. */
  recordTurn(member, turn, frame) {
    this._record({ type: 'turn', member, turn, frame });
  }

  /** How many turns ago `turn` was. */
  turnsSince(turn) { return (this._next ?? turn) - turn; }

  /**
   * Lead Observer: moves its camera with the next turn. Only the newest value of each field counts,
   * and no turn ever waits for one. `fields` must come from wire.plainCamera().
   */
  moveCamera(fields) { this._camera = { ...this._camera, ...fields }; }

  /** Whoever steered it is gone: the camera rests where it is. */
  releaseCamera() { this._camera = null; }

  _cameraPayload() {
    if (!this._camera || !this._begins.echoed) return null; // not before the match has begun
    const changed = {};
    for (const k of CAMERA_FIELDS) {
      if (this._camera[k] !== undefined && !sameField(this._camera[k], this._cameraSent[k])) changed[k] = this._camera[k];
    }
    this._camera = null;
    if (!Object.keys(changed).length) return null;
    Object.assign(this._cameraSent, changed);
    return wire.encodeCamera(changed);
  }

  _arm(key, ms, what) {
    if (!this._timers.has(key)) this._timers.set(key, setTimeout(() => this._fail(what), ms));
  }

  _disarm(key) {
    clearTimeout(this._timers.get(key));
    this._timers.delete(key);
  }

  _fail(what) {
    if (this.stopped || this.started) return;
    this.stop();
    this.emit('failed', new Error(what));
  }

  _link(who, socket) {
    return new PlayerLink(socket, this.id, {
      onFrame: (frame) => { if (!this.stopped) this._receive(who, frame); },
      onData: (pending) => {
        if (who === 'host' && this._reply && !this._lobby && pending) {
          this._arm('lobby', this._timeouts.lobbyMs, "the SC2 lobby's description could not be read");
        }
      },
      // Closing the link would freeze both players. The other one's turns are enough to go on.
      onBroken: (err) => {
        if (!this.started) this._fail(`unreadable data from SC2 (${who}): ${err.message}`);
        else if (!this.stopped) this.emit('warning', err);
      },
      onClose: () => this._closed(who),
    });
  }

  /** A closed link says nothing to the other player: only SC2's own timeout may drop someone. */
  _closed(who) {
    if (this.stopped) return;
    if (who === 'guest' && this._next === null) return void this._forgetGuest();
    this._record({ type: 'closed', member: who, turn: this._links[who].newestTurn });
    if (who === 'host' && this._next === null) return this._fail('the SC2 lobby closed the connection');
    const { host, guest } = this._links;
    if (!host?.closed || !guest?.closed) return undefined;
    if (!this.started) return this._fail('both players closed the connection');
    this.stop();
    return this.emit('closed');
  }

  /**
   * It was not the Guest of this match, but most likely their SC2 from the last one: that one may
   * still show its result, dials the same port again, and is closed only then.
   */
  _forgetGuest() {
    this._links.guest = null;
    this._pending.guest.clear();
    this._early = this._early.filter((r) => r.member !== 'guest' && r.via !== 'guest');
  }

  _record(record) {
    if (this._joinTurn === null) this._early.push(record);
    else this.history.append(record);
  }

  _receive(who, frame) {
    switch (wire.opcode(frame)) {
      case OP.HELLO_REPLY:
        if (who !== 'host' || this._reply) return;
        this._reply = frame;
        this._links.host.send(wire.buildJoin({
          sender: this.id, identity2: wire.randomId(), port: this.listenPort, name: this.name,
        }));
        return;
      case OP.LOBBY:
        if (who !== 'host' || this._lobby) return;
        this._lobby = frame;
        this._disarm('lobby');
        return;
      case OP.TURN:
        this._receiveTurn(who, frame);
        return;
      case OP.LOAD: {
        const value = wire.parseLoad(frame)?.value;
        if (!value) return; // a text about a resumed match: acknowledged, not repeated
        const key = value.toString('hex');
        if (this._loads.has(key)) return;
        this._loads.add(key);
        for (const link of Object.values(this._links)) link?.sendLoad(value);
        return;
      }
      case OP.LEAVE:
        this._receiveLeave(who, frame);
        return;
      default:
    }
  }

  _receiveTurn(who, frame) {
    const h = wire.turnHeader(frame);
    if (h.relayed) {
      if (who === 'host') this._record({ type: 'relayed', frame });
      return;
    }
    const link = this._links[who];
    const n = link.newestTurn === null ? h.seq : wire.unwrap(h.seq, link.newestTurn);
    const mine = who === 'host' && this._joinTurn === null && wire.parseRoster(frame)?.identity1 === this.id;
    if (!mine && link.newestTurn !== null && n <= link.newestTurn) return; // sent again
    link.newestTurn = Math.max(n, link.newestTurn ?? n);
    this._record({ type: 'turn', member: who, turn: n, frame });
    if (mine) {
      this._joined(n);
      return;
    }

    const payload = wire.parseTurn(frame)?.payload ?? NONE; // a roster entry is not a payload
    this._noteEvents(who, n, payload);
    if (this._next === null || n >= this._next) this._pending[who].set(n, { hash: h.hash, payload });
    this._advance();
  }

  _joined(turn) {
    if (!this._lobby) {
      this._fail('the SC2 lobby announced it without a description');
      return;
    }
    this._joinTurn = turn;
    this.history.append({ type: 'start', offer: this._offer, reply: this._reply, lobby: this._lobby, joinTurn: turn });
    // A viewer's SC2 is shown the turn before the roster entry too, but nothing older.
    for (const r of this._early.splice(0)) if (r.type !== 'turn' || r.turn >= turn - 1) this.history.append(r);
    this._begin();
  }

  /** The first turn needs both the roster entry and the Guest's connection. */
  _begin() {
    if (this._next !== null || this._joinTurn === null || !this._links.guest) return;
    this._disarm('firstTurn');
    this._next = this._joinTurn + 1;
    for (const waiting of Object.values(this._pending)) {
      for (const n of waiting.keys()) if (n <= this._next) waiting.delete(n);
    }
    this._send(0, NONE);
    this.emit('joined');
    this._advance();
  }

  /** Remembers what has to be repeated: 'loaded' once, 'matchBegin' once per round of the players. */
  _noteEvents(who, n, payload) {
    const kind = wire.eventKind(payload);
    if (kind === 'start' && who === 'host' && this._startTurn === null) {
      this._startTurn = n;
      this._arm('stateBlob', this._timeouts.stateBlobMs, 'the match did not finish loading in time');
    } else if (this._startTurn === null) {
      return;
    }
    if (kind === 'loaded' && !this._loadedSeen) {
      this._loadedSeen = true;
      this._echo.push(payload);
    } else if (kind === 'matchBegin' && ++this._begins[who] > this._begins.echoed) {
      this._begins.echoed = this._begins[who]; // after someone leaves, the others send it again
      this._echo.push(payload.subarray(0, 2));
    }
  }

  _receiveLeave(via, frame) {
    const { member, lastTurn, reason } = wire.parseLeave(frame);
    const who = MEMBER[member]; // need not be the sender
    const last = wire.unwrap(lastTurn, this._links[via].newestTurn ?? lastTurn);
    this._record({ type: 'leave', via, member: who ?? null, turn: last, reason, frame });
    if (!who || this._lastTurn[who] !== undefined) return;
    this._lastTurn[who] = reason === LEAVE_REASON.LEFT ? last + 1 : last; // a leaver sends one more turn
    this._disarm('stateBlob'); // nobody is loading any more
    this._advance();
  }

  /** Answers every turn that can be answered. Pause, chat, commands: all the same, only the hash counts. */
  _advance() {
    while (this._next !== null && !this.stopped) {
      const n = this._next;
      const host = this._pending.host.get(n);
      const guest = this._pending.guest.get(n);
      if (!host && !guest) return;
      if (!(host && guest) && this._needsBoth(n, host ? 'guest' : 'host')) return;
      this._pending.host.delete(n);
      this._pending.guest.delete(n);
      this._send((host || guest).hash, this._payload(n, host, guest));
    }
  }

  /**
   * From the ready turn until the state blob is out, answering the first player alone could miss
   * the start command or the blob, and loading would then hang on both PCs.
   */
  _needsBoth(n, missing) {
    return !this.started && n > this._joinTurn + 2 && !(n > this._lastTurn[missing]);
  }

  _payload(n, host, guest) {
    if (n === this._joinTurn + 2) return this.ready || NONE;
    if (!this.started && this._startTurn !== null && n > this._startTurn && host?.payload.length && guest?.payload.length) {
      const blob = wire.sharedEnding(host.payload, guest.payload);
      if (blob) {
        this.started = true;
        this._disarm('stateBlob');
        setImmediate(() => { if (!this.stopped) this.emit('started'); });
        return blob;
      }
    }
    return (this.started && (this._echo.shift() || this._cameraPayload())) || NONE;
  }

  _send(hash, payload) {
    const turn = this._next;
    const seq = turn & 0xffff;
    const frame = wire.buildTurn({ seq, ack: seq, sender: this.id, hash, payload });
    this._next += 1;
    this._links.host.send(frame);
    this._links.guest.send(frame);
    this._onTurn?.(turn, frame);
  }
}

/**
 * Decides when the observer may join: Host has offered its lobby, and the Guest's join request
 * (07) has passed, so that the players hold slots 0 and 1. Calls `onReady(offer)` once.
 */
class LobbyWatcher {
  constructor(onReady, { settleMs = 300 } = {}) {
    this._onReady = onReady;
    this._settleMs = settleMs;
    this._offer = null;
    this._guestJoined = false;
    this._splitters = new Map();
    this._timer = null;
    this._done = false;
  }

  /** Any UDP packet that Host's SC2 sent to the Guest. */
  hostUdp(msg) {
    if (this._done || !wire.parseOffer(msg)) return;
    this._offer = Buffer.from(msg);
    this._check();
  }

  /** Bytes from the Guest to Host on one TCP connection. */
  guestTcp(connId, chunk) {
    if (this._done || this._guestJoined) return;
    if (!this._splitters.has(connId)) this._splitters.set(connId, new wire.FrameSplitter());
    let frames;
    try {
      frames = this._splitters.get(connId).push(chunk);
    } catch (err) {
      frames = err.frames; // not SC2's protocol; the observer's own timeouts deal with the rest
    }
    if (!frames.some((f) => wire.opcode(f) === OP.JOIN)) return;
    this._guestJoined = true;
    this._splitters.clear();
    this._check();
  }

  _check() {
    if (!this._offer || !this._guestJoined || this._timer) return;
    this._timer = setTimeout(() => {
      this._done = true;
      this._onReady(this._offer);
    }, this._settleMs);
  }

  stop() {
    this._done = true;
    clearTimeout(this._timer);
    this._splitters.clear();
  }
}

module.exports = { VirtualObserver, MatchHistory, PlayerLink, LobbyWatcher, TIMEOUTS };
