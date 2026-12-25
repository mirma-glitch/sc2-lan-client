'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { ensurePythonRuntime, PythonRuntimeError, UNKNOWN_SIGNATURE } = require('./pythonRuntime');
const { runHelper: runPythonHelper } = require('./helperRunner');

const DEFAULT_UNLOCK_LOG_PATH = path.join(__dirname, '..', '..', 'data', 'guest-unlock.log');

// Post-JoinGame watchdog schedule: +1s, +3s, +10s, +30s, then every 10s up to 3 minutes
const WATCHDOG_INITIAL_DELAYS_MS = [1000, 3000, 10000, 30000];
const WATCHDOG_PERIODIC_INTERVAL_MS = 10000;
const WATCHDOG_TOTAL_DURATION_MS = 180000;
// Another try cannot change these.
const TERMINAL_STATUSES = new Set(['hash_mismatch', 'unsupported_build', 'unsupported_slot']);
// Slot not set up (2) or flag copies disagree (3) can pass while SC2 starts. The same answer this
// many times in a row (the tries at 0, 1, 3 and 10 s) will not.
const WATCHDOG_MAX_SAME_FAILURES = 4;

/**
 * Verified per-build `.data` RVA profiles for SC2_x64.exe, shared with the Python helper.
 * All values are pure `.data` (PAGE_READWRITE) offsets verified via Phase 1/2 RE.
 */
const BUILD_PROFILES = require('./helper/profiles.json');

const _sha256Cache = new Map(); // resolvedPath -> { size, mtimeMs, sha256 }

function getBuildProfile(baseBuild) {
  if (!baseBuild) return null;
  return BUILD_PROFILES[Number(baseBuild)] || null;
}

function computeFileSha256Cached(filePath) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  const cached = _sha256Cache.get(resolved);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.sha256;
  }
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(resolved, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const digest = hash.digest('hex');
  _sha256Cache.set(resolved, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest });
  return digest;
}

function clearSha256Cache() {
  _sha256Cache.clear();
}

function verifySc2BinaryHash({ sc2ExePath, profile, computeHash = computeFileSha256Cached }) {
  if (!sc2ExePath || !profile?.sha256) {
    return { ok: true, skipped: true };
  }
  let actualSha256;
  try {
    actualSha256 = String(computeHash(sc2ExePath) || '').toLowerCase();
  } catch (err) {
    return {
      ok: false,
      status: 'hash_error',
      exitCode: -1,
      expectedSha256: profile.sha256.toLowerCase(),
      actualSha256: null,
      error: `Failed to compute SHA-256 of SC2_x64.exe: ${err?.message || String(err)}`,
    };
  }
  const expectedSha256 = profile.sha256.toLowerCase();
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      status: 'hash_mismatch',
      exitCode: -1,
      expectedSha256,
      actualSha256,
      error: `SC2_x64.exe SHA-256 hash_mismatch (expected ${expectedSha256}, actual ${actualSha256})`,
    };
  }
  return { ok: true, expectedSha256, actualSha256 };
}

function appendUnlockLog(entry, logPath = DEFAULT_UNLOCK_LOG_PATH) {
  if (!logPath) return;
  try {
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // Non-fatal: logging must never break unlock flow
  }
}

function formatUnlockResultPayload(res) {
  return {
    ok: Boolean(res?.ok),
    status: res?.status || (res?.ok ? 'unlocked' : (res?.skipped ? 'skipped' : 'failed')),
    exitCode: typeof res?.exitCode === 'number' ? res.exitCode : (res?.ok ? 0 : 1),
    slot: typeof res?.slot === 'number' ? res.slot : null,
    keyStatus: typeof res?.keyStatus === 'string' ? res.keyStatus : null,
    bytesWritten: typeof res?.bytesWritten === 'number' ? res.bytesWritten : 0,
    error: res?.ok ? null : (res?.error || res?.reason || null),
    ts: res?.ts || Date.now(),
  };
}

/** Warning text for a failed unlock, with the detected SC2 codec slot and whether its key could be read. */
function describeUnlockFailure(payload) {
  const slot = payload.slot === null ? '' : ` [slot ${payload.slot}, key ${payload.keyStatus || 'not read'}]`;
  const end = payload.final ? ' No more automatic retries this match.' : '';
  return `Guest native input unlock failed (code ${payload.exitCode}): ${payload.error || 'unknown error'}${slot}${end}`;
}

function buildHelperArgs({ pid, baseBuild, dryRun = false }) {
  const args = ['--pid', String(pid), '--build', String(baseBuild)];
  if (dryRun) args.push('--dry-run');
  return args;
}

/**
 * Read-only check of Windows 11 Smart App Control policy state (no admin required).
 * HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy -> VerifiedAndReputablePolicyState:
 *   0x1 = "on" (enforced)
 *   0x2 = "evaluation"
 *   0x0 = "off"
 *   missing/unreadable = "unknown"
 */
function parseSmartAppControlRegOutput(stdout) {
  const m = /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(stdout || ''));
  if (!m) return 'unknown';
  const val = parseInt(m[1], 16);
  if (val === 1) return 'on';
  if (val === 2) return 'evaluation';
  if (val === 0) return 'off';
  return 'unknown';
}

function querySmartAppControlState() {
  if (process.platform !== 'win32') return Promise.resolve('unknown');
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err || !stdout) return resolve('unknown');
        resolve(parseSmartAppControlRegOutput(stdout));
      }
    );
  });
}

function isSacBlockError(res) {
  if (!res) return false;
  const hay = `${res.error || ''} ${res.stderr || ''} ${res.errorCode || ''} ${res.errno ?? ''}`.toLowerCase();
  return (
    hay.includes('4551') ||
    hay.includes('0x11c7') ||
    hay.includes('application control') ||
    hay.includes('smart app control') ||
    hay.includes('policy') ||
    res.errorCode === 'EACCES' ||
    res.errorCode === 'EPERM' ||
    res.errorCode === 'UNKNOWN' ||
    res.errno === -4092 ||
    res.errno === -4048 ||
    res.errno === -4094
  );
}

/** Windows can also let python.exe start and then block _ctypes.pyd; Python reports that on stderr. */
function isBlockedDllLoad(res) {
  return /DLL load failed/i.test(`${res?.error || ''} ${res?.stderr || ''}`);
}

const HELPER_FAILURE_REASONS = [
  [/download failed/i, 'the portable Python download failed'],
  [/not installed/i, 'portable Python is not installed'],
  [/(SHA-?256|hash)[ _]mismatch/i, 'a file failed its SHA-256 check'],
  [/signature check failed|could not read signatures/i, 'portable Python failed its signature check'],
  [/(missing|unexpected) file\(s\)/i, 'portable Python has missing or unexpected files'],
  [/unsupported.*build/i, 'this SC2 build is not supported'],
  [/timed out/i, 'the helper timed out'],
];

/**
 * Short reason for a failed helper probe, shown to everyone in the lobby. Always one of our own
 * texts: the raw error comes from another PC and can contain local paths.
 */
function describeHelperFailure(status) {
  const known = HELPER_FAILURE_REASONS.find(([pattern]) => pattern.test(String(status?.error || '')));
  return known ? known[1] : 'it failed its startup check';
}

/**
 * Unlocks native 3D world-space mouse input on a Guest SC2_x64.exe process.
 * Pure `.data` (PAGE_READWRITE) dual-copy bit-10 clear + bit-6 set; zero `.text` writes.
 * The Python helper always verifies the SHA-256 of the running process's own SC2_x64.exe;
 * when sc2ExePath is supplied, a (cached) check here also refuses before starting it.
 * Logs every invocation as NDJSON to data/guest-unlock.log, and never throws.
 */
async function unlockGuestNativeInput({
  pid,
  baseBuild,
  sc2ExePath = null,
  dryRun = false,
  logPath = DEFAULT_UNLOCK_LOG_PATH,
  // Never download during a match: the startup probe has already tried.
  ensureRuntime = () => ensurePythonRuntime({ allowDownload: false }),
  runHelper = runPythonHelper,
  computeHash = computeFileSha256Cached,
} = {}) {
  const ts = new Date().toISOString();
  const t0 = Date.now();

  if (process.platform !== 'win32') {
    return { ok: false, skipped: true, reason: 'Windows-only feature', ts: Date.now() };
  }
  if (!pid) {
    return { ok: false, skipped: true, reason: 'Missing SC2_x64.exe PID', ts: Date.now() };
  }
  const profile = getBuildProfile(baseBuild);
  if (!profile) {
    const res = {
      ok: false,
      skipped: true,
      status: 'unsupported_build',
      exitCode: -1,
      reason: `Unsupported SC2 baseBuild ${baseBuild || 'unknown'} (supported: ${Object.keys(BUILD_PROFILES).join(', ')})`,
      ts: Date.now(),
    };
    appendUnlockLog({ ts, pid, baseBuild, args: [], exitCode: -1, parsedJson: res, stderr: '', elapsedMs: Date.now() - t0 }, logPath);
    return res;
  }

  // Pin SC2_x64.exe to verified SHA-256 before patching
  if (sc2ExePath) {
    const hashCheck = verifySc2BinaryHash({ sc2ExePath, profile, computeHash });
    if (!hashCheck.ok) {
      const res = { ...hashCheck, pid, baseBuild, ts: Date.now() };
      appendUnlockLog({
        ts,
        pid,
        baseBuild,
        args: dryRun ? ['--dry-run'] : [],
        exitCode: res.exitCode,
        parsedJson: res,
        stderr: '',
        elapsedMs: Date.now() - t0,
      }, logPath);
      return res;
    }
  }

  const args = buildHelperArgs({ pid, baseBuild, dryRun });
  try {
    const { pythonExe } = await ensureRuntime();
    const res = await runHelper(pythonExe, 'guest-unlock', args);
    const elapsedMs = typeof res.elapsedMs === 'number' ? res.elapsedMs : (Date.now() - t0);
    const parsedJson = res.parsedJson !== undefined
      ? res.parsedJson
      : { ok: res.ok, status: res.status, slot: res.slot, bytesWritten: res.bytesWritten, error: res.error };

    appendUnlockLog({
      ts,
      pid,
      baseBuild,
      args,
      exitCode: typeof res.exitCode === 'number' ? res.exitCode : (res.ok ? 0 : 1),
      parsedJson,
      stderr: res.stderr || '',
      elapsedMs,
    }, logPath);

    return { ...res, ts: Date.now() };
  } catch (err) {
    const errRes = { ok: false, exitCode: 1, error: err?.message || String(err), ts: Date.now() };
    appendUnlockLog({
      ts,
      pid,
      baseBuild,
      args,
      exitCode: 1,
      parsedJson: errRes,
      stderr: '',
      elapsedMs: Date.now() - t0,
    }, logPath);
    return errRes;
  }
}

/**
 * Post-JoinGame Watchdog:
 * Runs initial unlock, then ALWAYS schedules --dry-run checks at +1s, +3s, +10s, +30s,
 * and every 10s thereafter for 3 minutes. Whenever --dry-run reports `verified_locked`,
 * immediately runs the real unlock and notifies `onResult`. While the unlock has not succeeded,
 * a check runs only the real unlock, which makes the same checks. Failures that cannot change
 * end the watchdog; the last result then has `final: true`.
 */
class GuestUnlockWatchdog {
  constructor({
    pid,
    baseBuild,
    sc2ExePath = null,
    isAlive = () => true,
    unlockFn = unlockGuestNativeInput,
    onResult = () => {},
    initialDelaysMs = WATCHDOG_INITIAL_DELAYS_MS,
    periodicIntervalMs = WATCHDOG_PERIODIC_INTERVAL_MS,
    totalDurationMs = WATCHDOG_TOTAL_DURATION_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    nowFn = Date.now,
  }) {
    this.pid = pid;
    this.baseBuild = baseBuild;
    this.sc2ExePath = sc2ExePath;
    this.isAlive = isAlive;
    this.unlockFn = unlockFn;
    this.onResult = onResult;
    this.initialDelaysMs = Array.isArray(initialDelaysMs) ? [...initialDelaysMs] : [];
    this.periodicIntervalMs = periodicIntervalMs;
    this.totalDurationMs = totalDurationMs;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._now = nowFn;

    this.stopped = false;
    this.startedAt = 0;
    this.lastUnlockOk = false;
    this.lastResult = null;
    this._sameFailures = 0;
    this._timers = new Set();
    this._inFlight = false;
  }

  async start() {
    if (this.stopped) return null;
    this.startedAt = this._now();

    // Immediate initial unlock attempt
    const initialRes = await this._runRealUnlock();
    if (this.stopped || !this.isAlive()) return initialRes;

    // Schedule initial checkpoints (+1s, +3s, +10s, +30s)
    let maxInitial = 0;
    for (const delay of this.initialDelaysMs) {
      if (delay > maxInitial) maxInitial = delay;
      this._scheduleAt(delay, () => this._checkAndHeal());
    }

    // Schedule periodic checks every 10s after the last initial checkpoint up to 3 minutes
    if (this.periodicIntervalMs > 0 && this.totalDurationMs > maxInitial) {
      for (let t = maxInitial + this.periodicIntervalMs; t <= this.totalDurationMs; t += this.periodicIntervalMs) {
        this._scheduleAt(t, () => this._checkAndHeal());
      }
    }

    return initialRes;
  }

  _scheduleAt(delayMs, fn) {
    if (this.stopped) return;
    const timer = this._setTimeout(() => {
      this._timers.delete(timer);
      if (this.stopped || !this.isAlive()) {
        this.stop();
        return null;
      }
      return Promise.resolve(fn()).catch(() => {});
    }, delayMs);
    this._timers.add(timer);
  }

  async _runRealUnlock() {
    if (this.stopped || !this.isAlive()) return null;
    const raw = await this.unlockFn({
      pid: this.pid,
      baseBuild: this.baseBuild,
      sc2ExePath: this.sc2ExePath,
      dryRun: false,
    });
    return this._report(raw);
  }

  /** Records and announces a result, and stops the watchdog if another try cannot change it. */
  _report(raw) {
    const payload = formatUnlockResultPayload(raw);
    const previous = this.lastResult;
    const canRepeat = !payload.ok && (payload.exitCode === 2 || payload.exitCode === 3);
    const same = canRepeat && previous?.exitCode === payload.exitCode && previous.error === payload.error;
    this._sameFailures = canRepeat ? (same ? this._sameFailures + 1 : 1) : 0;
    if (TERMINAL_STATUSES.has(payload.status) || this._sameFailures >= WATCHDOG_MAX_SAME_FAILURES) {
      payload.final = true;
      this.stop();
    }
    this.lastUnlockOk = payload.ok;
    this.lastResult = payload;
    this.onResult(payload, raw);
    return payload;
  }

  async _checkAndHeal() {
    if (this.stopped || !this.isAlive() || this._inFlight) return;
    this._inFlight = true;
    try {
      if (!this.lastUnlockOk) {
        await this._runRealUnlock();
        return;
      }
      const probe = await this.unlockFn({
        pid: this.pid,
        baseBuild: this.baseBuild,
        sc2ExePath: this.sc2ExePath,
        dryRun: true,
      });
      if (this.stopped || !this.isAlive()) return;

      if (TERMINAL_STATUSES.has(probe?.status)) {
        this._report(probe);
      } else if (!probe?.ok || probe.status === 'verified_locked') {
        await this._runRealUnlock();
      }
    } finally {
      this._inFlight = false;
    }
  }

  stop() {
    this.stopped = true;
    for (const timer of this._timers) {
      this._clearTimeout(timer);
    }
    this._timers.clear();
  }
}

/**
 * Fail-closed startup probe: installs/verifies the signed portable Python, then runs the
 * helper's `probe` subcommand. `canRunHelper` is ONLY true if both succeed. The read-only
 * Smart App Control registry state tells a SAC block from any other failure.
 */
async function probeGuestInputHelper({
  querySac = querySmartAppControlState,
  ensureRuntime = ensurePythonRuntime,
  runHelper = runPythonHelper,
} = {}) {
  if (process.platform !== 'win32') {
    return {
      allowed: true,
      canRunHelper: true,
      blockedBySac: false,
      blockedByPolicy: false,
      helperState: 'ok',
      sacState: 'unknown',
      skipped: true,
      checked: true,
    };
  }

  const sacState = await querySac().catch(() => 'unknown');
  let signature = UNKNOWN_SIGNATURE;
  let res;
  let runtimeFailed = false;
  try {
    const runtime = await ensureRuntime();
    signature = runtime.signature;
    res = await runHelper(runtime.pythonExe, 'probe');
  } catch (err) {
    runtimeFailed = err instanceof PythonRuntimeError;
    signature = err?.signature || signature;
    res = {
      ok: false,
      error: err?.message || String(err),
      errorCode: err?.code ? String(err.code) : null,
      errno: typeof err?.errno === 'number' ? err.errno : null,
    };
  }

  const canRunHelper = Boolean(res?.ok === true && res.exitCode === 0 && signature?.signed);
  // SAC blocks nothing while off or evaluating, and SAC being on does not explain e.g. a timeout.
  const sacCanBlock = sacState === 'on' || sacState === 'unknown';
  const blockedBySac = !canRunHelper && !runtimeFailed && sacCanBlock
    && (isSacBlockError(res) || (sacState === 'on' && isBlockedDllLoad(res)));
  return {
    allowed: canRunHelper,
    canRunHelper,
    blockedBySac,
    blockedByPolicy: !canRunHelper,
    helperState: canRunHelper ? 'ok' : (blockedBySac ? 'blocked_sac' : 'blocked_other'),
    sacState,
    signature,
    errorCode: res?.errorCode || null,
    errno: res?.errno ?? null,
    stderr: res?.stderr || '',
    ...(canRunHelper ? {} : { error: String(res?.error || 'The Guest unlock helper failed its startup probe') }),
    checked: true,
  };
}

module.exports = {
  BUILD_PROFILES,
  DEFAULT_UNLOCK_LOG_PATH,
  WATCHDOG_INITIAL_DELAYS_MS,
  WATCHDOG_PERIODIC_INTERVAL_MS,
  WATCHDOG_TOTAL_DURATION_MS,
  WATCHDOG_MAX_SAME_FAILURES,
  getBuildProfile,
  computeFileSha256Cached,
  clearSha256Cache,
  verifySc2BinaryHash,
  appendUnlockLog,
  formatUnlockResultPayload,
  describeUnlockFailure,
  buildHelperArgs,
  parseSmartAppControlRegOutput,
  querySmartAppControlState,
  isSacBlockError,
  describeHelperFailure,
  probeGuestInputHelper,
  unlockGuestNativeInput,
  GuestUnlockWatchdog,
};
