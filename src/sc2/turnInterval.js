'use strict';

const { ensurePythonRuntime } = require('./pythonRuntime');
const { runHelper: runPythonHelper } = require('./helperRunner');
const { getBuildProfile, verifySc2BinaryHash, appendUnlockLog, DEFAULT_UNLOCK_LOG_PATH } = require('./guestInputUnlock');

const DEFAULT_TURN_MS = 62; // SC2's own LAN value; the helper never runs for it
/**
 * A turn length keeps full game speed while 2 turns cover the RTT. The limits leave about
 * 20% margin for jitter. See docs/LATENCY_OPTIMIZATION_NOTES.md.
 */
const TURN_TIERS = [
  { turnMs: DEFAULT_TURN_MS, maxRttMs: 100 },
  { turnMs: 100, maxRttMs: 165 },
  { turnMs: 150, maxRttMs: Infinity },
];
const VERIFIED_RTT_LIMIT_MS = 275; // tested at 250 ms with +/-25 ms jitter
const TURN_PROTOCOL = 1;

const HELPER_TIMEOUT_MS = 190000; // backstop; the helper itself gives up after 180 s
const ARM_TIMEOUT_MS = 15000;
const RTT_WAIT_MS = 11000; // tunnel punch (6 s) + ping burst (4 s) + delivery
const ACCEPT_WAIT_MS = 5000;
const PEER_VERIFY_WAIT_MS = 15000;

function isScaledTurn(turnMs) {
  return TURN_TIERS.some((t) => t.turnMs === turnMs && t.turnMs !== DEFAULT_TURN_MS);
}

/** @returns {{medianMs:number,p90Ms:number,count:number}|null} */
function summarizeRtt(samples) {
  const s = samples.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { medianMs: Math.round(median), p90Ms: Math.round(s[Math.ceil(0.9 * s.length) - 1]), count: s.length };
}

/** The worse of both peers' measurements; one alone is enough because both time the same path. */
function combineRtt(...summaries) {
  const ok = summaries.filter((r) => [r?.medianMs, r?.p90Ms].every((v) => Number.isFinite(v) && v >= 0 && v < 60000));
  if (!ok.length) return null;
  return { medianMs: Math.max(...ok.map((r) => r.medianMs)), p90Ms: Math.max(...ok.map((r) => r.p90Ms)) };
}

function selectTurnInterval({ medianMs, p90Ms }) {
  let i = TURN_TIERS.findIndex((t) => medianMs <= t.maxRttMs);
  if (p90Ms > 2 * TURN_TIERS[i].turnMs && i < TURN_TIERS.length - 1) i++;
  return TURN_TIERS[i].turnMs;
}

/** Can this PC apply a scaled turn length right now? */
function checkTurnCapability({ helperStatus, baseBuild, sc2ExePath, computeHash }) {
  if (!helperStatus?.canRunHelper) return { ok: false, reason: 'the memory helper cannot run on this PC' };
  const profile = getBuildProfile(baseBuild);
  if (!profile?.offTurnMs) return { ok: false, reason: `SC2 build ${baseBuild || 'unknown'} is not supported` };
  const hash = verifySc2BinaryHash({ sc2ExePath, profile, ...(computeHash ? { computeHash } : {}) });
  return hash.ok ? { ok: true } : { ok: false, reason: 'SC2_x64.exe does not match the verified build' };
}

/**
 * Starts the helper for one SC2 process. Await `armed` before sending CreateGame/JoinGame;
 * `result` settles once the engine has adopted the value, or on any failure. Never rejects.
 */
function startTurnInterval({
  pid,
  baseBuild,
  turnMs,
  signal,
  armTimeoutMs = ARM_TIMEOUT_MS,
  logPath = DEFAULT_UNLOCK_LOG_PATH,
  ensureRuntime = () => ensurePythonRuntime({ allowDownload: false }),
  runHelper = runPythonHelper,
}) {
  const ts = new Date().toISOString();
  const args = ['--pid', String(pid), '--build', String(baseBuild), '--turn-ms', String(turnMs)];
  let armedResolve;
  const armedEvent = new Promise((resolve) => { armedResolve = resolve; });

  const result = (async () => {
    let res;
    try {
      const { pythonExe } = await ensureRuntime();
      res = await runHelper(pythonExe, 'turn-interval', args, {
        timeoutMs: HELPER_TIMEOUT_MS,
        signal,
        onEvent: (e) => { if (e.event === 'armed') armedResolve(true); },
      });
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    const ok = res.ok === true && res.status === 'verified' && res.turnMs === turnMs;
    const out = {
      ok,
      status: res.status || (ok ? 'verified' : 'failed'),
      turnMs: ok ? res.turnMs : null,
      turnFixed: res.turnFixed ?? null,
      error: ok ? null : (res.error || 'The turn length could not be confirmed'),
    };
    appendUnlockLog({
      ts, command: 'turn-interval', pid, baseBuild, args,
      exitCode: res.exitCode ?? (ok ? 0 : 1), parsedJson: out, stderr: res.stderr || '', elapsedMs: res.elapsedMs ?? null,
    }, logPath);
    return out;
  })();

  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), armTimeoutMs); });
  const armed = Promise.race([armedEvent, result.then(() => false), timeout]).finally(() => clearTimeout(timer));
  return { armed, result };
}

/**
 * Lobby-host side of one launch: agrees on a turn length, then makes sure both PCs really
 * use it. Any doubt before SC2 starts means the default on both; any doubt after it starts
 * stops the match on both.
 *
 * Peer messages: turn_rtt, turn_accept, turn_result. Sent: turn_propose, turn_commit, launch_abort.
 */
class TurnCoordinator {
  constructor({
    launchId,
    peerId = null,
    negotiable = false,
    reason = null,
    send = () => {},
    onChange = () => {},
    onAbort = () => {},
    rttWaitMs = RTT_WAIT_MS,
    acceptWaitMs = ACCEPT_WAIT_MS,
    peerVerifyWaitMs = PEER_VERIFY_WAIT_MS,
  }) {
    Object.assign(this, { launchId, peerId, negotiable, reason, onChange, onAbort, rttWaitMs, acceptWaitMs, peerVerifyWaitMs });
    this._send = send;
    this.phase = negotiable ? 'measuring' : 'default';
    this.turnMs = DEFAULT_TURN_MS;
    this.rttMs = null;
    this.warning = null;
    this.done = !negotiable;
    this._inbox = new Map();
    this._waiters = new Map();
    this._verified = new Set();
    this._timer = null;
  }

  view() {
    const { phase, turnMs, rttMs, reason, warning } = this;
    return { phase, turnMs, rttMs, reason, warning };
  }

  send(type, fields = {}) {
    try { this._send({ type, launchId: this.launchId, ...fields }); } catch { /* peer is gone */ }
  }

  /** Resolves with the turn length both SC2s must use. Rejects only if the launch was cancelled. */
  async negotiate({ measureLocal, localCheck }) {
    if (!this.negotiable) return DEFAULT_TURN_MS;
    const [local, remote] = await Promise.all([
      Promise.resolve().then(measureLocal).catch(() => null),
      this._wait('turn_rtt', this.rttWaitMs),
    ]);
    this._assertActive();
    const rtt = combineRtt(local, remote?.rtt);
    if (!rtt) return this._commit(DEFAULT_TURN_MS, 'RTT could not be measured');
    this.rttMs = rtt.medianMs;

    const turnMs = selectTurnInterval(rtt);
    if (turnMs === DEFAULT_TURN_MS) return this._commit(turnMs, null);
    const mine = await localCheck();
    this._assertActive();
    if (!mine.ok) return this._commit(DEFAULT_TURN_MS, `lobby host: ${mine.reason}`);

    this.send('turn_propose', { turnMs });
    const reply = await this._wait('turn_accept', this.acceptWaitMs);
    this._assertActive();
    if (!reply) return this._commit(DEFAULT_TURN_MS, 'the other player did not answer');
    if (reply.ok !== true || reply.turnMs !== turnMs) {
      return this._commit(DEFAULT_TURN_MS, `other player: ${String(reply.reason || 'refused').slice(0, 120)}`);
    }
    if (rtt.medianMs > VERIFIED_RTT_LIMIT_MS) {
      this.warning = `RTT is above ${VERIFIED_RTT_LIMIT_MS} ms, so the game may still run slowly`;
    }
    return this._commit(turnMs, null);
  }

  _commit(turnMs, reason) {
    this.turnMs = turnMs;
    this.reason = reason;
    this.phase = turnMs === DEFAULT_TURN_MS ? 'default' : 'agreed';
    this.done = turnMs === DEFAULT_TURN_MS;
    this.send('turn_commit', { turnMs });
    this.onChange();
    return turnMs;
  }

  _assertActive() {
    if (this.done) throw new Error('Launch was cancelled');
  }

  _wait(type, ms) {
    if (this.done) return Promise.resolve(null);
    if (this._inbox.has(type)) return Promise.resolve(this._inbox.get(type));
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null), ms);
      const finish = (msg) => {
        clearTimeout(timer);
        this._waiters.delete(type);
        resolve(msg);
      };
      this._waiters.set(type, finish);
    });
  }

  handlePeer(msg) {
    if (this.done || msg.launchId !== this.launchId) return;
    if (msg.type === 'turn_result') {
      this.report('peer', msg);
    } else if (!this._inbox.has(msg.type)) {
      this._inbox.set(msg.type, msg);
      this._waiters.get(msg.type)?.(msg);
    }
  }

  /** @param {'host'|'peer'} side */
  report(side, { ok, turnMs, error, cancelled }) {
    if (this.done || this.phase !== 'agreed') return;
    if (ok !== true || turnMs !== this.turnMs) {
      const who = side === 'host' ? 'the lobby host' : 'the other player';
      this.abort(`Turn length ${this.turnMs} ms was not applied on ${who}'s PC: ${String(error || 'value mismatch').slice(0, 200)}`,
        { fallback: cancelled !== true });
      return;
    }
    this._verified.add(side);
    if (this._verified.size === 2) {
      this._finish('verified');
      this.onChange();
    } else if (!this._timer) {
      this._timer = setTimeout(() => {
        this.abort('The other PC did not confirm the turn length in time', { fallback: true });
      }, this.peerVerifyWaitMs);
    }
  }

  /** Stops the match on both PCs. `fallback`: use the default for the next launches in this lobby. */
  abort(reason, { fallback = false } = {}) {
    if (this.done) return;
    this._finish('aborted');
    this.reason = reason;
    this.send('launch_abort', { reason });
    this.onAbort({ reason, fallback });
  }

  /** The host side is already stopping; just tell the peer. */
  cancel(reason) {
    if (this.done) return;
    this._finish('cancelled');
    this.send('launch_abort', { reason });
  }

  _finish(phase) {
    this.phase = phase;
    this.done = true;
    clearTimeout(this._timer);
    for (const finish of [...this._waiters.values()]) finish(null);
  }
}

module.exports = {
  DEFAULT_TURN_MS,
  TURN_TIERS,
  TURN_PROTOCOL,
  isScaledTurn,
  summarizeRtt,
  combineRtt,
  selectTurnInterval,
  checkTurnCapability,
  startTurnInterval,
  TurnCoordinator,
};
