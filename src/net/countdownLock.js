'use strict';

const { COUNTDOWN } = require('./sc2Wire');

const LOCK = Buffer.from('0f00', 'hex'); // player state 0 on: the game stands still, nothing is shown
const UNLOCK = Buffer.from('1000', 'hex');
const DONE = 0x100d; // "my 3-2-1 is over"
const DONE_BYTES = Buffer.from('100d', 'hex');
const PAUSE = 0x0f11;
const RESUME = 0x1011;
const LOADED = 0x04;
/** Events whose length is known: match start, loaded, player state on / off, two with a clock value. */
const LENGTHS = { 0x02: 1, [LOADED]: 1, 0x0f: 2, 0x10: 2, 0x76: 5, 0x77: 5 };
const GIVE_UP_MS = 15000; // SC2's 3-2-1 takes about 4.35 s

/** The events a payload starts with, as far as their lengths are known, and the unread rest. */
function readEvents(payload) {
  const events = [];
  let at = 0;
  for (let size; at < payload.length; at += size) {
    size = LENGTHS[payload[at]];
    if (!size || at + size > payload.length) break;
    events.push(size === 2 ? payload.readUInt16BE(at) : payload[at]);
  }
  return { events, rest: payload.subarray(at) };
}

/**
 * Makes a spectator's SC2 leave the 3-2-1 in the same turn as the players.
 *
 * SC2 goes on at the first DONE of any member. The spectator's own counts in its SC2, but the players
 * never get it. It comes by the clock, so after a hitch or just by chance it can be some turns before
 * theirs, and that SC2 would be loops ahead for good. So its game is locked during the 3-2-1, and
 * unlocked in the very turn of the players' first DONE. The turns decide, no longer the time.
 */
class CountdownLock {
  /** @param {boolean} o.resumed  a resumed match: its 3-2-1 was put into a turn. Else SC2 shows it once both players have loaded. */
  constructor({ resumed }) {
    this._resumed = resumed;
    this._loaded = new Set();
    this.loadedTurn = null; // a normal match: the turn in which the second player had loaded
    this._since = null; // the turn from which on the 3-2-1 runs
    this._stood = 0; // turns since then, without those of a pause
    this._paused = false;
    this._locked = false;
  }

  /** SC2 is in its 3-2-1. */
  get running() { return this._since !== null; }

  /** Whether the 3-2-1 starts with turn `n`. */
  _starts(players) {
    if (this._resumed) return players.some((p) => p.payload.subarray(0, COUNTDOWN.length).equals(COUNTDOWN));
    if (this._loaded === null) return false; // only once in a match
    for (const p of players) if (readEvents(p.payload).events.includes(LOADED)) this._loaded.add(p.name);
    if (this._loaded.size < 2) return false;
    this._loaded = null;
    return true;
  }

  /**
   * To be called for every turn, in order.
   *
   * Throws where it cannot know the right turn: then this SC2 must not go on, as it could be loops
   * away from the match without anyone noticing.
   * - The bytes of DONE stand behind an event of unknown length. They may be DONE or part of
   *   something else. Later turns do not settle it: a player sends DONE again after someone leaves.
   * - DONE does not come at all.
   * @param {{ name: string, payload: Buffer }[]} players  the players still in the match, and no
   *   other member: a Lead Observer repeats their events
   * @returns {Buffer|null} what to put in front of one player's payload
   */
  turn(n, players, turnMs) {
    if (this._since === null) {
      if (this._starts(players)) {
        Object.assign(this, { _since: n, _stood: 0, _paused: false });
        if (!this._resumed) this.loadedTurn = n;
      }
      return null;
    }
    const read = players.map((p) => readEvents(p.payload));
    const ending = players.length < 2; // a player has left: only the result is still to come
    if (ending || read.some((r) => r.events.includes(DONE))) {
      const events = this._locked ? UNLOCK : null;
      this._since = null;
      this._locked = false;
      return events;
    }
    if (read.some((r) => r.rest.includes(DONE_BYTES))) throw new Error('the end of the countdown was unclear in the match data');
    for (const e of read.flatMap((r) => r.events)) if (e === PAUSE || e === RESUME) this._paused = e === PAUSE;
    if (!this._paused) this._stood += 1;
    if (this._stood * turnMs > GIVE_UP_MS) throw new Error('the end of the countdown was not found in the match data');
    if (this._locked) return null;
    this._locked = true;
    return LOCK;
  }
}

module.exports = { CountdownLock };
