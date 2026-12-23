'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const NATIVE_DIR = path.join(__dirname, 'native');
const CS_PATH = path.join(NATIVE_DIR, 'GuestInputUnlock.cs');
const EXE_PATH = path.join(NATIVE_DIR, 'GuestInputUnlock.exe');
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const DEFAULT_UNLOCK_LOG_PATH = path.join(__dirname, '..', '..', 'data', 'guest-unlock.log');

// Post-JoinGame watchdog schedule: +1s, +3s, +10s, +30s, then every 10s up to 3 minutes
const WATCHDOG_INITIAL_DELAYS_MS = [1000, 3000, 10000, 30000];
const WATCHDOG_PERIODIC_INTERVAL_MS = 10000;
const WATCHDOG_TOTAL_DURATION_MS = 180000;

/**
 * Verified per-build `.data` RVA profiles for SC2_x64.exe.
 * All values are pure `.data` (PAGE_READWRITE) offsets verified via Phase 1/2 RE.
 */
const BUILD_PROFILES = {
  98745: {
    version: '5.0.17.98745',
    sha256: '2400f6a90e082320238c01c9f812649366b6597ea528cd4c79372eade5fd5aa8',
    rvaSwitch: '0x03B6E648',
    rvaTable: '0x03A8A2E0',
    rvaShadow: '0x0405604C',
    rvaPrimary: '0x03B6ECB0',
    rvaAuthPrimary: '0x03B6ECBC',
    rvaAuthShadow: '0x04056048',
    slot: 6,
  },
};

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
    bytesWritten: typeof res?.bytesWritten === 'number' ? res.bytesWritten : 0,
    error: res?.ok ? null : (res?.error || res?.reason || null),
    ts: res?.ts || Date.now(),
  };
}

function buildHelperArgs({ pid, profile, dryRun = false }) {
  const args = [
    '--pid', String(pid),
    '--rva-switch', profile.rvaSwitch,
    '--rva-table', profile.rvaTable,
    '--rva-shadow', profile.rvaShadow,
    '--rva-primary', profile.rvaPrimary,
    '--rva-auth-primary', profile.rvaAuthPrimary,
    '--rva-auth-shadow', profile.rvaAuthShadow,
    '--slot', String(profile.slot),
  ];
  if (dryRun) args.push('--dry-run');
  return args;
}

async function ensureHelperExe({
  exePath = EXE_PATH,
  csPath = CS_PATH,
  cscPath = CSC_PATH,
  getSig = getHelperSignatureStatus,
  forceRebuild = false,
} = {}) {
  if (fs.existsSync(exePath)) {
    // Always preserve a valid Authenticode-signed GuestInputUnlock.exe without overwriting it.
    let sig = { signed: false };
    try {
      sig = await getSig(exePath);
    } catch {
      sig = { signed: false };
    }
    if (sig && sig.signed) {
      return exePath;
    }

    // For an unsigned binary, auto-rebuild if forced or if GuestInputUnlock.cs is newer.
    let csNewer = false;
    if (fs.existsSync(csPath)) {
      try {
        csNewer = fs.statSync(csPath).mtimeMs > fs.statSync(exePath).mtimeMs;
      } catch {
        csNewer = false;
      }
    }
    if (!forceRebuild && !csNewer) {
      return exePath;
    }
  }

  if (!fs.existsSync(csPath)) {
    throw new Error(`Missing GuestInputUnlock.cs at ${csPath}`);
  }
  if (!fs.existsSync(cscPath)) {
    throw new Error(`Windows .NET csc.exe not found at ${cscPath}`);
  }

  await new Promise((resolve, reject) => {
    execFile(
      cscPath,
      ['/nologo', '/platform:x64', '/optimize+', `/out:${exePath}`, csPath],
      { windowsHide: true, timeout: 15000 },
      (err, stdout, stderr) => {
        if (err || !fs.existsSync(exePath)) {
          return reject(new Error(`Failed to compile GuestInputUnlock.exe: ${(stderr || stdout || err?.message || '').trim()}`));
        }
        resolve(exePath);
      }
    );
  });
  return exePath;
}

/**
 * Inspects the Authenticode code-signing status of GuestInputUnlock.exe using
 * Microsoft's built-in PowerShell Get-AuthenticodeSignature cmdlet (safe under
 * Windows 11 Smart App Control / Constrained Language Mode).
 * Never throws — returns a structured status object.
 */
function getHelperSignatureStatus(exePath = EXE_PATH) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ exists: fs.existsSync(exePath), signed: false, status: 'NonWindows', subject: null, thumbprint: null, timestamped: false });
  }
  if (!fs.existsSync(exePath)) {
    return Promise.resolve({ exists: false, signed: false, status: 'Missing', subject: null, thumbprint: null, timestamped: false });
  }
  return new Promise((resolve) => {
    const escapedPath = exePath.replace(/'/g, "''");
    const psCmd = `$s = Get-AuthenticodeSignature -LiteralPath '${escapedPath}'; [pscustomobject]@{ status = $s.Status.ToString(); subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }; thumbprint = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { $null }; timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        const raw = (stdout || '').trim();
        if (!err && raw) {
          try {
            const parsed = JSON.parse(raw);
            return resolve({
              exists: true,
              signed: parsed.status === 'Valid',
              status: parsed.status || 'Unknown',
              subject: parsed.subject || null,
              thumbprint: parsed.thumbprint || null,
              timestamped: Boolean(parsed.timestamped),
            });
          } catch {
            // fall through to Unknown
          }
        }
        resolve({ exists: true, signed: false, status: 'Unknown', subject: null, thumbprint: null, timestamped: false });
      }
    );
  });
}

function runHelperOnce(exePath, args) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(exePath, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (err, stdout, stderr) => {
      const elapsedMs = Date.now() - t0;
      const raw = (stdout || '').trim();
      const stderrText = (stderr || '').trim();
      let parsed = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
      }
      const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      const errorCode = err && typeof err.code === 'string' ? err.code : (err && typeof err.code === 'number' ? String(err.code) : null);
      const errno = err && typeof err.errno === 'number' ? err.errno : null;
      if (parsed && typeof parsed === 'object') {
        resolve({ exitCode, errorCode, errno, stderr: stderrText, elapsedMs, parsedJson: parsed, ...parsed });
      } else {
        resolve({
          ok: false,
          exitCode: err ? exitCode : 1,
          errorCode,
          errno,
          stderr: stderrText,
          elapsedMs,
          parsedJson: null,
          error: err?.message || stderrText || raw || 'GuestInputUnlock.exe returned no valid JSON output',
        });
      }
    });
  });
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

/**
 * Unlocks native 3D world-space mouse input on a Guest SC2_x64.exe process.
 * Pure `.data` (PAGE_READWRITE) dual-copy bit-10 clear + bit-6 set; zero `.text` writes.
 * Verifies SC2_x64.exe SHA-256 against BUILD_PROFILES when sc2ExePath is supplied,
 * logs every invocation as NDJSON to data/guest-unlock.log, and never throws.
 */
async function unlockGuestNativeInput({
  pid,
  baseBuild,
  sc2ExePath = null,
  dryRun = false,
  logPath = DEFAULT_UNLOCK_LOG_PATH,
  ensureExe = ensureHelperExe,
  runHelper = runHelperOnce,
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

  const args = buildHelperArgs({ pid, profile, dryRun });
  try {
    const exePath = await ensureExe();
    const res = await runHelper(exePath, args);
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
 * and every 10s thereafter for 3 minutes. Whenever --dry-run reports `verified_locked`
 * (or unlock has not yet succeeded, e.g. code 2/3 during SC2 init), immediately runs the
 * real unlock and notifies `onResult`.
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
    const payload = formatUnlockResultPayload(raw);
    this.lastUnlockOk = payload.ok;
    this.lastResult = payload;
    this.onResult(payload, raw);
    // Stop watchdog immediately if binary hash mismatches (no point retrying)
    if (raw?.status === 'hash_mismatch' || raw?.status === 'unsupported_build') {
      this.stop();
    }
    return payload;
  }

  async _checkAndHeal() {
    if (this.stopped || !this.isAlive() || this._inFlight) return;
    this._inFlight = true;
    try {
      const probe = await this.unlockFn({
        pid: this.pid,
        baseBuild: this.baseBuild,
        sc2ExePath: this.sc2ExePath,
        dryRun: true,
      });
      if (this.stopped || !this.isAlive()) return;

      if (probe?.status === 'hash_mismatch' || probe?.status === 'unsupported_build') {
        const payload = formatUnlockResultPayload(probe);
        this.lastUnlockOk = false;
        this.lastResult = payload;
        this.onResult(payload, probe);
        this.stop();
        return;
      }

      const needsApply =
        !this.lastUnlockOk ||
        !probe?.ok ||
        probe?.status === 'verified_locked';

      if (needsApply) {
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
 * Fail-closed two-signal probe for GuestInputUnlock.exe + Windows 11 Smart App Control:
 * 1. Read-only Registry check (VerifiedAndReputablePolicyState).
 * 2. Authoritative execution probe (`GuestInputUnlock.exe --probe` must exit 0 with `{"ok":true}`).
 *
 * Fail-closed: `canRunHelper` is ONLY true if the process exits 0 with valid JSON `ok === true`
 * AND it is not an unsigned binary under `sacState === 'on'`.
 */
async function probeGuestInputHelper({
  querySac = querySmartAppControlState,
  ensureExe = ensureHelperExe,
  getSig = getHelperSignatureStatus,
  runProbe = runHelperOnce,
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

  try {
    let exePath = await ensureExe({ getSig });
    let [res, signature] = await Promise.all([
      runProbe(exePath, ['--probe']),
      getSig(exePath),
    ]);

    // If an older unsigned binary doesn't recognize --probe (non-policy Usage exit), rebuild once and re-probe
    const legacyFlagMismatch =
      res &&
      res.exitCode === 1 &&
      !isSacBlockError(res) &&
      typeof res.error === 'string' &&
      /Usage:/i.test(res.error);
    if (legacyFlagMismatch && !signature?.signed && sacState !== 'on') {
      exePath = await ensureExe({ getSig, forceRebuild: true });
      [res, signature] = await Promise.all([
        runProbe(exePath, ['--probe']),
        getSig(exePath),
      ]);
    }

    const unsignedUnderSac = sacState === 'on' && !signature?.signed;
    const probeSucceeded = Boolean(res && res.exitCode === 0 && res.ok === true);
    const canRunHelper = probeSucceeded && !unsignedUnderSac;
    const blockedBySac = Boolean(!canRunHelper && (sacState === 'on' || isSacBlockError(res)));
    const helperState = canRunHelper ? 'ok' : (blockedBySac ? 'blocked_sac' : 'blocked_other');

    if (canRunHelper) {
      return {
        allowed: true,
        canRunHelper: true,
        blockedBySac: false,
        blockedByPolicy: false,
        helperState,
        sacState,
        signature,
        errorCode: null,
        errno: null,
        stderr: res.stderr || '',
        checked: true,
      };
    }

    const errText = unsignedUnderSac && probeSucceeded
      ? 'Windows 11 Smart App Control is ON and GuestInputUnlock.exe is unsigned'
      : String(res?.error || 'GuestInputUnlock.exe failed execution probe');
    const sigHint = signature && !signature.signed
      ? ` (unsigned: ${signature.status})`
      : '';

    return {
      allowed: false,
      canRunHelper: false,
      blockedBySac,
      blockedByPolicy: true,
      helperState,
      sacState,
      signature,
      errorCode: res?.errorCode || null,
      errno: res?.errno ?? null,
      stderr: res?.stderr || '',
      error: `${errText}${sigHint}`,
      checked: true,
    };
  } catch (err) {
    const fallbackRes = {
      error: err?.message || String(err),
      errorCode: err?.code ? String(err.code) : null,
      errno: typeof err?.errno === 'number' ? err.errno : null,
      stderr: '',
    };
    const blockedBySac = sacState === 'on' || isSacBlockError(fallbackRes);
    return {
      allowed: false,
      canRunHelper: false,
      blockedBySac,
      blockedByPolicy: true,
      helperState: blockedBySac ? 'blocked_sac' : 'blocked_other',
      sacState,
      signature: { exists: fs.existsSync(EXE_PATH), signed: false, status: 'Unknown', subject: null, thumbprint: null, timestamped: false },
      errorCode: fallbackRes.errorCode,
      errno: fallbackRes.errno,
      stderr: '',
      error: fallbackRes.error,
      checked: true,
    };
  }
}

module.exports = {
  BUILD_PROFILES,
  DEFAULT_UNLOCK_LOG_PATH,
  WATCHDOG_INITIAL_DELAYS_MS,
  WATCHDOG_PERIODIC_INTERVAL_MS,
  WATCHDOG_TOTAL_DURATION_MS,
  getBuildProfile,
  computeFileSha256Cached,
  clearSha256Cache,
  verifySc2BinaryHash,
  appendUnlockLog,
  formatUnlockResultPayload,
  buildHelperArgs,
  ensureHelperExe,
  getHelperSignatureStatus,
  parseSmartAppControlRegOutput,
  querySmartAppControlState,
  isSacBlockError,
  probeGuestInputHelper,
  unlockGuestNativeInput,
  GuestUnlockWatchdog,
};
