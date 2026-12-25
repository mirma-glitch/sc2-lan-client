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
const NATIVE_OBSERVER_PROTOCOL = 2; // 2: the lobby host's Virtual Observer; 1 was a third SC2 in the match

const HELPER_TIMEOUT_MS = 200000; // backstop; the helpers give up by themselves after 190 s at most
const ARM_TIMEOUT_MS = 15000;
const RTT_WAIT_MS = 11000; // tunnel punch (6 s) + ping burst (4 s) + delivery
const ACCEPT_WAIT_MS = 5000;
const PEER_VERIFY_WAIT_MS = 15000;
const OBSERVER_VERIFY_WAIT_MS = 60000; // the start gate and the Observer report at different times
const VIRTUAL_OBSERVER_VERIFY_WAIT_MS = 75000; // it reports once the map has loaded, and gives up by itself after 60 s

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

function turnLimitMs(turnMs) {
  const tier = TURN_TIERS.find((t) => t.turnMs === turnMs);
  return Math.min(tier.maxRttMs, VERIFIED_RTT_LIMIT_MS);
}

/** Can a connection this slow join a match that already has its turn length? */
function fitsTurn({ medianMs, p90Ms }, turnMs) {
  return medianMs <= turnLimitMs(turnMs) && p90Ms <= 2 * turnMs;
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
 * Starts a helper subcommand that watches one SC2 process. Await `armed` before sending
 * CreateGame/JoinGame; `result` settles when the helper ends. Neither ever rejects.
 */
function startWatchingHelper({
  command,
  pid,
  baseBuild,
  turnMs,
  okStatus,
  timeoutMs = HELPER_TIMEOUT_MS,
  signal,
  onEvent = () => {},
  armTimeoutMs = ARM_TIMEOUT_MS,
  logPath = DEFAULT_UNLOCK_LOG_PATH,
  ensureRuntime = () => ensurePythonRuntime({ allowDownload: false }),
  runHelper = runPythonHelper,
}) {
  const ts = new Date().toISOString();
  const args = ['--pid', String(pid), '--build', String(baseBuild), '--turn-ms', String(turnMs)];
  const events = [];
  let armedResolve;
  const armedEvent = new Promise((resolve) => { armedResolve = resolve; });

  const result = (async () => {
    let res;
    try {
      const { pythonExe } = await ensureRuntime();
      res = await runHelper(pythonExe, command, args, {
        timeoutMs,
        signal,
        onEvent: (e) => {
          events.push(e.event);
          if (e.event === 'armed') armedResolve(true);
          onEvent(e);
        },
      });
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    const ok = res.ok === true && res.status === okStatus && (res.turnMs === undefined || res.turnMs === turnMs);
    const out = {
      ok,
      status: res.status || (ok ? okStatus : 'failed'),
      turnMs: ok ? turnMs : null,
      turnFixed: res.turnFixed ?? null,
      error: ok ? null : (res.error || 'The helper did not confirm what it did'),
      ...(res.smoothing ? { smoothing: res.smoothing } : {}), // 150 ms turns only; optional
    };
    if (ok && res.smoothing && !res.smoothing.ok) {
      console.warn(`[SC2 LAN Client] Motion smoothing for ${turnMs} ms turns was not applied; the match continues: ${res.smoothing.error}`);
    }
    appendUnlockLog({
      ts, command, pid, baseBuild, args, events,
      exitCode: res.exitCode ?? (ok ? 0 : 1), parsedJson: out, stderr: res.stderr || '', elapsedMs: res.elapsedMs ?? null,
    }, logPath);
    return out;
  })();

  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), armTimeoutMs); });
  const armed = Promise.race([armedEvent, result.then(() => false), timeout]).finally(() => clearTimeout(timer));
  return { armed, result };
}

/** Player's PC: sets and verifies a scaled turn length. */
function startTurnInterval(opts) {
  return startWatchingHelper({ ...opts, command: 'turn-interval', okStatus: 'verified' });
}

/** SC2 Match Host's PC: holds the match start for the Observer. Events: held, released. */
function startObserverGate(opts) {
  return startWatchingHelper({ ...opts, command: 'observer-gate', okStatus: 'started' });
}

/** Observer's PC: runs until that SC2 exits. Events: role, turn, attached, unlock, rewritten. */
function startObserverAttach(opts) {
  return startWatchingHelper({ ...opts, command: 'observer-attach', okStatus: 'exited', timeoutMs: 0 });
}

/**
 * Lobby-host side of one launch: agrees on a turn length, then makes sure every PC really uses
 * it. Any doubt before SC2 starts means the default turn length and no native Observer; any
 * doubt after it starts stops the match on every PC.
 *
 * The players' connection alone picks the turn length. An Observer is admitted only if both of
 * their connections fit it. A Virtual Observer has no connection of its own to check: it only
 * needs the start gate, and reports as side 'observer' from the lobby host's own process.
 *
 * Peer messages: turn_rtt, turn_accept, turn_result. Sent: turn_propose, turn_commit, launch_abort.
 */
class TurnCoordinator {
  constructor({
    launchId,
    peerId = null,
    negotiable = false,
    reason = null,
    observerId = null, // candidate for native observing
    virtualObserver = false, // the lobby host runs a Virtual Observer; excludes observerId
    gateSide = 'host', // who runs the SC2 Match Host: 'host' or 'peer'
    send = () => {},
    sendObserver = () => {},
    onChange = () => {},
    onAbort = () => {},
    rttWaitMs = RTT_WAIT_MS,
    acceptWaitMs = ACCEPT_WAIT_MS,
    peerVerifyWaitMs = (virtualObserver && VIRTUAL_OBSERVER_VERIFY_WAIT_MS) || (observerId ? OBSERVER_VERIFY_WAIT_MS : PEER_VERIFY_WAIT_MS),
  }) {
    Object.assign(this, {
      launchId, peerId, negotiable, reason, observerId, virtualObserver, gateSide, onChange, onAbort, rttWaitMs, acceptWaitMs, peerVerifyWaitMs,
    });
    this._sendTo = { peer: send, observer: sendObserver };
    this._sides = observerId ? ['peer', 'observer'] : ['peer'];
    this.active = Boolean(negotiable || observerId || virtualObserver); // peers must wait for turn_commit
    this.observer = false; // admitted
    this.observerReason = null; // why not
    this.phase = this.active ? 'measuring' : 'default';
    this.turnMs = DEFAULT_TURN_MS;
    this.rttMs = null;
    this.warning = null;
    this.done = !this.active;
    this._inbox = new Map();
    this._waiters = new Map();
    this._verified = new Set();
    this._timer = null;
  }

  view() {
    const { phase, turnMs, rttMs, reason, warning } = this;
    return { phase, turnMs, rttMs, reason, warning };
  }

  send(type, fields = {}, sides = this._sides) {
    for (const side of sides) {
      try { this._sendTo[side]({ type, launchId: this.launchId, ...fields }); } catch { /* peer is gone */ }
    }
  }

  /** Resolves with the turn length every SC2 must use. Rejects only if the launch was cancelled. */
  async negotiate({ measureLocal, localCheck, measureObserver = async () => null, prepareObserver = async () => {} }) {
    if (!this.active) return DEFAULT_TURN_MS;
    const quiet = (fn) => Promise.resolve().then(fn).catch(() => null);
    const [local, peer, localObserver, observer, observerError] = await Promise.all([
      quiet(measureLocal),
      this._wait('peer', 'turn_rtt', this.rttWaitMs),
      this.observerId ? quiet(measureObserver) : null,
      this.observerId ? this._wait('observer', 'turn_rtt', this.rttWaitMs) : null,
      this.virtualObserver ? Promise.resolve().then(prepareObserver).then(() => null, (err) => err) : null,
    ]);
    this._assertActive();
    this.observer = Boolean(this.observerId || this.virtualObserver);
    if (observerError) this._refuseObserver(observerError.message);

    const rtt = combineRtt(local, peer?.rtt);
    this.rttMs = rtt ? rtt.medianMs : null;
    let { reason } = this;
    let turnMs = DEFAULT_TURN_MS;
    if (this.negotiable && rtt) turnMs = selectTurnInterval(rtt);
    else if (this.negotiable) reason = 'RTT could not be measured';

    const checkObserver = () => {
      if (!this.observer || !this.observerId) return;
      const edges = [combineRtt(localObserver, observer?.rtt), combineRtt(peer?.meshRtt, observer?.meshRtt)];
      if (!rtt) this._refuseObserver('the connection between the players could not be measured');
      else if (edges.includes(null)) this._refuseObserver('no direct connection to both players');
      else {
        const worst = combineRtt(...edges);
        if (!fitsTurn(worst, turnMs)) {
          this._refuseObserver(`their connection is too slow for this match (${worst.medianMs} ms, limit ${turnLimitMs(turnMs)} ms)`);
        }
      }
    };
    checkObserver();
    const scaled = () => turnMs !== DEFAULT_TURN_MS;
    if (!scaled() && !this.observer) return this._commit(turnMs, reason);

    const refuseBoth = (who, why) => {
      if (scaled()) reason = `${who}: ${why}`;
      turnMs = DEFAULT_TURN_MS;
      this._refuseObserver(`${who}: ${why}`);
    };
    // At the default turn length, only the start gate and the Observer need the helper.
    const mine = scaled() || this.gateSide === 'host' ? await localCheck() : { ok: true };
    this._assertActive();
    if (!mine.ok) {
      refuseBoth('lobby host', mine.reason);
      return this._commit(turnMs, reason);
    }

    const sides = this.observer ? this._sides : ['peer'];
    this.send('turn_propose', { turnMs, ...(this.observer ? { nativeObserver: true } : {}) }, sides);
    const [reply, observerReply] = await Promise.all(sides.map((side) => this._wait(side, 'turn_accept', this.acceptWaitMs)));
    this._assertActive();
    const refusal = (r) => {
      if (!r) return 'did not answer';
      return r.ok === true && r.turnMs === turnMs ? null : String(r.reason || 'refused').slice(0, 120);
    };
    const observerWhy = this.observer && this.observerId && refusal(observerReply);
    if (observerWhy) this._refuseObserver(`their PC: ${observerWhy}`);
    const why = refusal(reply);
    if (why === 'did not answer') {
      reason = scaled() ? 'the other player did not answer' : reason;
      turnMs = DEFAULT_TURN_MS;
      this._refuseObserver('the other player did not answer');
    } else if (why) refuseBoth('other player', why);

    if (scaled() && rtt.medianMs > VERIFIED_RTT_LIMIT_MS) {
      this.warning = `RTT is above ${VERIFIED_RTT_LIMIT_MS} ms, so the game may still run slowly`;
    }
    return this._commit(turnMs, scaled() ? null : reason);
  }

  _refuseObserver(why) {
    if (!this.observer) return;
    this.observer = false;
    this.observerReason = why;
  }

  _commit(turnMs, reason) {
    this.turnMs = turnMs;
    this.reason = reason;
    this._needed = new Set(turnMs === DEFAULT_TURN_MS ? [] : ['host', 'peer']);
    if (this.observer) this._needed.add(this.gateSide).add('observer');
    this.done = this._needed.size === 0;
    this.phase = this.done ? 'default' : 'agreed';
    this.send('turn_commit', {
      turnMs,
      ...(this.observerId || this.virtualObserver ? { nativeObserver: this.observer, observerReason: this.observerReason } : {}),
    });
    if (!this.observer) this._sides = ['peer']; // the Observer PC has nothing more to do here
    this.onChange();
    return turnMs;
  }

  _assertActive() {
    if (this.done) throw new Error('Launch was cancelled');
  }

  _wait(side, type, ms) {
    const key = `${side}:${type}`;
    if (this.done) return Promise.resolve(null);
    if (this._inbox.has(key)) return Promise.resolve(this._inbox.get(key));
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null), ms);
      const finish = (msg) => {
        clearTimeout(timer);
        this._waiters.delete(key);
        resolve(msg);
      };
      this._waiters.set(key, finish);
    });
  }

  handlePeer(msg, side = 'peer') {
    if (this.done || msg.launchId !== this.launchId || !this._sides.includes(side)) return;
    const key = `${side}:${msg.type}`;
    if (msg.type === 'turn_result') {
      this.report(side, msg);
    } else if (!this._inbox.has(key)) {
      this._inbox.set(key, msg);
      this._waiters.get(key)?.(msg);
    }
  }

  /** @param {'host'|'peer'|'observer'} side */
  report(side, { ok, turnMs, error, cancelled }) {
    if (this.done || this.phase !== 'agreed') return;
    if (ok !== true || turnMs !== this.turnMs) {
      const who = { host: 'the lobby host', peer: 'the other player', observer: 'the observer' }[side];
      const what = this.observer ? 'The observed match could not start' : `Turn length ${this.turnMs} ms was not applied`;
      this.abort(`${what} on ${who}'s PC: ${String(error || 'value mismatch').slice(0, 200)}`,
        { fallback: cancelled !== true });
      return;
    }
    if (!this._needed.has(side)) return;
    this._verified.add(side);
    if (this._verified.size === this._needed.size) {
      this._finish('verified');
      this.onChange();
    } else if (!this._timer) {
      this._timer = setTimeout(() => {
        const what = this.observer ? 'Not every PC confirmed the match start in time' : 'The other PC did not confirm the turn length in time';
        this.abort(what, { fallback: true });
      }, this.peerVerifyWaitMs);
    }
  }

  /** Stops the match on every PC. `fallback`: do not try the same again in this lobby. */
  abort(reason, { fallback = false } = {}) {
    if (this.done) return;
    this._finish('aborted');
    this.reason = reason;
    this.send('launch_abort', { reason });
    this.onAbort({ reason, fallback, observer: this.observer });
  }

  /** The host side is already stopping; just tell the peers. */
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
  NATIVE_OBSERVER_PROTOCOL,
  isScaledTurn,
  summarizeRtt,
  combineRtt,
  selectTurnInterval,
  fitsTurn,
  checkTurnCapability,
  startTurnInterval,
  startObserverGate,
  startObserverAttach,
  TurnCoordinator,
};
