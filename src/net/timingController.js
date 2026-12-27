'use strict';

const { turnSettings, gameMs } = require('../sc2/turnSettings');
const { CountdownLock } = require('./countdownLock');
const { ViewerPacer, normalValues } = require('./viewerPacer');
const { PlayerShadow } = require('./playerShadow');

const WATCH_MS = 50;
const STALL_MS = 40; // a timer this late: the process stood still

/**
 * The timing of one match on one PC: the agreed turn length and what a turn is worth, the phase, and
 * when a turn goes to this PC's SC2. One for each player (in its SC2Tunnel) and one for each
 * spectator (in its ViewerFeed); normal matches and resumed ones alike.
 *
 * Who may decide what:
 * - A player's turn always goes on at once. The tunnel never asks. With `shadow` the controller works
 *   out what adaptive timing would do (PlayerShadow) and reports it.
 * - A spectator's turn may be held for part of a turn (ViewerPacer), on the spectator's PC only.
 *   Nothing leads from there back to a player.
 * - The turn length is agreed before the match, by the two players' PCs alone (TurnCoordinator,
 *   ResumeCoordinator), and never changes in it.
 *
 * Phases: 'loading', 'countdown', 'live', 'ended', or 'unclear' if the 3-2-1 could not be followed.
 * They follow from the turns, not from the clock, so a spectator who is minutes behind gets the same.
 * A player's PC sees them only with `shadow`; without it a normal match stays at 'loading'.
 */
class TimingController {
  /**
   * @param {'player'|'viewer'} o.side
   * @param {'normal'|'rehost'} o.kind
   * @param {number} [o.turnMs]  if it is agreed already
   * @param {boolean} [o.shadow]  players only, off by default
   * @param {string} [o.policy]  the lobby host's choice, for the shadow report
   * @param {(text: string) => void} [o.onReport]  gets the shadow report once, at the end
   */
  constructor({ side, kind = 'normal', turnMs = null, shadow = false, policy, onReport = () => {}, now = () => performance.now() }) {
    if (side !== 'player' && side !== 'viewer') throw new Error('bad side');
    Object.assign(this, { side, kind, _now: now, _onReport: onReport });
    this.shadow = shadow === true && side === 'player' ? new PlayerShadow({ policy }) : null;
    this.shadowError = null;
    this._ended = false;
    this._watch = null; // timer
    this._pacer = null; // spectators, see startPacing()
    this._hold = null; // { turn, until, over }: `turn` is passed on at `until`; those after it with the viewer's next frame, or at `over`
    this.held = 0; // spectators: turns held so far
    this.turnMs = turnMs;
    this._startOver();
    if (turnMs !== null) this.agree({ turnMs });
  }

  _startOver() {
    this._lock = new CountdownLock({ resumed: this.kind === 'rehost' });
    this._live = false;
    this._unclear = false;
    this.settings = null;
  }

  // --- The agreed turn ---

  /**
   * The turn length of this match. `units` and `buffer` as SC2 really has them, if the memory helper
   * has said so; else as the table says. A length that the table does not have still counts for
   * `turnMs`, but nothing is worked out from it.
   */
  agree({ turnMs, units, buffer }) {
    this.turnMs = turnMs;
    const known = turnSettings(this.kind, turnMs);
    this.settings = known && Object.freeze({
      ...known,
      ...(Number.isFinite(units) ? { units, gameMs: gameMs(units) } : {}),
      ...(Number.isFinite(buffer) ? { buffer } : {}),
    });
  }

  /** A resumed match runs from here on; its 3-2-1, if any, comes with the next turns. */
  go() { this._live = true; }

  // --- Phase ---

  get phase() {
    if (this._ended) return 'ended';
    if (this._unclear) return 'unclear';
    if (this._lock.running) return 'countdown';
    return this._live ? 'live' : 'loading';
  }

  /**
   * For every turn, in order: follows the 3-2-1. Starts the pacing of a normal match for a spectator.
   * @param {{ name: string, payload: Buffer }[]} players  see CountdownLock.turn(), also for the result and what it throws
   */
  turn(n, players) {
    const ran = this._lock.running;
    let events;
    try {
      events = this._lock.turn(n, players, this.turnMs);
    } catch (err) {
      this._unclear = true;
      throw err;
    }
    if (ran && !this._lock.running) this._live = true;
    if (this.side === 'viewer' && this._lock.loadedTurn === n) this.startPacing(normalValues(this.turnMs, n));
    return events;
  }

  // --- A spectator's turns ---

  /** Paces from turn `turn` on. Values that make no sense: every turn goes on at once. */
  startPacing(values) {
    this.stopPacing();
    if (this.side !== 'viewer' || this._ended) return;
    if (this.kind === 'rehost') this.go(); // its values are those of live play
    try {
      this._pacer = new ViewerPacer(values);
    } catch { /* unknown values: normal delivery */ }
  }

  stopPacing() {
    this._pacer = null;
    this.release();
  }

  /** Ends a hold. */
  release() { this._hold = null; }

  /**
   * The spectator's SC2 has just sent its frame for `turn`, so a hold for the turn before is over.
   * @param {() => number} countAhead  how many turns from `turn` on are here already
   * @returns {{ ms: number, over: number }|null}  hold `turn` for `ms`, then call open(); after `over` ms call release()
   */
  viewerTook(turn, countAhead) {
    this.release();
    if (!this._pacer || turn <= this._pacer.firstTurn) return null;
    const { turnMs } = this._pacer;
    let ms;
    try {
      ms = this._pacer.take(this._now(), turn, countAhead());
    } catch {
      ms = NaN;
    }
    if (!(ms >= 0 && ms < turnMs)) {
      this.stopPacing(); // never again in this match
      return null;
    }
    if (ms === 0) return null;
    const now = this._now();
    this._hold = { turn, until: now + ms, over: now + 2 * turnMs };
    this.held += 1;
    return { ms, over: 2 * turnMs };
  }

  /** The held turn may go. */
  open() {
    if (this._hold) this._hold.until = -Infinity;
  }

  /** The last turn that may go to the spectator's SC2 now. Should a timer fail, asking again will do. */
  get lastTurn() {
    if (!this._hold) return Infinity;
    const now = this._now();
    if (now >= this._hold.over) return Infinity;
    return now < this._hold.until ? this._hold.turn - 1 : this._hold.turn;
  }

  // --- A player's turns: looked at after they have been passed on, only with `shadow` ---

  get watching() { return this.shadow !== null && !this._ended; }

  _look(fn) {
    if (!this.watching) return;
    this._safely(() => {
      this._startWatch();
      fn(this.shadow, this._now());
    });
  }

  /** Nothing of the report may ever reach the match or its clean-up: the first error ends the report. */
  _safely(fn) {
    try {
      return fn();
    } catch (err) {
      this.shadow = null;
      this.shadowError = String(err?.message ?? err);
      this._stopWatch();
      console.warn(`[SC2 LAN Client] Timing report stopped, the match is not affected: ${this.shadowError}`);
      return null;
    }
  }

  /** TCP bytes that this PC's SC2 has sent, or got. */
  sent(connId, chunk) { this._bytes('sent', connId, chunk); }

  received(connId, chunk) { this._bytes('received', connId, chunk); }

  _bytes(way, connId, chunk) {
    this._look((shadow, now) => shadow.bytes(way, connId, chunk, now, {
      settings: this.settings,
      turn: (n, players) => { this.turn(n, players); return this.phase; },
    }));
  }

  rtt(ms) { this._look((shadow, now) => shadow.rtt(now, ms)); }

  /** The time between two of SC2's answers to API pings. */
  frameGap(ms) { this._look((shadow, now) => shadow.frame(now, ms)); }

  stall(from, to) { this._look((shadow) => shadow.stall(from, to)); }

  _startWatch() {
    if (this._watch) return;
    let last = this._now();
    this._watch = setInterval(() => {
      const now = this._now();
      if (now - last > WATCH_MS + STALL_MS) this.stall(last, now);
      last = now;
    }, WATCH_MS);
    this._watch.unref?.();
  }

  _stopWatch() {
    clearInterval(this._watch);
    this._watch = null;
  }

  // --- Ending ---

  /** New SC2s for the same match: a resumed one that starts over. */
  reset() {
    if (this._ended) return;
    this.stopPacing();
    this._startOver();
    this._safely(() => this.shadow?.reset());
  }

  end() {
    if (this._ended) return;
    this.stopPacing();
    this._stopWatch();
    this._safely(() => {
      const text = this.shadow?.count.turns > 0 && this.describe();
      if (text && this.shadow) this._onReport(text);
    });
    this._ended = true;
  }

  /** One line for the debug bundle and the log. */
  describe() {
    const { settings, side } = this;
    const turn = settings
      ? `${settings.turnMs} ms turns worth ${settings.gameMs.toFixed(1)} ms of game`
      : this.turnMs === null ? 'turn length not agreed yet' : `${this.turnMs} ms turns`;
    const head = `${side}, ${this.kind === 'rehost' ? 'resumed' : 'normal'} match, ${turn}`;
    if (side === 'viewer') return `${head}, ${this.phase}; ${this._pacer ? 'paced' : 'not paced'}, ${this.held} turns held`;
    const report = this.shadow && this._safely(() => this.shadow.describe(settings, this._now()));
    if (report) return `${head}, ${this.phase}; every turn passed on at once; report only: ${report}`;
    return `${head}; every turn passed on at once${this.shadowError ? `; report stopped: ${this.shadowError}` : ''}`;
  }
}

module.exports = { TimingController };
