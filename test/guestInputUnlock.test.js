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
  parseSmartAppControlRegOutput,
  probeGuestInputHelper,
  unlockGuestNativeInput,
} = require('../src/sc2/guestInputUnlock');
const { LobbyHost } = require('../src/net/lobbyHost');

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

test('ensureHelperExe preserves a valid Authenticode-signed exe even when .cs is newer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-helper-test-'));
  const fakeExe = path.join(tmpDir, 'GuestInputUnlock.exe');
  const fakeCs = path.join(tmpDir, 'GuestInputUnlock.cs');
  const sentinel = Buffer.from('SIGNED_EXE_SENTINEL_BYTES');
  fs.writeFileSync(fakeExe, sentinel);
  fs.writeFileSync(fakeCs, 'class Dummy { static void Main() {} }');
  // Make .cs newer than .exe
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(fakeCs, future, future);
  try {
    const resolved = await ensureHelperExe({
      exePath: fakeExe,
      csPath: fakeCs,
      cscPath: 'Z:\\nonexistent\\csc.exe',
      getSig: async () => ({ exists: true, signed: true, status: 'Valid', subject: 'CN=SignPath', thumbprint: 'ABC', timestamped: true }),
    });
    assert.equal(resolved, fakeExe);
    assert.deepEqual(fs.readFileSync(fakeExe), sentinel);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ensureHelperExe auto-rebuilds an unsigned exe when .cs is newer', async () => {
  if (process.platform !== 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-rebuild-test-'));
  const fakeExe = path.join(tmpDir, 'GuestInputUnlock.exe');
  const fakeCs = path.join(tmpDir, 'GuestInputUnlock.cs');
  fs.writeFileSync(fakeExe, Buffer.from('STALE_UNSIGNED_EXE'));
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(fakeExe, past, past);
  fs.writeFileSync(fakeCs, 'using System; class P { static int Main() { Console.WriteLine("{\\"ok\\":true}"); return 0; } }');
  try {
    const resolved = await ensureHelperExe({
      exePath: fakeExe,
      csPath: fakeCs,
      getSig: async () => ({ exists: true, signed: false, status: 'NotSigned', subject: null, thumbprint: null, timestamped: false }),
    });
    assert.equal(resolved, fakeExe);
    const bytes = fs.readFileSync(fakeExe);
    // Recompiled PE starts with MZ header (0x4D 0x5A)
    assert.equal(bytes[0], 0x4d);
    assert.equal(bytes[1], 0x5a);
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
  assert.equal(typeof res.canRunHelper, 'boolean');
  assert.equal(typeof res.sacState, 'string');
  if (process.platform === 'win32') {
    assert.ok(res.signature);
    assert.equal(res.signature.exists, true);
    assert.equal(typeof res.signature.signed, 'boolean');
    assert.equal(typeof res.signature.status, 'string');
  }
});

test('parseSmartAppControlRegOutput parses VerifiedAndReputablePolicyState DWORD values', () => {
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x1'), 'on');
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x2'), 'evaluation');
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x0'), 'off');
  assert.equal(parseSmartAppControlRegOutput('ERROR: The system was unable to find the specified registry key'), 'unknown');
});

test('probeGuestInputHelper fails closed on Win32 4551, EPERM, non-JSON output, and unsigned under SAC ON', async () => {
  const fakeEnsure = async () => 'C:\\fake\\GuestInputUnlock.exe';
  const unsignedSig = async () => ({ exists: true, signed: false, status: 'NotSigned', subject: null, thumbprint: null, timestamped: false });

  // 1. Win32 Error 4551 (Application Control policy blocked this file)
  const r4551 = await probeGuestInputHelper({
    querySac: async () => 'on',
    ensureExe: fakeEnsure,
    getSig: unsignedSig,
    runProbe: async () => ({ ok: false, exitCode: 1, errorCode: 'UNKNOWN', errno: -4094, stderr: '', error: 'spawn UNKNOWN (Win32 error 4551)' }),
  });
  assert.equal(r4551.canRunHelper, false);
  assert.equal(r4551.allowed, false);
  assert.equal(r4551.blockedBySac, true);
  assert.equal(r4551.helperState, 'blocked_sac');
  assert.equal(r4551.sacState, 'on');

  // 2. EPERM spawn failure even if registry is unknown
  const rEperm = await probeGuestInputHelper({
    querySac: async () => 'unknown',
    ensureExe: fakeEnsure,
    getSig: unsignedSig,
    runProbe: async () => ({ ok: false, exitCode: 1, errorCode: 'EPERM', errno: -4048, stderr: '', error: 'spawn EPERM' }),
  });
  assert.equal(rEperm.canRunHelper, false);
  assert.equal(rEperm.blockedBySac, true);
  assert.equal(rEperm.helperState, 'blocked_sac');
  assert.equal(rEperm.errorCode, 'EPERM');

  // 3. Non-JSON / non-zero output fails closed
  const rBadOut = await probeGuestInputHelper({
    querySac: async () => 'off',
    ensureExe: fakeEnsure,
    getSig: unsignedSig,
    runProbe: async () => ({ ok: false, exitCode: 1, errorCode: null, errno: null, stderr: 'bad', error: 'GuestInputUnlock.exe returned no valid JSON output' }),
  });
  assert.equal(rBadOut.canRunHelper, false);
  assert.equal(rBadOut.blockedBySac, false);
  assert.equal(rBadOut.helperState, 'blocked_other');

  // 4. VerifiedAndReputablePolicyState = 1 (SAC ON) + unsigned helper fails closed even if probe mock returned ok
  const rSacUnsigned = await probeGuestInputHelper({
    querySac: async () => 'on',
    ensureExe: fakeEnsure,
    getSig: unsignedSig,
    runProbe: async () => ({ ok: true, exitCode: 0, probe: true, stderr: '' }),
  });
  assert.equal(rSacUnsigned.canRunHelper, false);
  assert.equal(rSacUnsigned.blockedBySac, true);
  assert.equal(rSacUnsigned.helperState, 'blocked_sac');

  // 5. SAC ON with no pre-bundled exe (compile/ensure throws) still fails closed cleanly
  const rSacMissing = await probeGuestInputHelper({
    querySac: async () => 'on',
    ensureExe: async () => { throw new Error('Failed to compile GuestInputUnlock.exe: access denied'); },
    getSig: unsignedSig,
    runProbe: async () => ({ ok: false, exitCode: 1 }),
  });
  assert.equal(rSacMissing.canRunHelper, false);
  assert.equal(rSacMissing.blockedBySac, true);
  assert.equal(rSacMissing.helperState, 'blocked_sac');
});

test('LobbyHost computes sc2MatchHostPeerId cleanly across all 4 SAC & slot-swap combinations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-swap-'));
  const fakeMap = path.join(tmpDir, 'Arena.SC2Map');
  fs.writeFileSync(fakeMap, Buffer.from('MAP'));

  const makeHost = (hostHelperStatus) =>
    new LobbyHost({
      name: 'Swap Matrix Test',
      hostName: 'LobbyHost',
      hostIp: '127.0.0.1',
      lobbyPort: 7880,
      baseGamePort: 5870,
      map: { name: 'Arena', fileName: 'Arena.SC2Map', relativePath: 'Arena.SC2Map', fullPath: fakeMap, size: 3 },
      maxPlayers: 2,
      hostHelperStatus,
    });

  const joinGuest = async (port, name, guestHelperStatus) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const msgs = [];
    const welcome = await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', name, race: 'Protoss', hasMap: true, guestHelperStatus }));
      });
      ws.addEventListener('message', (ev) => {
        const m = JSON.parse(ev.data);
        msgs.push(m);
        if (m.type === 'welcome') resolve(m);
      });
      ws.addEventListener('error', reject);
    });
    return { ws, peerId: welcome.peerId, msgs };
  };

  try {
    // Case 1: Host OK, Guest SAC Blocked -> Guest is SC2 Match Host (auto-swap)
    {
      const host = makeHost({ canRunHelper: true, helperState: 'ok', checked: true });
      const port = await host.start();
      const g = await joinGuest(port, 'SacGuest', { canRunHelper: false, blockedBySac: true, helperState: 'blocked_sac', checked: true });
      try {
        const st = host.getState();
        assert.equal(st.sc2MatchHostPeerId, g.peerId);
        assert.equal(st.sc2MatchGuestPeerId, 'host');
        assert.equal(st.swapSc2Host, true);
        assert.equal(st.autoSwapped, true);
        assert.equal(st.swapReason, 'sac_auto_swap');
        assert.equal(st.bothUnlockBlocked, false);

        const lp = host.prepareLaunch();
        assert.equal(lp.swapSc2Host, true);
        assert.equal(lp.sc2MatchHostPeerId, g.peerId);
        await new Promise((r) => setTimeout(r, 60));
        const prep = g.msgs.find((m) => m.type === 'launch_prepare');
        assert.equal(prep.sc2Role, 'host');
      } finally {
        g.ws.close();
        host.close();
      }
    }

    // Case 2: Host SAC Blocked, Guest OK -> Host stays SC2 Match Host (no swap)
    {
      const host = makeHost({ canRunHelper: false, blockedBySac: true, helperState: 'blocked_sac', checked: true });
      const port = await host.start();
      const g = await joinGuest(port, 'OkGuest', { canRunHelper: true, helperState: 'ok', checked: true });
      try {
        const st = host.getState();
        assert.equal(st.sc2MatchHostPeerId, 'host');
        assert.equal(st.sc2MatchGuestPeerId, g.peerId);
        assert.equal(st.swapSc2Host, false);
        assert.equal(st.bothUnlockBlocked, false);

        const lp = host.prepareLaunch();
        assert.equal(lp.swapSc2Host, false);
        await new Promise((r) => setTimeout(r, 60));
        const prep = g.msgs.find((m) => m.type === 'launch_prepare');
        assert.equal(prep.sc2Role, 'guest');
      } finally {
        g.ws.close();
        host.close();
      }
    }

    // Case 3: Host OK, Guest OK, manually move Guest P2 -> P1 -> Guest becomes SC2 Match Host!
    {
      const host = makeHost({ canRunHelper: true, helperState: 'ok', checked: true });
      const port = await host.start();
      const g = await joinGuest(port, 'MovedGuest', { canRunHelper: true, helperState: 'ok', checked: true });
      try {
        host.assignPeerRole('host', g.peerId, 'player:0');
        const st = host.getState();
        assert.equal(st.slots[0].peerId, g.peerId);
        assert.equal(st.slots[1].peerId, 'host');
        assert.equal(st.sc2MatchHostPeerId, g.peerId);
        assert.equal(st.sc2MatchGuestPeerId, 'host');
        assert.equal(st.swapSc2Host, true);
        assert.equal(st.swapReason, 'slot1_assignment');

        const lp = host.prepareLaunch();
        assert.equal(lp.swapSc2Host, true);
        await new Promise((r) => setTimeout(r, 60));
        const prep = g.msgs.find((m) => m.type === 'launch_prepare');
        assert.equal(prep.sc2Role, 'host');
      } finally {
        g.ws.close();
        host.close();
      }
    }

    // Case 4: Both SAC Blocked -> bothUnlockBlocked = true
    {
      const host = makeHost({ canRunHelper: false, blockedBySac: true, helperState: 'blocked_sac', checked: true });
      const port = await host.start();
      const g = await joinGuest(port, 'SacGuest2', { canRunHelper: false, blockedBySac: true, helperState: 'blocked_sac', checked: true });
      try {
        const st = host.getState();
        assert.equal(st.bothUnlockBlocked, true);
        assert.equal(st.swapReason, 'both_blocked');
      } finally {
        g.ws.close();
        host.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
