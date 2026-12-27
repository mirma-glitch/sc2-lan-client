'use strict';

const { UNITS, LOOP_UNITS } = require('../sc2/turnSettings');

/**
 * Decides when a spectator's SC2 gets its next turn, so that the match runs at 100% speed
 * without motion standing still, at any turn length. Delivery time is all it changes: no memory access, and nothing
 * that the players or the simulation could notice.
 *
 * SC2 takes a turn when its turn timer allows, then shows the turn's loops. How far the loops trail
 * the timer is the reserve: below 0 motion stands still, above one turn time is lost for good. SC2
 * catches up as long as its next turn is there, which uses the reserve up. Without that turn it runs
 * at 98% and wins some back. So holding the next turn for part of a turn length refills the reserve.
 * Only a spectator that is behind has its next turn waiting and needs this.
 * Measurements: docs/LATENCY_OPTIMIZATION_NOTES.md, "Spectator pacing".
 */
const ONE = 4096; // one game loop in SC2's budget of loops to run
const LOOP_MS = (LOOP_UNITS * 1000) / ONE; // how long SC2 shows one loop at plain speed
const CLOCK = 0.992; // SC2's frame clock against real time at 60 FPS; slower above that
const FRAME_MS = 17; // a turn taken this late may just have waited for the next frame
const LOW = 0.35; // of a turn length: below this reserve, refill it
const HIGH = 0.65; // above this one, let SC2 catch up
const HOLD = 0.55; // of a turn length
const STAY_TURNS = 8; // pacing stays on this long after the last turn that called for it
/**
 * Of a turn length, per turn: from here on SC2's catch-up quickly uses the reserve up. Measured
 * without pacing: 91, 65 and 62 ms (1.5 to 2.4%) stand still 0 to 2% of the time; 78, 143, 100 and
 * 150 ms (10 to 33%) 7 to 31%.
 */
const DRAINING = 0.05;

/**
 * The values of a normal match, for any turn length. SC2 works out itself what a turn is worth. Only
 * the players' SC2s get a ClientTurnBuffer (at 150 ms), so a spectator's is SC2's default, 0.
 * @param {number} loaded  the turn in which the second player had loaded; the loop budget starts after it
 */
function normalValues(turnMs, loaded) {
  return { turnMs, perTurn: UNITS.normal(turnMs), buffer: 0, turn: loaded + 1 };
}

class ViewerPacer {
  /**
   * @param {number} o.turnMs   turn length
   * @param {number} o.perTurn  what a turn adds to the loop budget, in SC2's units (182 = one loop)
   * @param {number} o.buffer   this SC2's ClientTurnBuffer
   * @param {number} o.turn     the first turn with these values; the loop budget is empty before it
   */
  constructor({ turnMs, perTurn, buffer, turn }) {
    if (![turnMs, perTurn, buffer, turn].every(Number.isFinite) || turnMs <= 0 || perTurn < LOOP_UNITS) throw new Error('bad pacing values');
    this.turnMs = turnMs;
    this.budget = Math.floor((perTurn * ONE) / LOOP_UNITS);
    this.firstTurn = turn;
    this.fastGain = this._gainPerTurn(buffer, 0);
    this.slowGain = this._gainPerTurn(buffer, -1);
    /**
     * Where the catch-up uses the reserve up, one waiting turn is enough to make motion uneven.
     * Elsewhere SC2 is (nearly) smooth by itself. There a spectator that keeps up often has one
     * waiting too, and a refilled reserve would stay as delay, so it takes a whole turn more.
     */
    this.minAhead = -this.fastGain > DRAINING * turnMs ? 1 : 2;
    this.reserve = 0; // ms, estimated
    this._refill = true;
    this._slow = true; // SC2 had to do without its next turn
    this._slot = null; // when SC2's turn timer allowed the newest turn
    this._turn = null;
    this._lastBehind = -Infinity;
  }

  /** Reserve won (or lost) per turn, averaged over what may be left in the budget. */
  _gainPerTurn(buffer, buffered) {
    let sum = 0;
    for (let left = 0; left < ONE; left += 64) {
      let budget = left + this.budget;
      let shown = 0;
      let loops = 0;
      for (; budget >= ONE; loops++) {
        budget -= ONE;
        shown += LOOP_MS / CLOCK / Math.max(1, (budget - (this.budget * buffer) / ONE) / ONE + buffered);
      }
      sum += shown - (loops * ONE * this.turnMs) / this.budget;
    }
    return sum / (ONE / 64);
  }

  /** What was left in the budget when SC2 took the turn before `turn`. */
  _left(turn) {
    const n = ((turn - this.firstTurn - 1) * this.budget) % ONE;
    return n < 0 ? n + ONE : n;
  }

  /**
   * SC2's own frame for `turn` has arrived, which it sends as it takes the turn before.
   * @param {number} at     now, in ms
   * @param {number} ahead  how many turns from `turn` on are here already
   * @returns {number} for how many ms to hold `turn`; 0: do not hold anything
   */
  take(at, turn, ahead) {
    if (this._slot === null) { this._slot = at; this._turn = turn; }
    this._slot += this.turnMs * (turn - this._turn);
    this._turn = turn;
    // SC2's timer never runs early, and forgives up to one turn. Anything else: start again from here.
    if (at < this._slot || at - this._slot > this.turnMs) this._slot = at;
    const late = at - this._slot;
    const unshown = (this.turnMs * this._left(turn)) / this.budget;
    const drifted = this.reserve + (this._slow ? this.slowGain : this.fastGain);
    this.reserve = Math.max(-20, late > 1.3 * FRAME_MS + 2
      ? late + unshown - FRAME_MS / 2 // SC2 took it late because loops were still to be shown
      : Math.min(drifted, unshown + FRAME_MS));
    if (this.reserve < LOW * this.turnMs) this._refill = true;
    else if (this.reserve > HIGH * this.turnMs) this._refill = false;
    if (ahead >= this.minAhead) this._lastBehind = turn;
    const hold = this._refill && turn - this._lastBehind <= STAY_TURNS;
    this._slow = hold || ahead < 1;
    return hold ? HOLD * this.turnMs : 0;
  }
}

module.exports = { ViewerPacer, normalValues, STAY_TURNS };
