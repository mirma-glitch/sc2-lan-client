'use strict';

const { clock } = require('./resumePlayer');

const RESUME_PROTOCOL = 1;
const MAX_TRIES = 3;
const BULK_LOOPS = 128; // more is no faster: from here on the PC is the limit, not the network
const LEAD_LOOPS = 8; // played one by one before and after the bulk
const MIN_LOOP = 448; // 20 s
const END_MARGIN_LOOPS = 112; // 5 s: SC2 ends a match that reaches the end of its recording
const QUIET_MARGIN_MS = 60;
const UNKNOWN_RTT_MS = 200;
const SETTLE_TRIES = 5;
const ALIGN_TRIES = 10;
const GATE_TURNS = 4; // compared at least
const MAX_COUNTDOWN_S = 10;

/**
 * Turn lengths for live play and up to which round trip each is used: a turn has to be about 25 to
 * 50 ms longer than the way to the other player. Each gives whole loops, so exactly 100% speed.
 */
const TURN_TIERS = [
  { turnMs: 65, maxRttMs: 35 },
  { turnMs: 78, maxRttMs: 60 },
  { turnMs: 91, maxRttMs: 115 },
  { turnMs: 143, maxRttMs: Infinity },
];

/** `rtt` as from summarizeRtt(), or null. */
function selectResumeTurn(rtt) {
  if (!rtt) return TURN_TIERS.at(-1).turnMs;
  const worst = Math.max(rtt.medianMs, rtt.p90Ms - 25); // jitter that one turn length absorbs
  return TURN_TIERS.find((t) => worst <= t.maxRttMs).turnMs;
}

/** Null, or why the match cannot be resumed at this loop. */
function loopBlocker(loop, replayLoops) {
  if (!Number.isInteger(loop) || loop < MIN_LOOP) return `the earliest moment is ${clock(MIN_LOOP)}`;
  if (loop > replayLoops - END_MARGIN_LOOPS) return 'that is too close to the end of the replay';
  return null;
}

/** Two PCs did not agree, or a step failed: worth a new try with new SC2 processes. */
class RetryError extends Error {}

/**
 * Brings two SC2s from a replay into a live match, from the lobby host's PC. Each PC runs the steps
 * in a ResumePlayer; `call(name, args)` of a player runs one step there and resolves with its result.
 *
 *   start, load, join -> Step -> bulk playback -> Step -> gate 1 -> same number of turns -> TakeOver
 *   -> gate 2 -> unlock input -> live turn length -> countdown -> go
 *
 * Until `go`, SC2 only moves when told to, so both PCs can always be compared at a standstill. If
 * anything is not as expected, both SC2s are closed and a new try starts; nothing is patched up.
 *
 * `onMark` gets each point at which a turn starts to be worth something else, for the viewers:
 * { kind: 'bulk'|'bulkEnd'|'takeover'|'live', turn, loop }, where `turn` is the first one after it and
 * `loop` where both SC2s stand. `onRetry` says that all of that is void. Neither is waited for.
 */
class ResumeCoordinator {
  /**
   * @param {{ call: Function }[]} opts.players  this PC's first, then the other player's
   * @param {{ call: Function }[]} opts.loadOrder  the same two, the SC2 Match Host first
   * @param {() => Promise<object|null>} opts.measureRtt  see summarizeRtt()
   */
  constructor({ players, loadOrder = players, targetLoop, countdownSeconds = 3, measureRtt = async () => null, onMark = () => {}, onRetry = () => {}, log = () => {}, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) }) {
    Object.assign(this, { players, loadOrder, targetLoop, countdownSeconds, measureRtt, onMark, onRetry, log, _wait: wait });
    this.turnMs = null;
    this._cancelled = null;
    this._cancel = null;
    this._cancelling = new Promise((_, reject) => { this._cancel = reject; });
    this._cancelling.catch(() => {});
  }

  /** Resolves once the match is live on both PCs. The caller ends both players if it rejects. */
  async run() {
    for (let tryNo = 1; ; tryNo++) {
      try {
        await this._try();
        return;
      } catch (err) {
        this.log(`Resume, try ${tryNo}: ${err.message}`);
        if (this._cancelled || err.fatal || this._live) throw err;
        if (tryNo >= MAX_TRIES) throw new Error(`The two PCs did not get in sync in ${MAX_TRIES} tries. Last reason: ${err.message}`);
        await this._both('reset');
        this._tell(this.onRetry);
      }
    }
  }

  cancel(error) {
    if (this._cancelled) return;
    this._cancelled = error;
    this._cancel(error);
  }

  /** Viewers must never be able to stop the players. */
  _tell(listener, ...args) {
    try {
      listener(...args);
    } catch (err) {
      this.log(`Resume, viewers: ${err.message}`);
    }
  }

  _race(promise) {
    return Promise.race([promise, this._cancelling]);
  }

  /** The same step on both PCs. Waits for both, so that nothing is still running when it rejects. */
  async _both(name, args) {
    const results = await this._race(Promise.allSettled(this.players.map((p) => p.call(name, args))));
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (failed.length) throw failed.find((e) => e.fatal) || failed[0];
    return results.map((r) => r.value);
  }

  _one(player, name, args) {
    return this._race(player.call(name, args));
  }

  async _try() {
    await this._both('start');
    await this._measure();
    // Player 1 (the SC2 Match Host) first. At once, two SC2s on one PC get in each other's way.
    for (const player of this.loadOrder) await this._one(player, 'load');
    await this._both('join');
    await this._gate('after the playback', await this._playback());
    const { loop, sent: turn } = await this._takeOver();
    this._tell(this.onMark, { kind: 'live', turn, loop, turnMs: this.turnMs });
    await this._both('unlock');
    await this._both('setLive', { turnMs: this.turnMs });
    await this._countdown();
    this._live = true; // one SC2 may be running from here on, so there is no way back
    await this._goTogether();
  }

  async _measure() {
    const rtt = await this._race(this.measureRtt());
    this.turnMs = selectResumeTurn(rtt);
    this._oneWayMs = rtt ? rtt.medianMs / 2 : 0;
    this._quietMs = Math.min(1500, Math.round((rtt ? Math.max(rtt.medianMs, rtt.p90Ms) : UNKNOWN_RTT_MS) + QUIET_MARGIN_MS));
    this.log(`Resume: ${rtt ? `RTT ${rtt.medianMs} ms` : 'RTT unknown'}, ${this.turnMs} ms turns`);
  }

  // --- Standing still ---

  /** Both PCs' reports, once nothing is on its way between them any more. */
  async _reports() {
    for (let i = 0; i < SETTLE_TRIES; i++) {
      const [a, b] = await this._both('report', { quietMs: this._quietMs });
      if (a.sent === b.received && b.sent === a.received) return [a, b];
    }
    throw new RetryError('turns are missing between the two PCs');
  }

  /** Both SC2s stand on the same loop with no playback left over. */
  async _settle() {
    for (let i = 0; i < SETTLE_TRIES; i++) {
      const [a, b] = await this._reports();
      if (a.left !== b.left) throw new RetryError('the two games are not at the same point');
      if (a.loop === b.loop) return [a, b];
      await this._one(this.players[a.loop < b.loop ? 0 : 1], 'step', { count: Math.min(200, Math.abs(a.loop - b.loop)) });
    }
    throw new RetryError('the two games do not stop at the same loop');
  }

  /** SC2 puts a hash of the game into every turn; if two of them differ, the games have split. */
  async _gate(when, afterTurn) {
    const reports = await this._settle();
    for (const { recent } of reports) {
      const turns = recent.filter(([turn]) => turn > afterTurn);
      if (turns.length < GATE_TURNS) throw new RetryError(`too few turns to compare ${when}`);
      const odd = turns.filter(([, ours, theirs]) => ours !== theirs).length;
      if (odd) throw new RetryError(`the two games differ ${when} (${odd} of ${turns.length} turns)`);
    }
    this.log(`Resume: in sync ${when}, loop ${reports[0].loop}`);
    return reports[0];
  }

  // --- Playback ---

  /** Returns the newest turn of the first loops. SC2's turn before loop 0 differs in every match, so none up to here is compared. */
  async _playback() {
    await this._both('step', { count: LEAD_LOOPS });
    const [{ loop: start, sent: firstTurns }] = await this._settle();
    const loops = this.targetLoop - LEAD_LOOPS - start;
    if (loops < 0) throw new RetryError('the playback has gone too far');
    const turns = Math.floor(loops / BULK_LOOPS);
    if (turns) await this._bulk(BULK_LOOPS, turns);
    if (loops % BULK_LOOPS > 1) await this._bulk(loops % BULK_LOOPS, 1);
    const [{ loop }] = await this._settle();
    await this._both('step', { count: this.targetLoop - loop });
    const [end] = await this._settle();
    if (end.loop !== this.targetLoop) throw new RetryError(`the playback stands at loop ${end.loop}, not at ${this.targetLoop}`);
    return firstTurns;
  }

  /**
   * `turns` turns worth `loops` loops each. Both PCs hold back all later turns before either SC2 is
   * changed, and let them go only after both are back to normal: no turn may count differently on
   * the two PCs.
   */
  async _bulk(loops, turns) {
    const [a, b] = await this._settle();
    if (a.left) throw new RetryError('the playback did not stop cleanly');
    const loop = a.loop + loops * turns;
    // The newest turn both have sent is not played yet, so it is the first of them.
    const turn = Math.min(a.sent, b.sent);
    await this._both('hold', { stopTurn: turn + turns - 1 });
    this._tell(this.onMark, { kind: 'bulk', turn, loop: a.loop, loops });
    this._tell(this.onMark, { kind: 'bulkEnd', turn: turn + turns, loop });
    await this._both('bulkOn', { loops });
    await this._both('waitStop', { loop });
    await this._both('bulkOff');
    await this._both('release');
  }

  // --- Takeover ---

  async _takeOver() {
    await this._align();
    const [a] = await this._settle();
    this._tell(this.onMark, { kind: 'takeover', turn: a.sent, loop: a.loop });
    await this._both('takeOver');
    // It counts from the next loop on. Steps of 1, then the rest, give gate 2 enough turns.
    for (const count of [1, 1, 6]) await this._both('step', { count });
    return this._gate('after the takeover', a.sent + 1);
  }

  /** The games would split if one SC2 had already sent a turn more than the other. */
  async _align() {
    for (let i = 0; i < ALIGN_TRIES; i++) {
      const [a, b] = await this._reports();
      if (a.sent === b.sent) return;
      this.log(`Resume: aligning turns (${a.sent} / ${b.sent})`);
      await this._one(this.players[a.sent < b.sent ? 0 : 1], 'step', { count: Math.min(200, Math.abs(a.sent - b.sent)) });
    }
    throw new RetryError('the two PCs do not send the same number of turns');
  }

  // --- Going live ---

  async _countdown() {
    for (let seconds = Math.min(MAX_COUNTDOWN_S, this.countdownSeconds); seconds > 0; seconds--) {
      const told = this._both('countdown', { seconds });
      told.catch(() => {});
      await this._race(this._wait(1000));
      await told;
    }
  }

  /** The other PC gets the message one way later, so this one waits that long. */
  async _goTogether() {
    const [here, there] = this.players;
    await this._race(Promise.all([there.call('go'), this._wait(this._oneWayMs).then(() => here.call('go'))]));
  }
}

module.exports = {
  ResumeCoordinator, selectResumeTurn, loopBlocker, RESUME_PROTOCOL, MAX_COUNTDOWN_S, MAX_TRIES,
};
