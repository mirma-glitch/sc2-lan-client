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

function ensureHelperExe({ exePath = EXE_PATH, csPath = CS_PATH, cscPath = CSC_PATH } = {}) {
  return new Promise((resolve, reject) => {
    // Always preserve a pre-built (e.g. Authenticode code-signed) GuestInputUnlock.exe
    // without overwriting or recompiling it.
    if (fs.existsSync(exePath)) {
      return resolve(exePath);
    }
    if (!fs.existsSync(csPath)) {
      return reject(new Error(`Missing GuestInputUnlock.cs at ${csPath}`));
    }
    if (!fs.existsSync(cscPath)) {
      return reject(new Error(`Windows .NET csc.exe not found at ${cscPath}`));
    }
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
    execFile(exePath, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const raw = (stdout || '').trim();
      let parsed = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
      }
      if (parsed) {
        resolve({ exitCode: err ? (err.code ?? 1) : 0, ...parsed });
      } else {
        resolve({
          ok: false,
          exitCode: err ? (err.code ?? 1) : 1,
          error: err?.message || raw || 'GuestInputUnlock.exe returned no output',
        });
      }
    });
  });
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
 * Proactively tests whether Windows allows executing GuestInputUnlock.exe.
 * Detects Windows 11 Smart App Control / WDAC / antivirus blocks before the user joins a match,
 * and reports the helper's Authenticode code-signing status.
 */
async function probeGuestInputHelper() {
  if (process.platform !== 'win32') {
    return { allowed: true, skipped: true };
  }
  try {
    const exePath = await ensureHelperExe();
    const [res, signature] = await Promise.all([
      runHelperOnce(exePath, []),
      getHelperSignatureStatus(exePath),
    ]);
    // When allowed, invoking with no args prints valid JSON with code === 1 ("Usage: ...")
    if (res && res.code === 1 && typeof res.error === 'string' && res.error.includes('Usage:')) {
      return { allowed: true, blockedByPolicy: false, signature };
    }
    const errText = String(res?.error || '');
    const sigHint = !signature.signed
      ? ` (GuestInputUnlock.exe is unsigned: ${signature.status})`
      : '';
    return {
      allowed: false,
      blockedByPolicy: true,
      signature,
      error: (errText || 'Windows Smart App Control or security policy blocked GuestInputUnlock.exe') + sigHint,
    };
  } catch (err) {
    return {
      allowed: false,
      blockedByPolicy: true,
      signature: { exists: fs.existsSync(EXE_PATH), signed: false, status: 'Unknown', subject: null, thumbprint: null, timestamped: false },
      error: err?.message || String(err),
    };
  }
}

module.exports = {
  BUILD_PROFILES,
  getBuildProfile,
  buildHelperArgs,
  ensureHelperExe,
  getHelperSignatureStatus,
  probeGuestInputHelper,
  unlockGuestNativeInput,
};
