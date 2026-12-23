'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BUILD_PROFILES,
  getBuildProfile,
  buildHelperArgs,
  ensureHelperExe,
  getHelperSignatureStatus,
  probeGuestInputHelper,
  unlockGuestNativeInput,
} = require('../src/sc2/guestInputUnlock');

test('getBuildProfile returns verified Base98745 profile and null for unknown builds', () => {
  const p = getBuildProfile(98745);
  assert.ok(p);
  assert.equal(p.slot, 6);
  assert.equal(p.rvaShadow, '0x0405604C');
  assert.equal(p.rvaPrimary, '0x03B6ECB0');
  assert.equal(getBuildProfile(12345), null);
  assert.equal(getBuildProfile(null), null);
});

test('buildHelperArgs formats expected CLI flags for GuestInputUnlock.exe', () => {
  const profile = BUILD_PROFILES[98745];
  const args = buildHelperArgs({ pid: 4321, profile, dryRun: true });
  assert.deepEqual(args, [
    '--pid', '4321',
    '--rva-switch', '0x03B6E648',
    '--rva-table', '0x03A8A2E0',
    '--rva-shadow', '0x0405604C',
    '--rva-primary', '0x03B6ECB0',
    '--rva-auth-primary', '0x03B6ECBC',
    '--rva-auth-shadow', '0x04056048',
    '--slot', '6',
    '--dry-run',
  ]);
});

test('unlockGuestNativeInput cleanly skips unsupported builds without throwing', async () => {
  const res = await unlockGuestNativeInput({ pid: 999999, baseBuild: 11111 });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.match(res.reason, /Unsupported SC2 baseBuild 11111/);
});

test('ensureHelperExe preserves an existing pre-built/signed exe without overwriting it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-helper-test-'));
  const fakeExe = path.join(tmpDir, 'GuestInputUnlock.exe');
  const sentinel = Buffer.from('SIGNED_EXE_SENTINEL_BYTES');
  fs.writeFileSync(fakeExe, sentinel);
  try {
    const resolved = await ensureHelperExe({ exePath: fakeExe, cscPath: 'Z:\\nonexistent\\csc.exe' });
    assert.equal(resolved, fakeExe);
    assert.deepEqual(fs.readFileSync(fakeExe), sentinel);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getHelperSignatureStatus reports Missing for nonexistent path and structured status for helper exe', async () => {
  const missing = await getHelperSignatureStatus(path.join(os.tmpdir(), 'definitely-missing-helper.exe'));
  assert.equal(missing.exists, false);
  assert.equal(missing.signed, false);
  assert.equal(missing.status, 'Missing');

  const sig = await getHelperSignatureStatus();
  assert.equal(sig.exists, true);
  assert.equal(typeof sig.signed, 'boolean');
  assert.equal(typeof sig.status, 'string');
  assert.equal(typeof sig.timestamped, 'boolean');
});

test('probeGuestInputHelper returns structured execution and Authenticode signature status', async () => {
  const res = await probeGuestInputHelper();
  assert.equal(typeof res.allowed, 'boolean');
  if (process.platform === 'win32') {
    assert.ok(res.signature);
    assert.equal(res.signature.exists, true);
    assert.equal(typeof res.signature.signed, 'boolean');
    assert.equal(typeof res.signature.status, 'string');
  }
});
