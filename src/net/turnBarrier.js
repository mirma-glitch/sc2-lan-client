'use strict';

const { FrameSplitter, parseTurn, unwrap, withCountdown } = require('./sc2Wire');

const KEEP_TURNS = 64;

/**
 * Watches the turns on the link between two SC2s, in one PC's tunnel, and can stop both SC2s at an
 * agreed turn: each PC then holds back what its own SC2 sends after that turn, so neither SC2 has
 * the turn after it from both players. Used while a replay is resumed. `recorder` (ResumeRecorder)
 * gets every frame as well, held back or not. It can also add SC2's own 3-2-1 to one turn of the
 * other player.
 */
class TurnBarrier {
  constructor({ now = () => performance.now(), recorder = null } = {}) {
    this._now = now;
    this._recorder = recorder;
    this.reset();
  }

  /** For a new pair of SC2s. Bytes that still arrive from the old pair's links are not counted. */
  reset() {
    this._over = new Set([...(this._over || []), ...(this._links?.keys() || [])]);
    this._links = new Map(); // connId -> { out, in: FrameSplitter, ahead, held, inAhead }
    this._sent = new Map(); // turn -> hash, by the SC2 on this PC
    this._received = new Map(); // the same for the other player's
    this.sent = null; // newest turn
    this.received = null;
    this.stopTurn = null;
    this._countdownTurn = null; // the other player's turn that still gets the 3-2-1
    this._lastTurnAt = this._now();
    this._error = null;
    this._recorder?.reset();
  }

  _link(connId) {
    if (!this._links.has(connId)) this._links.set(connId, { out: new FrameSplitter(), in: new FrameSplitter(), ahead: 0, held: [], inAhead: 0 });
    return this._links.get(connId);
  }

  _note(frame, inbound) {
    this._recorder?.frame(frame, inbound);
    const turn = parseTurn(frame);
    if (!turn) return null;
    const newestKey = inbound ? 'received' : 'sent';
    const number = unwrap(turn.seq, this[newestKey] ?? 0);
    if (this[newestKey] === null || number > this[newestKey]) this[newestKey] = number;
    const hashes = inbound ? this._received : this._sent;
    hashes.set(number, turn.hash);
    if (hashes.size > KEEP_TURNS) hashes.delete(hashes.keys().next().value);
    this._lastTurnAt = this._now();
    return number;
  }

  /**
   * Bytes from the other player's SC2. Returns what goes on to ours: everything, at once. Only while
   * a turn is awaited that gets the countdown, an unfinished frame waits for its end.
   */
  incoming(connId, chunk) {
    if (this._over.has(connId)) return chunk;
    const link = this._link(connId);
    const kept = Buffer.from(link.in.unread.subarray(link.inAhead)); // not passed on yet
    let frames;
    try {
      frames = link.in.push(chunk);
    } catch (err) {
      link.in = new FrameSplitter(); // SC2 sends whole frames, so the next chunk starts with one
      link.inAhead = 0;
      this._unknown(err);
      for (const frame of err.frames) this._note(frame, true);
      return Buffer.concat([kept, chunk]);
    }
    const turns = frames.map((frame) => this._note(frame, true));
    if (this._countdownTurn === null) {
      link.inAhead = link.in.pending;
      return kept.length ? Buffer.concat([kept, chunk]) : chunk;
    }
    const pass = frames.map((frame, i) => {
      const begun = link.inAhead;
      link.inAhead = 0;
      if (turns[i] === null || turns[i] !== this._countdownTurn) return frame.subarray(begun);
      this._countdownTurn = null;
      return withCountdown(frame);
    });
    if (this._countdownTurn === null) {
      pass.push(link.in.unread);
      link.inAhead = link.in.pending;
    }
    return Buffer.concat(pass);
  }

  /**
   * SC2's own 3-2-1 with turn `turn`. Both PCs must do this for the same turn, before either SC2 has
   * sent it: a game that stops on one PC only would split.
   */
  countdown(turn) {
    if (!Number.isInteger(turn) || this.received === null) throw new Error('bad countdown turn');
    if (turn <= this.received || turn <= this.sent) throw new Error('that turn has been sent already');
    if ([...this._links.values()].some((link) => link.inAhead)) throw new Error('a turn is just arriving'); // it could be this one
    this._countdownTurn = turn;
    this._recorder?.countdown(turn);
  }

  /** Bytes from our SC2. Returns those that may go to the other PC now, in order. */
  outgoing(connId, chunk) {
    if (this._over.has(connId)) return [chunk];
    const link = this._link(connId);
    let frames;
    try {
      frames = link.out.push(chunk);
    } catch (err) {
      link.out = new FrameSplitter();
      link.ahead = 0;
      this._unknown(err);
      for (const frame of err.frames) this._note(frame, false);
      return this.stopTurn === null ? [chunk] : []; // while holding, this launch is lost: check() says so
    }
    const turns = frames.map((frame) => this._note(frame, false));
    if (this.stopTurn === null) {
      link.ahead = link.out.pending; // of the unfinished frame, already passed on
      return [chunk];
    }
    const pass = [];
    frames.forEach((frame, i) => {
      const rest = Buffer.from(frame.subarray(link.ahead));
      link.ahead = 0;
      if (link.held.length || (turns[i] !== null && turns[i] > this.stopTurn)) link.held.push(rest);
      else pass.push(rest);
    });
    return pass;
  }

  _unknown(err) {
    if (this.stopTurn !== null) this._error ??= err;
  }

  close(connId) {
    const link = this._links.get(connId);
    if (link?.held.length) this._error ??= new Error('the link closed while turns were held back');
    this._links.delete(connId);
    this._over.add(connId);
  }

  /** From now on, holds back our SC2's turns after `stopTurn`. */
  hold(stopTurn) {
    if (this.stopTurn !== null) throw new Error('turns are already being held back');
    if (!Number.isInteger(stopTurn) || this.sent === null) throw new Error('bad stop turn');
    this._error = null;
    this.stopTurn = stopTurn;
  }

  /** Ends the hold. Returns [connId, bytes] pairs to send, in order. */
  release() {
    this.check();
    this.stopTurn = null;
    const out = [];
    for (const [connId, link] of this._links) {
      const rest = link.out.unread.subarray(link.ahead);
      link.ahead = link.out.pending;
      for (const bytes of [...link.held.splice(0), Buffer.from(rest)]) if (bytes.length) out.push([connId, bytes]);
    }
    return out;
  }

  check() {
    if (this._error) throw new Error(`Could not follow the match traffic: ${this._error.message}`);
  }

  /** How long no turn has passed in either direction, in ms. */
  get quietMs() {
    return this._now() - this._lastTurnAt;
  }

  /** `recent`: [turn, our hash, the other player's hash] for the newest turns both have sent. */
  report(count = 20) {
    this.check();
    const both = [...this._sent.keys()].filter((n) => this._received.has(n)).sort((a, b) => a - b).slice(-count);
    return { sent: this.sent, received: this.received, recent: both.map((n) => [n, this._sent.get(n), this._received.get(n)]) };
  }
}

module.exports = { TurnBarrier };
