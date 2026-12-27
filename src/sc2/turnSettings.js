'use strict';

/**
 * What a turn is, in every kind of match: how long, what it is worth, and which length a connection
 * gets. The only place in the app with these numbers. The memory helper has its own copy of what it
 * writes (`resume_match.py`, `turn_interval.py`); test/timingController.test.js compares the two.
 *
 * Kinds: 'normal' (a new 1v1) and 'rehost' (resumed from a replay). Spectators have no say in any of it.
 * Measurements: docs/LATENCY_OPTIMIZATION_NOTES.md.
 */
const LOOPS_PER_SECOND = 22.4;
const LOOP_UNITS = 182; // one game loop in SC2's budget of loops to run
const DEFAULT_TURN_MS = 62; // SC2's own LAN value; the helper never runs for it

/**
 * Normal: up to which round trip each turn length is used. `maxP90Ms`: the same for the p90, which
 * stands for an unsteady connection. The lobby host's policy only decides how long 62 ms turns are
 * kept. They ran at full speed at 50 ms RTT and at 98.8-99.5% at 80.
 */
const LONGER_TIERS = [
  { turnMs: 100, maxRttMs: 165, maxP90Ms: 200 },
  { turnMs: 150, maxRttMs: Infinity, maxP90Ms: Infinity },
];
const DEFAULT_TURN_POLICY = 'smooth';
const TURN_POLICIES = {
  smooth: { label: 'Smoother', tiers: [{ turnMs: DEFAULT_TURN_MS, maxRttMs: 70, maxP90Ms: 95 }, ...LONGER_TIERS] },
  responsive: { label: 'Lower input delay', tiers: [{ turnMs: DEFAULT_TURN_MS, maxRttMs: 100, maxP90Ms: 124 }, ...LONGER_TIERS] },
};

/**
 * Rehost: a turn has to be about 25 to 50 ms longer than the way to the other player. Each gives
 * whole loops over time, so exactly 100% speed.
 */
const REHOST_TIERS = [
  { turnMs: 65, maxRttMs: 35 },
  { turnMs: 78, maxRttMs: 60 },
  { turnMs: 91, maxRttMs: 115 },
  { turnMs: 143, maxRttMs: Infinity },
];

/** The players' ClientTurnBuffer. Lengths that are not here do not exist for that kind. */
const PLAYER_BUFFER = {
  normal: { 62: 0, 100: 0, 150: 1024 },
  rehost: { 65: 512, 78: 0, 91: 0, 143: 1024 },
};

/** What a turn adds to the budget. Normal: SC2 works it out itself. Rehost: the helper writes it. */
const UNITS = {
  normal: (turnMs) => Math.floor(((turnMs + 1) * 4096) / 1000),
  rehost: (turnMs) => Math.round((turnMs * LOOP_UNITS * LOOPS_PER_SECOND) / 1000),
};

/** How much game time `units` are, in ms. */
const gameMs = (units) => (units * 1000) / (LOOP_UNITS * LOOPS_PER_SECOND);

/** Everything about one turn length, or null if this kind of match does not have it. */
function turnSettings(kind, turnMs) {
  if (!Object.hasOwn(PLAYER_BUFFER, kind) || !Object.hasOwn(PLAYER_BUFFER[kind], turnMs)) return null;
  const units = UNITS[kind](turnMs);
  return { kind, turnMs, units, gameMs: gameMs(units), buffer: PLAYER_BUFFER[kind][turnMs] };
}

/** A saved setting may be missing or unknown. */
function turnPolicy(name) {
  return Object.hasOwn(TURN_POLICIES, name) ? TURN_POLICIES[name] : TURN_POLICIES[DEFAULT_TURN_POLICY];
}

/** The turn length of a normal match and, in words, what decided it. Jitter moves it up by one at most. */
function chooseTurn({ medianMs, p90Ms }, policy) {
  const { tiers } = turnPolicy(policy);
  const i = tiers.findIndex((t) => medianMs <= t.maxRttMs);
  const tier = tiers[i];
  if (p90Ms > tier.maxP90Ms) {
    return {
      turnMs: tiers[i + 1].turnMs,
      basis: `unsteady ping: at least 1 in 10 test pings took ${p90Ms} ms or longer, the limit for ${tier.turnMs} ms turns is ${tier.maxP90Ms} ms`,
    };
  }
  const below = tiers[i - 1];
  return {
    turnMs: tier.turnMs,
    basis: below
      ? `ping of ${medianMs} ms is above the ${below.maxRttMs} ms limit for ${below.turnMs} ms turns`
      : `ping of ${medianMs} ms is within the ${tier.maxRttMs} ms limit for ${tier.turnMs} ms turns`,
  };
}

/** The turn length of a resumed match. `rtt` as from summarizeRtt(), or null: then the longest. */
function selectResumeTurn(rtt) {
  if (!rtt) return REHOST_TIERS.at(-1).turnMs;
  const worst = Math.max(rtt.medianMs, rtt.p90Ms - 25); // jitter that one turn length absorbs
  return REHOST_TIERS.find((t) => worst <= t.maxRttMs).turnMs;
}

function isScaledTurn(turnMs) {
  return LONGER_TIERS.some((t) => t.turnMs === turnMs);
}

/** @returns {{medianMs:number,p90Ms:number,count:number}|null} */
function summarizeRtt(samples) {
  const s = samples.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { medianMs: Math.round(median), p90Ms: Math.round(s[Math.ceil(0.9 * s.length) - 1]), count: s.length };
}

module.exports = {
  LOOPS_PER_SECOND, LOOP_UNITS, DEFAULT_TURN_MS, DEFAULT_TURN_POLICY, TURN_POLICIES, REHOST_TIERS, UNITS,
  gameMs, turnSettings, turnPolicy, chooseTurn, selectResumeTurn, isScaledTurn, summarizeRtt,
};
