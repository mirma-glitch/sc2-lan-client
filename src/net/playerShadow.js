'use strict';

const { FrameSplitter, parseTurn, unwrap } = require('./sc2Wire');
const { chooseTurn, selectResumeTurn, summarizeRtt } = require('../sc2/turnSettings');

/**
 * Works out, for one player's PC, what adaptive timing would do, and does none of it. It only sees
 * copies of turns that have already been passed on, so it cannot hold, change or lose one.
 *
 * Why shadow only: the rule below ran live only with turns of 22 ms / 182 units / buffer -4341,
 * which the app does not use, and still had one stop nobody could explain. With today's turn lengths
 * it has never run at all. More: docs/LATENCY_OPTIMIZATION_NOTES.md.
 *
 * The rule: SC2 runs a little fast. Once it is EARLY_MS ahead of an even grid of turns, the next one
 * would be handed over one frame time before its place on the grid, so that the frame that needs it
 * finds it. Else at once. Whatever is unknown means at once.
 */
const FRAME_TAU_MS = 1000; // weights of the frame-time mean
const FRAME_KEEP_MS = 6000;
const FRAME_STALE_MS = 3000;
const FRAME_MIN = 3;
const FRAME_MAX_MS = 500;
const EARLY_MS = 2.5;
const MAX_SLOWER = 1 / 8; // of a turn: how much later than by itself SC2 would take one turn at most
const AFTER_STALL_MS = 1000; // times measured around a stall of this PC prove nothing
const LATE_MS = 5; // later than this counts as late
const SETTLE_TURNS = 8; // of live play, before anything is counted
const ALIGN_TURNS = 15;
const ALIGN_MIN_MS = 2;
const RTT_KEEP = 12;
const RTT_MIN = 6;
const KEEP_TURNS = 256;
const KEEP_STALLS = 32;

/** SC2's frame time, from the gaps between its answers to API pings: it answers once per frame. No FPS steps or limits. */
class FrameTime {
  constructor() { this._gaps = []; } // [at, ms]

  add(at, ms) {
    if (!(ms > 0 && ms <= FRAME_MAX_MS)) return;
    this._gaps.push([at, ms]);
    while (at - this._gaps[0][0] > FRAME_KEEP_MS) this._gaps.shift();
  }

  /** In ms, or null if too little or nothing recent is known. */
  value(now) {
    const gaps = this._gaps.filter(([at]) => now - at <= FRAME_KEEP_MS);
    if (gaps.length < FRAME_MIN || now - gaps.at(-1)[0] > FRAME_STALE_MS) return null;
    let sum = 0;
    let weights = 0;
    for (const [at, ms] of gaps) {
      const w = Math.exp((at - now) / FRAME_TAU_MS);
      sum += w * ms;
      weights += w;
    }
    return sum / weights;
  }
}

class PlayerShadow {
  /** @param {string} [o.policy]  the lobby host's choice for normal matches */
  constructor({ policy } = {}) {
    this.policy = policy;
    this.frames = new FrameTime();
    this._rtts = []; // { at, ms }
    this._stalls = []; // [from, to]: this process did nothing
    this._over = new Set();
    this.reset();
  }

  /** For a new pair of SC2s. Bytes that still arrive on the old links are not counted. */
  reset() {
    for (const link of this._links?.keys() || []) this._over.add(link);
    this._links = new Map(); // connId -> { sent, received: FrameSplitter }
    this._turns = { sent: new Map(), received: new Map() }; // turn -> { at, payload }
    this._newest = { sent: null, received: null };
    this._next = null; // the first turn not yet seen from both
    this._waits = []; // in the 3-2-1
    this._liveTurns = 0;
    this._grid = null; // when turn 0 would have been
    this._removed = 0; // ms that the rule would have slowed SC2 down by so far
    this.last = null; // the newest decision: { turn, action, ms, why, release }
    this.align = null; // { aheadMs, shiftMs }
    this.count = {
      turns: 0, held: 0, heldMs: 0, fallback: {}, late: { link: 0, cpu: 0, sc2: 0 }, longestLateMs: 0, missing: 0, unreadable: 0, regrid: 0,
    };
    this._pace = null; // { turn, at }: where counting began
  }

  // --- What it is told ---

  /** This process did nothing from `from` to `to`. */
  stall(from, to) {
    this._stalls.push([from, to]);
    if (this._stalls.length > KEEP_STALLS) this._stalls.shift();
  }

  _stalled(from, to) { return this._stalls.some(([a, b]) => a < to && b > from); }

  rtt(at, ms) {
    this._rtts.push({ at, ms });
    if (this._rtts.length > RTT_KEEP) this._rtts.shift();
  }

  /** Without samples that a stall of this PC made longer. */
  _goodRtts() { return this._rtts.filter(({ at, ms }) => !this._stalled(at - ms, at)).map(({ ms }) => ms); }

  frame(at, ms) {
    if (!this._stalled(at - ms, at)) this.frames.add(at, ms);
  }

  /**
   * @param {'sent'|'received'} way  by this PC's SC2, or for it
   * @param {object} match  { settings, live, turn(n, players) }: `turn` returns the phase from turn n on
   */
  bytes(way, connId, chunk, at, match) {
    if (this._over.has(connId)) return;
    if (!this._links.has(connId)) this._links.set(connId, { sent: new FrameSplitter(), received: new FrameSplitter() });
    const link = this._links.get(connId);
    let frames;
    try {
      frames = link[way].push(chunk);
    } catch (err) {
      link[way] = new FrameSplitter(); // SC2 sends whole frames, so the next chunk starts with one
      this.count.unreadable += 1;
      frames = err.frames || [];
    }
    for (const frame of frames) {
      const turn = parseTurn(frame);
      if (turn) this._turn(way, turn, at, match);
    }
  }

  _turn(way, { seq, payload }, at, match) {
    const turns = this._turns[way];
    const n = unwrap(seq, this._newest[way] ?? 0);
    if (turns.has(n) || (this._next !== null && n < this._next)) return;
    turns.set(n, { at, payload });
    this._newest[way] = Math.max(n, this._newest[way] ?? n);
    if (turns.size > KEEP_TURNS) turns.delete(turns.keys().next().value);
    if (way === 'sent') this._taken(n - 1, at, match.settings);
    this._pair(at, match);
  }

  /** Every turn that both players have sent, in order. */
  _pair(at, match) {
    const { sent, received } = this._turns;
    if (this._next === null) this._next = [...sent.keys()].find((n) => received.has(n)) ?? null;
    while (this._next !== null) {
      const n = this._next;
      const own = sent.get(n);
      const other = received.get(n);
      if (!own || !other) {
        const lost = (!own && this._newest.sent > n) || (!other && this._newest.received > n);
        if (!lost) return;
        this.count.missing += 1;
        this._restart();
      } else {
        const phase = match.turn(n, [{ name: 'own', payload: own.payload }, { name: 'other', payload: other.payload }]);
        if (phase === 'countdown') {
          this._restart();
          this._wait(other.at - own.at);
        }
        if (phase === 'live') this._live(n, own.at, other.at, at, match.settings);
      }
      this._next = n + 1;
      for (const turns of [sent, received]) turns.delete(n - 2);
    }
  }

  /** What was going on is not known any more, so nothing is concluded from before. */
  _restart() {
    this._grid = null;
    this._liveTurns = 0;
    this.last = null;
  }

  // --- The 3-2-1: how far ahead of the other player this SC2 is ---

  /**
   * The other player's turn takes half a round trip. If it comes later than that after our own, we
   * are ahead, and would move back during the 3-2-1, when nobody can give orders. The other PC finds
   * the same with the opposite sign, so nothing has to be agreed.
   */
  _wait(ms) {
    if (this.align) return;
    this._waits.push(ms);
    if (this._waits.length > ALIGN_TURNS) this._waits.shift();
    const rtt = summarizeRtt(this._goodRtts());
    if (this._waits.length < ALIGN_TURNS || !rtt) return;
    const aheadMs = this._waits.reduce((a, b) => a + b, 0) / ALIGN_TURNS - rtt.medianMs / 2;
    this.align = { aheadMs, shiftMs: aheadMs > ALIGN_MIN_MS ? aheadMs : 0 };
  }

  // --- Live play ---

  _live(n, own, other, now, settings) {
    this._liveTurns += 1;
    if (this._liveTurns <= SETTLE_TURNS) return;
    this._pace ??= { turn: n, at: own };
    this.count.turns += 1;
    this.last = { turn: n, own, other, ...this._decide(n, own, now, settings) };
    if (this.last.action === 'hold') this.count.held += 1;
    else if (this.last.fallback) this.count.fallback[this.last.why] = (this.count.fallback[this.last.why] || 0) + 1;
  }

  _decide(n, own, now, settings) {
    const pass = (why, fallback = false) => ({ action: 'now', ms: 0, why, fallback, release: now });
    const place = settings && own + this._removed - (n - 1) * settings.gameMs;
    const fallBack = (why) => {
      this._grid = place; // what SC2 gains meanwhile is not taken back later
      return pass(why, true);
    };
    if (!settings) return pass('unknown turn length', true);
    if (this._stalls.some(([, to]) => now - to < AFTER_STALL_MS)) return fallBack('this PC stalled');
    const frame = this.frames.value(now);
    if (frame === null) return fallBack('frame time unknown');
    this._grid ??= place;
    if (place - this._grid > 1.5 * settings.gameMs) {
      this.count.regrid += 1;
      return fallBack('far behind');
    }
    if (place - this._grid >= -EARLY_MS) return pass('on time');
    const release = Math.min(
      this._grid + n * settings.gameMs - frame - this._removed,
      own + settings.turnMs * (1 + MAX_SLOWER),
    );
    if (release <= now) return pass('due');
    return { action: 'hold', ms: release - now, why: 'ahead', fallback: false, release };
  }

  /** Our SC2 took turn `n` at `at`: it sent the turn after it. */
  _taken(n, at, settings) {
    const d = this.last;
    if (!settings || d?.turn !== n) return;
    this.last = null;
    const delay = d.release - at; // only then would holding it have changed anything
    if (d.action === 'hold' && delay > 0) {
      this._removed += delay;
      this.count.heldMs += delay;
    }
    const due = d.own + settings.turnMs; // SC2's own turn timer lets it take the turn from here on
    const late = d.other - due;
    let cause = null;
    if (late > LATE_MS) cause = this._stalled(due, d.other) ? 'cpu' : 'link';
    else if (at - Math.max(due, d.other) > settings.turnMs / 2) cause = this._stalled(due, at) ? 'cpu' : 'sc2';
    if (!cause) return;
    this.count.late[cause] += 1;
    this.count.longestLateMs = Math.max(this.count.longestLateMs, cause === 'link' ? late : at - due);
  }

  // --- The report ---

  /** The turn length that the connection asks for by now, as this PC alone measures it, or null. */
  _wantedTurn(kind) {
    const rtts = this._goodRtts();
    if (rtts.length < RTT_MIN) return null;
    const rtt = summarizeRtt(rtts);
    return kind === 'rehost' ? selectResumeTurn(rtt) : chooseTurn(rtt, this.policy).turnMs;
  }

  report(settings, now) {
    const { count, align, _pace: from } = this;
    const newest = this._newest.sent;
    const taken = this._turns.sent.get(newest)?.at;
    const paced = settings && from && newest > from.turn && taken > from.at;
    return {
      ...count,
      align,
      frameMs: this.frames.value(now),
      rtt: summarizeRtt(this._goodRtts()),
      pacePercent: paced ? (100 * (newest - from.turn) * settings.gameMs) / (taken - from.at) : null,
      wantedTurnMs: settings && this._wantedTurn(settings.kind),
    };
  }

  describe(settings, now) {
    const r = this.report(settings, now);
    const n = (v, digits = 0) => (Number.isFinite(v) ? v.toFixed(digits) : 'unknown');
    const fallback = Object.entries(r.fallback).map(([why, turns]) => `${why} ${turns}`).join(', ');
    return [
      `${r.turns} turns, pace ${n(r.pacePercent, 1)}%`,
      `frame time ${n(r.frameMs, 1)} ms, RTT ${n(r.rtt?.medianMs)} ms`,
      `would hold ${r.held} turns and slow SC2 by ${n(r.heldMs)} ms`,
      fallback && `would do nothing in: ${fallback}`,
      `late turns: ${r.late.link} by connection or other PC, ${r.late.cpu} by a stall of this PC, ${r.late.sc2} by this SC2, longest ${n(r.longestLateMs)} ms`,
      r.align && (r.align.shiftMs ? `would move back ${n(r.align.shiftMs)} ms in the 3-2-1` : 'no move needed in the 3-2-1'),
      r.wantedTurnMs && r.wantedTurnMs !== settings.turnMs && `the connection now fits ${r.wantedTurnMs} ms turns`,
      (r.missing || r.unreadable) && `not seen: ${r.missing} turns, ${r.unreadable} unreadable pieces`,
    ].filter(Boolean).join('; ');
  }
}

module.exports = { PlayerShadow, FrameTime };
