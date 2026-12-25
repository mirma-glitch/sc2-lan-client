'use strict';

/**
 * Standalone diagnostic script for Guest Native 3D Input Unlock.
 * Finds running SC2_x64.exe processes launched with `-listen`, verifies SHA-256
 * against BUILD_PROFILES[98745], and runs the Python helper's guest-unlock --dry-run to print
 * decoded Bit 10 (world-input lock) and Bit 6 (human-command auth) flag states.
 *
 * Usage: node scripts/unlock-diag.js [--build 98745]
 */

const { execFile } = require('child_process');
const {
  BUILD_PROFILES,
  getBuildProfile,
  verifySc2BinaryHash,
  unlockGuestNativeInput,
  probeGuestInputHelper,
} = require('../src/sc2/guestInputUnlock');

function findListenSc2Processes() {
  if (process.platform !== 'win32') {
    return Promise.resolve([]);
  }
  const ps = `
$procs = Get-CimInstance Win32_Process -Filter "Name='SC2_x64.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -match '-listen' } |
  Select-Object ProcessId, ExecutablePath, CommandLine
if (-not $procs) { Write-Output '[]' } else {
  $arr = @($procs)
  $arr | ConvertTo-Json -Compress
}
`;
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`Failed to query SC2_x64.exe processes: ${(stderr || err.message).trim()}`));
        }
        const raw = (stdout || '').trim();
        if (!raw) return resolve([]);
        try {
          const parsed = JSON.parse(raw);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch (parseErr) {
          reject(new Error(`Failed to parse process list JSON: ${parseErr.message}`));
        }
      }
    );
  });
}

function decodeBit(hexStr, bit) {
  if (!hexStr) return '?';
  const val = parseInt(String(hexStr).replace(/^0x/i, ''), 16);
  if (!Number.isFinite(val)) return '?';
  return (val >> bit) & 1;
}

async function main() {
  const buildArgIdx = process.argv.indexOf('--build');
  const baseBuild = buildArgIdx !== -1 && process.argv[buildArgIdx + 1]
    ? parseInt(process.argv[buildArgIdx + 1], 10)
    : 98745;

  const profile = getBuildProfile(baseBuild);
  if (!profile) {
    console.error(`Unsupported baseBuild ${baseBuild}. Supported: ${Object.keys(BUILD_PROFILES).join(', ')}`);
    process.exit(1);
  }

  console.log(`=== SC2 LAN Guest Input Unlock Diagnostic (Base${baseBuild} / ${profile.version}) ===`);
  const probe = await probeGuestInputHelper();
  console.log(
    `Helper Probe : helperState=${probe.helperState} | canRunHelper=${probe.canRunHelper} | SAC=${probe.sacState} | signed=${Boolean(probe.signature?.signed)}`
  );
  if (probe.error) {
    console.log(`Helper Error : ${probe.error}`);
  }

  const procs = await findListenSc2Processes();
  if (!procs.length) {
    console.log('\nNo running SC2_x64.exe processes with `-listen` found.');
    console.log('Launch a match in SC2 LAN Client and re-run: node scripts/unlock-diag.js');
    return;
  }

  console.log(`\nFound ${procs.length} offline -listen SC2_x64.exe process(es):\n`);
  for (const p of procs) {
    const pid = p.ProcessId;
    const exePath = p.ExecutablePath || '';
    console.log(`--- PID ${pid} ---`);
    console.log(`  ExePath    : ${exePath || '(unknown)'}`);
    console.log(`  CmdLine    : ${p.CommandLine}`);

    if (exePath) {
      const hashCheck = verifySc2BinaryHash({ sc2ExePath: exePath, profile });
      if (hashCheck.ok) {
        console.log(`  SHA-256    : MATCH (${hashCheck.actualSha256})`);
      } else {
        console.log(`  SHA-256    : MISMATCH (${hashCheck.error})`);
      }
    }

    const res = await unlockGuestNativeInput({
      pid,
      baseBuild,
      sc2ExePath: exePath || null,
      dryRun: true,
    });
    console.log(`  Dry-Run    : ok=${res.ok} | exitCode=${res.exitCode ?? '?'} | status=${res.status || 'error'}`);
    console.log(`  SC2 Slot   : ${res.slot ?? '?'} of 0-${(res.slotCount ?? 16) - 1} | codecs=${res.codecs || '?'} | key=${res.keyStatus || 'not read'}`);
    if (res.ok) {
      const sBit10 = decodeBit(res.shadowLo, 10);
      const pBit10 = decodeBit(res.primaryLo, 10);
      const apBit6 = decodeBit(res.authPrimaryLo, 6);
      const asBit6 = decodeBit(res.authShadowLo, 6);
      console.log(`  ModuleBase : ${res.moduleBase}`);
      console.log(`  Bit 10 (World Lock, want 0) : shadow=${sBit10} (${res.shadowLo}), primary=${pBit10} (${res.primaryLo})`);
      console.log(`  Bit  6 (Human Auth, want 1) : primary=${apBit6} (${res.authPrimaryLo}), shadow=${asBit6} (${res.authShadowLo})`);
    } else {
      console.log(`  Error      : ${res.error || res.reason || 'unknown'}`);
    }
    console.log('');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[unlock-diag] Fatal:', err.message || err);
    process.exit(1);
  });
}

module.exports = { findListenSc2Processes, decodeBit };
