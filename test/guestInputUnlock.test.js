'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  BUILD_PROFILES,
  WATCHDOG_INITIAL_DELAYS_MS,
  WATCHDOG_PERIODIC_INTERVAL_MS,
  WATCHDOG_TOTAL_DURATION_MS,
  getBuildProfile,
  verifySc2BinaryHash,
  buildHelperArgs,
  parseSmartAppControlRegOutput,
  probeGuestInputHelper,
  describeHelperFailure,
  unlockGuestNativeInput,
  GuestUnlockWatchdog,
  describeUnlockFailure,
  formatUnlockResultPayload,
  WATCHDOG_MAX_SAME_FAILURES,
} = require('../src/sc2/guestInputUnlock');
const { PythonRuntimeError } = require('../src/sc2/pythonRuntime');
const { LobbyHost } = require('../src/net/lobbyHost');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

test('getBuildProfile returns verified Base98745 profile and null for unknown builds', () => {
  const p = getBuildProfile(98745);
  assert.ok(p);
  assert.equal(p.slot, undefined); // SC2 picks one of 16 slots per Windows installation; none is "expected"
  assert.deepEqual([2, 5, 8, 11, 14].map((k) => p[`rvaSlotKey${k}`]),
    ['0x03B6F0C8', '0x03B6F0D8', '0x03B6F0E8', '0x03B6F0F8', '0x03B6F108']);
  assert.equal(p.rvaShadow, '0x0405604C');
  assert.equal(p.rvaPrimary, '0x03B6ECB0');
  // Approved by the user on 2026-12-26 for resuming replays. Any change needs a new approval.
  const { resumeViewerTurnBuffer, ...resume } = Object.fromEntries(Object.entries(p).slice(Object.keys(p).indexOf('rvaActiveRealtime')));
  assert.deepEqual(resume, {
    rvaActiveRealtime: '0x043C6AF1', offTurnTimer: '0x139E8', offReplayActive: '0x1374C', offTakeoverDone: '0x13754', // written
    offLoop: '0x82BD4', offLoopBudget: '0x136AC', offLoopUnits: '0x136A4', offReplayCheck13750: '0x13750', // only read
    offReplayCheck13758: '0x13758', offReplayCheck13764: '0x13764', offReplayCheck1376C: '0x1376C', offTakeoverLoop: '0x979E8',
    resumeLoopUnits: 182, resumeBulkTurnBuffer: -65536, resumeTurnMs: [65, 78, 91, 143], resumeApiState: 6,
  });
  assert.deepEqual(resumeViewerTurnBuffer, { 91: 1472 });
  assert.equal(getBuildProfile(12345), null);
  assert.equal(getBuildProfile(null), null);
});

test('buildHelperArgs passes only PID and build; RVAs come from profiles.json', () => {
  assert.deepEqual(buildHelperArgs({ pid: 4321, baseBuild: 98745, dryRun: true }), ['--pid', '4321', '--build', '98745', '--dry-run']);
  assert.deepEqual(buildHelperArgs({ pid: 4321, baseBuild: 98745 }), ['--pid', '4321', '--build', '98745']);
});

test('unlockGuestNativeInput cleanly skips unsupported builds without throwing', async () => {
  const res = await unlockGuestNativeInput({ pid: 999999, baseBuild: 11111, logPath: null });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.match(res.reason, /Unsupported SC2 baseBuild 11111/);
});

test('parseSmartAppControlRegOutput parses VerifiedAndReputablePolicyState DWORD values', () => {
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x1'), 'on');
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x2'), 'evaluation');
  assert.equal(parseSmartAppControlRegOutput('VerifiedAndReputablePolicyState    REG_DWORD    0x0'), 'off');
  assert.equal(parseSmartAppControlRegOutput('ERROR: The system was unable to find the specified registry key'), 'unknown');
});

test('probeGuestInputHelper allows only a verified runtime with a successful probe, and classifies failures', async () => {
  if (process.platform !== 'win32') return;
  const signature = { exists: true, signed: true, status: 'Valid', subject: 'O=Python Software Foundation', thumbprint: 'AB', timestamped: true };
  const ok = { ok: true, exitCode: 0, probe: true, stderr: '' };
  const probe = (sac, { runtime = async () => ({ pythonExe: 'fake', signature }), result = ok } = {}) => probeGuestInputHelper({
    querySac: async () => sac,
    ensureRuntime: runtime,
    runHelper: async (exe, command) => { assert.equal(command, 'probe'); return result; },
  });
  const check = (res, helperState) => {
    assert.equal(res.helperState, helperState);
    assert.equal(res.canRunHelper, helperState === 'ok');
    assert.equal(res.allowed, helperState === 'ok');
    assert.equal(res.blockedBySac, helperState === 'blocked_sac');
    assert.equal(res.checked, true);
  };

  for (const sac of ['on', 'off', 'unknown']) check(await probe(sac), 'ok');

  // Windows refused to start python.exe
  const r4551 = { ok: false, exitCode: 1, errorCode: 'UNKNOWN', errno: -4094, stderr: '', error: 'spawn UNKNOWN (Win32 error 4551)' };
  check(await probe('on', { result: r4551 }), 'blocked_sac');
  const eperm = await probe('unknown', { result: { ok: false, exitCode: 1, errorCode: 'EPERM', errno: -4048, stderr: '', error: 'spawn EPERM' } });
  check(eperm, 'blocked_sac');
  assert.equal(eperm.errorCode, 'EPERM');

  // Helper ran but failed
  check(await probe('off', { result: { ok: false, exitCode: 1, error: 'returned no result' } }), 'blocked_other');

  // SAC being on does not explain every failure, and SAC that is off or evaluating blocks nothing
  const timedOut = { ok: false, exitCode: 1, errorCode: null, stderr: '', error: "Helper 'probe' timed out after 10000 ms" };
  check(await probe('on', { result: timedOut }), 'blocked_other');
  check(await probe('off', { result: r4551 }), 'blocked_other');
  check(await probe('evaluation', { result: r4551 }), 'blocked_other');

  // python.exe started, but SAC blocked _ctypes.pyd (the end of this message is translated by Windows)
  const dll = { ok: false, exitCode: 1, stderr: '', error: 'ImportError: DLL load failed while importing _ctypes: ...' };
  check(await probe('on', { result: dll }), 'blocked_sac');
  check(await probe('off', { result: dll }), 'blocked_other');

  // Missing or untrusted Python is not a SAC block, even with SAC on
  const missing = await probe('on', { runtime: async () => { throw new PythonRuntimeError('download failed'); } });
  check(missing, 'blocked_other');
  assert.match(missing.error, /download failed/);
  assert.equal(missing.signature.signed, false);

  // A runtime without a valid signature is never used
  check(await probe('off', { runtime: async () => ({ pythonExe: 'fake', signature: { ...signature, signed: false } }) }), 'blocked_other');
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
      lobbyPort: PORT,
      baseGamePort: PORT + 100,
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
      ensureRuntime: async () => { helperCalled = true; return { pythonExe: 'fake.exe' }; },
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
      ensureRuntime: async () => ({ pythonExe: 'C:\\fake\\python.exe' }),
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
    if (step === 1) return { ok: false, exitCode: 2, status: 'failed', error: 'Slot table is empty' };
    // Call 2 (+1s): not unlocked yet -> real unlock at once, no dry-run
    if (step === 2) return { ok: true, exitCode: 0, status: 'unlocked', slot: 6, bytesWritten: 16 };
    // Call 3 (+3s dry-run): already_unlocked -> no extra real unlock
    if (step === 3) return { ok: true, exitCode: 0, status: 'already_unlocked', slot: 6, bytesWritten: 0 };
    // Call 4 (+10s dry-run): SC2 re-locked Bit 10! -> verified_locked -> triggers real unlock (Call 5)
    if (step === 4) return { ok: true, exitCode: 0, status: 'verified_locked', slot: 6, bytesWritten: 0 };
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

  // Fire +1s -> real unlock succeeds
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
  assert.deepEqual(calls.map((c) => c.dryRun), [false, false, true, true, false]);

  // Stopping watchdog cancels remaining timers cleanly
  wd.stop();
  assert.equal(cleared.length, 16);
});

/** Runs a whole watchdog schedule against `unlock(callNumber, dryRun)`. */
async function runWatchdog(unlock) {
  const timers = new Map();
  const calls = [];
  const results = [];
  let id = 0;
  const wd = new GuestUnlockWatchdog({
    pid: 1,
    baseBuild: 98745,
    unlockFn: async ({ dryRun }) => { calls.push(dryRun); return unlock(calls.length, dryRun); },
    onResult: (payload) => results.push(payload),
    setTimeoutFn: (fn) => { timers.set(++id, fn); return id; },
    clearTimeoutFn: (t) => timers.delete(t),
  });
  await wd.start();
  while (timers.size) {
    const [t, fn] = timers.entries().next().value;
    timers.delete(t);
    await fn();
  }
  return { wd, calls, results };
}

test('GuestUnlockWatchdog stops at once on a slot SC2 does not have', async () => {
  const { wd, calls, results } = await runWatchdog(() => ({ ok: false, exitCode: 2, status: 'unsupported_slot', slot: 16, error: 'Unsupported slot 16' }));
  assert.deepEqual(calls, [false]);
  assert.equal(results[0].final, true);
  assert.equal(wd.stopped, true);
});

test('GuestUnlockWatchdog gives up on a repeated identical code 2/3 failure, without dry-runs', async () => {
  for (const exitCode of [2, 3]) {
    const { calls, results } = await runWatchdog(() => ({ ok: false, exitCode, slot: 5, keyStatus: 'ok', error: 'same' }));
    assert.deepEqual(calls, Array(WATCHDOG_MAX_SAME_FAILURES).fill(false));
    assert.deepEqual(results.map((r) => Boolean(r.final)), [false, false, false, true]);
  }
});

test('GuestUnlockWatchdog keeps trying when the failure changes or may pass', async () => {
  const changing = await runWatchdog((n) => ({ ok: false, exitCode: 3, error: `flags ${n}` }));
  const win32 = await runWatchdog(() => ({ ok: false, exitCode: 5, error: 'OpenProcess failed' }));
  for (const { calls } of [changing, win32]) assert.deepEqual(calls, Array(20).fill(false));
});

test('describeUnlockFailure names the detected slot, the key status and the end of retries', () => {
  const raw = { ok: false, exitCode: 3, slot: 5, keyStatus: 'ok', error: 'Bit-10 mismatch' };
  const payload = formatUnlockResultPayload(raw);
  assert.equal(describeUnlockFailure(payload), 'Guest native input unlock failed (code 3): Bit-10 mismatch [slot 5, key ok]');
  assert.match(describeUnlockFailure({ ...payload, final: true }), /No more automatic retries/);
  assert.doesNotMatch(describeUnlockFailure(formatUnlockResultPayload({ ok: false, exitCode: 5, error: 'x' })), /slot/);
});

test('LobbyHost tracks unlock_result state transitions (pending -> failed -> applied) and enforces Ready launch gating', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-ready-gate-'));
  const fakeMap = path.join(tmpDir, 'GateMap.SC2Map');
  fs.writeFileSync(fakeMap, Buffer.from('MAPDATA'));

  const host = new LobbyHost({
    name: 'Ready Gate Test',
    hostName: 'HostA',
    hostIp: '127.0.0.1',
    lobbyPort: PORT + 200,
    baseGamePort: PORT + 300,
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

test('Auto-Swap messages blame Smart App Control only for a SAC block, and name the real reason otherwise', () => {
  const blocked = (helperState, error, sacState = 'on') => ({ canRunHelper: false, checked: true, helperState, sacState, error });
  // Player 1 is the lobby host with a working helper; the joining peer's helper is blocked.
  const swapWith = (hello) => {
    const host = new LobbyHost({ name: 'T', hostName: 'Alice', hostIp: '127.0.0.1', hostHelperStatus: { canRunHelper: true, helperState: 'ok', checked: true } });
    const ws = new EventEmitter();
    ws.send = () => {};
    host._handleWsConnection(ws);
    ws.emit('message', JSON.stringify({ type: 'hello', name: 'Bob', ...hello }));
    return { host, ws, state: host.getState(), chat: () => host.chat.map((c) => c.text).filter((x) => /Auto-Swap/.test(x)) };
  };

  const sac = swapWith({ guestHelperStatus: blocked('blocked_sac', 'spawn UNKNOWN') });
  assert.equal(sac.state.autoSwapped, true);
  assert.equal(sac.state.swapReason, 'sac_auto_swap');
  assert.match(sac.state.swapCause, /Smart App Control blocked .*Bob's PC/);
  assert.match(sac.chat()[0], /Smart App Control/);

  // SAC is on for all of these, but it is not the cause
  for (const [error, reason] of [
    ['Portable Python 3.14.11: download failed (The operation was aborted due to timeout). Connect to the internet', /download failed/],
    ['Portable Python 3.14.11: SHA-256 mismatch: python.exe. Delete data', /SHA-256 check/],
    ['Portable Python 3.14.11: signature check failed: python.exe (NotSigned, no signer).', /signature check/],
    ['Unsupported SC2 baseBuild 11111', /build is not supported/],
    ["Helper 'probe' timed out after 10000 ms", /timed out/],
    ['spawn C:\\Users\\bob\\python.exe ENOENT', /failed its startup check/],
  ]) {
    const { state, chat } = swapWith({ guestHelperStatus: blocked('blocked_other', error) });
    assert.equal(state.autoSwapped, true);
    assert.equal(state.sc2MatchGuestPeerId, 'host');
    assert.equal(state.swapReason, 'helper_auto_swap');
    assert.match(state.swapCause, reason);
    assert.match(chat()[0], reason);
    assert.doesNotMatch(state.swapCause + chat().join(), /Smart App Control|Users/);
  }

  // Older peers send only a flag, which says nothing about the cause
  const legacy = swapWith({ guestUnlockBlocked: true });
  assert.equal(legacy.state.swapReason, 'helper_auto_swap');

  // A late probe result updates the reason
  const late = swapWith({ guestHelperStatus: { helperState: 'probing', checked: false } });
  assert.equal(late.state.autoSwapped, false);
  late.ws.emit('message', JSON.stringify({ type: 'unlock_status', guestHelperStatus: blocked('blocked_other', 'download failed (HTTP 503)') }));
  assert.match(late.host.getState().swapCause, /download failed/);
  assert.match(late.chat()[0], /download failed/);

  assert.equal(describeHelperFailure(null), 'it failed its startup check');
});
