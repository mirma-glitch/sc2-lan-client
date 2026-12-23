'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BUILD_PROFILES,
  WATCHDOG_INITIAL_DELAYS_MS,
  WATCHDOG_PERIODIC_INTERVAL_MS,
  WATCHDOG_TOTAL_DURATION_MS,
  getBuildProfile,
  verifySc2BinaryHash,
  buildHelperArgs,
  ensureHelperExe,
  getHelperSignatureStatus,
  parseSmartAppControlRegOutput,
  probeGuestInputHelper,
  unlockGuestNativeInput,
  GuestUnlockWatchdog,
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

        g.ws.send(JSON.stringify({ type: 'set_ready', ready: true }));
        await new Promise((r) => setTimeout(r, 40));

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

        g.ws.send(JSON.stringify({ type: 'set_ready', ready: true }));
        await new Promise((r) => setTimeout(r, 40));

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

        // Slot swap resets ready states on both players; both must ready up before launch
        assert.equal(st.slots[0].ready, false);
        assert.equal(st.slots[1].ready, false);
        host.updateHostSlot({ ready: true });
        g.ws.send(JSON.stringify({ type: 'set_ready', ready: true }));
        await new Promise((r) => setTimeout(r, 40));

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

test('BUILD_PROFILES[98745] pins SHA-256 and rejects hash_mismatch with expected and actual hashes', async () => {
  const profile = getBuildProfile(98745);
  assert.equal(profile.sha256, '2400f6a90e082320238c01c9f812649366b6597ea528cd4c79372eade5fd5aa8');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-hash-'));
  const fakeSc2 = path.join(tmpDir, 'SC2_x64.exe');
  const logPath = path.join(tmpDir, 'guest-unlock.log');
  fs.writeFileSync(fakeSc2, Buffer.from('WRONG_BINARY_CONTENTS'));

  try {
    const check = verifySc2BinaryHash({ sc2ExePath: fakeSc2, profile });
    assert.equal(check.ok, false);
    assert.equal(check.status, 'hash_mismatch');
    assert.equal(check.expectedSha256, profile.sha256);
    assert.ok(check.actualSha256 && check.actualSha256 !== profile.sha256);

    let helperCalled = false;
    const res = await unlockGuestNativeInput({
      pid: 1234,
      baseBuild: 98745,
      sc2ExePath: fakeSc2,
      logPath,
      ensureExe: async () => { helperCalled = true; return 'fake.exe'; },
      runHelper: async () => { helperCalled = true; return { ok: true }; },
    });
    assert.equal(helperCalled, false, 'Must refuse to invoke helper on hash_mismatch');
    assert.equal(res.ok, false);
    assert.equal(res.status, 'hash_mismatch');
    assert.equal(res.expectedSha256, profile.sha256);
    assert.equal(res.actualSha256, check.actualSha256);

    // Verify NDJSON log line was written
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.pid, 1234);
    assert.equal(entry.baseBuild, 98745);
    assert.equal(entry.parsedJson.status, 'hash_mismatch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unlockGuestNativeInput logs every helper invocation as NDJSON to guest-unlock.log', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-ndjson-'));
  const logPath = path.join(tmpDir, 'data', 'guest-unlock.log');
  try {
    const res = await unlockGuestNativeInput({
      pid: 5555,
      baseBuild: 98745,
      sc2ExePath: 'C:\\fake\\SC2_x64.exe',
      logPath,
      computeHash: () => BUILD_PROFILES[98745].sha256,
      ensureExe: async () => 'C:\\fake\\GuestInputUnlock.exe',
      runHelper: async () => ({
        ok: true,
        exitCode: 0,
        status: 'unlocked',
        slot: 6,
        bytesWritten: 16,
        stderr: '',
        elapsedMs: 37,
        parsedJson: { ok: true, status: 'unlocked', slot: 6, bytesWritten: 16 },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.bytesWritten, 16);

    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.pid, 5555);
    assert.equal(rec.baseBuild, 98745);
    assert.equal(rec.exitCode, 0);
    assert.equal(rec.elapsedMs, 37);
    assert.ok(Array.isArray(rec.args) && rec.args.includes('--pid'));
    assert.equal(rec.parsedJson.status, 'unlocked');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GuestUnlockWatchdog schedules +1s/+3s/+10s/+30s and every 10s for 3m, heals verified_locked & init code 2/3', async () => {
  assert.deepEqual(WATCHDOG_INITIAL_DELAYS_MS, [1000, 3000, 10000, 30000]);
  assert.equal(WATCHDOG_PERIODIC_INTERVAL_MS, 10000);
  assert.equal(WATCHDOG_TOTAL_DURATION_MS, 180000);

  const scheduled = [];
  const cleared = [];
  let nextId = 1;
  const fakeSetTimeout = (fn, delay) => {
    const id = nextId++;
    scheduled.push({ id, delay, fn });
    return id;
  };
  const fakeClearTimeout = (id) => cleared.push(id);

  const calls = [];
  const results = [];
  let step = 0;
  const fakeUnlock = async ({ dryRun }) => {
    calls.push({ dryRun });
    step += 1;
    // Call 1 (initial): SC2 init not ready -> code 2 failure
    if (step === 1) return { ok: false, exitCode: 2, status: 'failed', error: 'Slot mismatch' };
    // Call 2 (+1s dry-run): verified_locked -> triggers real unlock (Call 3)
    if (step === 2) return { ok: true, exitCode: 0, status: 'verified_locked', slot: 6, bytesWritten: 0 };
    if (step === 3) return { ok: true, exitCode: 0, status: 'unlocked', slot: 6, bytesWritten: 16 };
    // Call 4 (+3s dry-run): already_unlocked -> no extra real unlock
    if (step === 4) return { ok: true, exitCode: 0, status: 'already_unlocked', slot: 6, bytesWritten: 0 };
    // Call 5 (+10s dry-run): SC2 re-locked Bit 10! -> verified_locked -> triggers real unlock (Call 6)
    if (step === 5) return { ok: true, exitCode: 0, status: 'verified_locked', slot: 6, bytesWritten: 0 };
    return { ok: true, exitCode: 0, status: 'unlocked', slot: 6, bytesWritten: 16 };
  };

  const wd = new GuestUnlockWatchdog({
    pid: 9001,
    baseBuild: 98745,
    unlockFn: fakeUnlock,
    onResult: (payload) => results.push(payload),
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
  });

  await wd.start();
  // Verify exact schedule: [1000, 3000, 10000, 30000, 40000, 50000, ..., 180000] (4 + 15 = 19 timers)
  assert.equal(scheduled.length, 19);
  assert.deepEqual(scheduled.slice(0, 6).map((s) => s.delay), [1000, 3000, 10000, 30000, 40000, 50000]);
  assert.equal(scheduled[scheduled.length - 1].delay, 180000);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].exitCode, 2);

  // Fire +1s -> dry-run sees verified_locked -> real unlock succeeds
  await scheduled[0].fn();
  assert.equal(results.length, 2);
  assert.equal(results[1].ok, true);
  assert.equal(results[1].status, 'unlocked');

  // Fire +3s -> dry-run sees already_unlocked -> no real unlock triggered
  await scheduled[1].fn();
  assert.equal(results.length, 2);

  // Fire +10s -> dry-run sees verified_locked (re-locked!) -> real unlock heals it
  await scheduled[2].fn();
  assert.equal(results.length, 3);
  assert.equal(results[2].ok, true);

  // Stopping watchdog cancels remaining timers cleanly
  wd.stop();
  assert.equal(cleared.length, 16);
});

test('LobbyHost tracks unlock_result state transitions (pending -> failed -> applied) and enforces Ready launch gating', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-ready-gate-'));
  const fakeMap = path.join(tmpDir, 'GateMap.SC2Map');
  fs.writeFileSync(fakeMap, Buffer.from('MAPDATA'));

  const host = new LobbyHost({
    name: 'Ready Gate Test',
    hostName: 'HostA',
    hostIp: '127.0.0.1',
    lobbyPort: 7895,
    baseGamePort: 5890,
    map: { name: 'GateMap', fileName: 'GateMap.SC2Map', relativePath: 'GateMap.SC2Map', fullPath: fakeMap, size: 7 },
    maxPlayers: 2,
    hostHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true },
  });

  const port = await host.start();
  let wsGuest = null;
  try {
    wsGuest = new WebSocket(`ws://127.0.0.1:${port}`);
    const welcome = await new Promise((resolve, reject) => {
      wsGuest.addEventListener('open', () => {
        wsGuest.send(JSON.stringify({
          type: 'hello',
          name: 'Family',
          race: 'Protoss',
          hasMap: false,
          guestHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true },
        }));
      });
      wsGuest.addEventListener('message', (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'welcome') resolve(m);
      });
      wsGuest.addEventListener('error', reject);
    });

    // 1. Blocked while map not synced
    assert.throws(() => host.prepareLaunch(), /Waiting for Family to sync map/);
    wsGuest.send(JSON.stringify({ type: 'map_synced' }));
    await new Promise((r) => setTimeout(r, 40));

    // 2. Blocked while Family not Ready
    assert.equal(host.getState().launchReadiness.canLaunch, false);
    assert.equal(host.getState().launchReadiness.blocker, 'Waiting for Family to click Ready');
    assert.throws(() => host.prepareLaunch(), /Waiting for Family to click Ready/);

    // 3. Family toggles ready via toggle_ready
    wsGuest.send(JSON.stringify({ type: 'toggle_ready' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.slots[1].ready, true);
    assert.equal(host.getState().launchReadiness.canLaunch, true);

    // 4. Changing race resets ready = false
    wsGuest.send(JSON.stringify({ type: 'set_race', race: 'Terran' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.slots[1].ready, false);
    assert.equal(host.slots[0].ready, false);

    // 5. Swapping P1 <-> P2 resets ready = false and still resolves Ready cleanly via peerId
    host.assignPeerRole('host', welcome.peerId, 'player:0');
    assert.equal(host.slots[0].peerId, welcome.peerId);
    assert.equal(host.slots[1].peerId, 'host');
    wsGuest.send(JSON.stringify({ type: 'player_ready', ready: true }));
    host.updateHostSlot({ ready: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.slots[0].ready, true);
    assert.equal(host.slots[1].ready, true);
    assert.equal(host.getState().launchReadiness.canLaunch, true);

    // 6. Swap back so Family is SC2 Guest, ready both, launch -> pending -> failed -> applied
    host.assignPeerRole('host', 'host', 'player:0');
    host.updateHostSlot({ ready: true });
    wsGuest.send(JSON.stringify({ type: 'set_ready', ready: true }));
    await new Promise((r) => setTimeout(r, 40));

    host.prepareLaunch();
    assert.equal(host.slots[1].lastUnlockResult.status, 'pending');

    wsGuest.send(JSON.stringify({ type: 'unlock_result', ok: false, status: 'failed', exitCode: 3, error: 'Bit mismatch' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.slots[1].lastUnlockResult.ok, false);
    assert.equal(host.slots[1].lastUnlockResult.exitCode, 3);

    wsGuest.send(JSON.stringify({ type: 'unlock_result', ok: true, status: 'unlocked', exitCode: 0, slot: 6, bytesWritten: 16 }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.slots[1].lastUnlockResult.ok, true);
    assert.equal(host.slots[1].lastUnlockResult.bytesWritten, 16);
  } finally {
    try { wsGuest?.close(); } catch {}
    host.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
