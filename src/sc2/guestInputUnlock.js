'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const NATIVE_DIR = path.join(__dirname, 'native');
const CS_PATH = path.join(NATIVE_DIR, 'GuestInputUnlock.cs');
const EXE_PATH = path.join(NATIVE_DIR, 'GuestInputUnlock.exe');
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

/**
 * Verified per-build `.data` RVA profiles for SC2_x64.exe.
 * All values are pure `.data` (PAGE_READWRITE) offsets verified via Phase 1/2 RE.
 */
const BUILD_PROFILES = {
  98745: {
    version: '5.0.17.98745',
    rvaSwitch: '0x03B6E648',
    rvaTable: '0x03A8A2E0',
    rvaShadow: '0x0405604C',
    rvaPrimary: '0x03B6ECB0',
    rvaAuthPrimary: '0x03B6ECBC',
    rvaAuthShadow: '0x04056048',
    slot: 6,
  },
};

function getBuildProfile(baseBuild) {
  if (!baseBuild) return null;
  return BUILD_PROFILES[Number(baseBuild)] || null;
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
  return new Promise((resolve) => {
    execFile(exePath, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (err, stdout, stderr) => {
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
        resolve({ exitCode, errorCode, errno, stderr: stderrText, ...parsed });
      } else {
        resolve({
          ok: false,
          exitCode: err ? exitCode : 1,
          errorCode,
          errno,
          stderr: stderrText,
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
 * Pure `.data` (PAGE_READWRITE) dual-copy bit-10 clear; zero `.text` writes.
 * Never throws — returns a structured result object.
 */
async function unlockGuestNativeInput({ pid, baseBuild, dryRun = false }) {
  if (process.platform !== 'win32') {
    return { ok: false, skipped: true, reason: 'Windows-only feature' };
  }
  if (!pid) {
    return { ok: false, skipped: true, reason: 'Missing SC2_x64.exe PID' };
  }
  const profile = getBuildProfile(baseBuild);
  if (!profile) {
    return {
      ok: false,
      skipped: true,
      reason: `Unsupported SC2 baseBuild ${baseBuild || 'unknown'} (supported: ${Object.keys(BUILD_PROFILES).join(', ')})`,
    };
  }

  try {
    const exePath = await ensureHelperExe();
    const args = buildHelperArgs({ pid, profile, dryRun });
    return await runHelperOnce(exePath, args);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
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
  getBuildProfile,
  buildHelperArgs,
  ensureHelperExe,
  getHelperSignatureStatus,
  parseSmartAppControlRegOutput,
  querySmartAppControlState,
  isSacBlockError,
  probeGuestInputHelper,
  unlockGuestNativeInput,
};
