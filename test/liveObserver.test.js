'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  Status,
  encodeVarint,
  parseFields,
  encodeRequest,
  decodeResponse,
} = require('../src/proto/sc2proto');
const { LobbyHost } = require('../src/net/lobbyHost');
const { buildBroadcastTelemetry, computeBorderlessRect } = require('../src/sc2/casterTelemetry');
const {
  evaluateInitialGotvBuffer,
  buildObserverLaunchArgs,
  evaluateGotvBufferPolicy,
  shouldPollObserverRaw,
} = require('../src/sc2/launcher');

test('sc2proto encodes ActionObserverCameraMove (field 21) and buildBroadcastTelemetry summarizes P1/P2', () => {
  const buf = encodeRequest({ obsAction: { actions: [{ cameraMove: { x: 64.5, y: 42.25 } }] } }, 77);
  const outer = parseFields(buf);
  assert.equal(outer.find((f) => f.fieldNumber === 97)?.value, 77);
  const actField = outer.find((f) => f.fieldNumber === 21);
  assert.ok(actField, 'Expected Request field 21 (obs_action)');
  const actions = parseFields(actField.value);
  const obsAct = parseFields(actions.find((f) => f.fieldNumber === 1).value);
  const camMove = parseFields(obsAct.find((f) => f.fieldNumber === 2).value);
  const pt = parseFields(camMove.find((f) => f.fieldNumber === 1).value);
  assert.equal(pt.find((f) => f.fieldNumber === 1).value.readFloatLE(0), 64.5);
  assert.equal(pt.find((f) => f.fieldNumber === 2).value.readFloatLE(0), 42.25);

  const telem = buildBroadcastTelemetry({
    gameLoop: 2240,
    mapName: 'Acropolis LE',
    playerMeta: [
      { playerId: 1, playerName: 'Maru', raceActual: 'Terran' },
      { playerId: 2, playerName: 'Serral', raceActual: 'Zerg' },
    ],
    rawData: {
      camera: { x: 50, y: 60 },
      units: [
        { owner: 1, unitType: 45, buildProgress: 1, orders: [] }, // SCV
        { owner: 1, unitType: 45, buildProgress: 1, orders: [] }, // SCV
        { owner: 1, unitType: 18, buildProgress: 1, orders: [] }, // CC
        { owner: 1, unitType: 48, buildProgress: 1, orders: [] }, // Marine
        { owner: 1, unitType: 21, buildProgress: 0.5, orders: [] }, // Barracks building
        { owner: 2, unitType: 104, buildProgress: 1, orders: [] }, // Drone
        { owner: 2, unitType: 86, buildProgress: 1, orders: [] }, // Hatchery
        { owner: 2, unitType: 110, buildProgress: 1, orders: [] }, // Roach (2 supply)
      ],
    },
  });

  assert.equal(telem.timeStr, '01:40');
  assert.equal(telem.players[0].name, 'Maru');
  assert.equal(telem.players[0].workers, 2);
  assert.equal(telem.players[0].bases, 1);
  assert.equal(telem.players[0].armySupply, 1);
  assert.equal(telem.players[0].production.length, 1);
  assert.equal(telem.players[0].production[0].name, 'Barracks');
  assert.equal(telem.players[0].production[0].progress, 50);

  assert.equal(telem.players[1].name, 'Serral');
  assert.equal(telem.players[1].workers, 1);
  assert.equal(telem.players[1].armySupply, 2);
});

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', (e) => reject(e), { once: true });
  });
}

function waitForMsg(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    const onMsg = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(msg);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

test('sc2proto encodes RequestStartReplay (field 4), RequestStep (field 12), and RequestReplayInfo (field 16)', () => {
  const dummyReplay = Buffer.from('MPQ_TEST_REPLAY');

  const srBuf = encodeRequest(
    {
      startReplay: {
        replayData: dummyReplay,
        observedPlayerId: 0,
        options: { raw: false, score: true },
        disableFog: false,
        realtime: false,
      },
    },
    101
  );
  const srOuter = parseFields(srBuf);
  assert.equal(srOuter.find((f) => f.fieldNumber === 97)?.value, 101);
  const srInner = parseFields(srOuter.find((f) => f.fieldNumber === 4).value);
  assert.equal(srInner.find((f) => f.fieldNumber === 5)?.value.toString('utf8'), 'MPQ_TEST_REPLAY');
  assert.equal(srInner.find((f) => f.fieldNumber === 2)?.value, 0);
  assert.equal(srInner.find((f) => f.fieldNumber === 7)?.value, 0);

  const stepBuf = encodeRequest({ step: { count: 25 } }, 102);
  const stepOuter = parseFields(stepBuf);
  assert.equal(stepOuter.find((f) => f.fieldNumber === 97)?.value, 102);
  const stepInner = parseFields(stepOuter.find((f) => f.fieldNumber === 12).value);
  assert.equal(stepInner.find((f) => f.fieldNumber === 1)?.value, 25);

  const riBuf = encodeRequest({ replayInfo: { replayData: dummyReplay } }, 103);
  const riOuter = parseFields(riBuf);
  const riInner = parseFields(riOuter.find((f) => f.fieldNumber === 16).value);
  assert.equal(riInner.find((f) => f.fieldNumber === 2)?.value.toString('utf8'), 'MPQ_TEST_REPLAY');
});

test('sc2proto decodes ResponseStartReplay, ResponseStep, and ResponseReplayInfo', () => {
  const fStr = (fn, s) => {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
  };
  const fVar = (fn, v) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(v)]);
  const fMsg = (fn, b) => Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);

  // ResponseReplayInfo (field 16)
  const riPayload = Buffer.concat([
    fStr(1, 'Acropolis LE'),
    fStr(2, 'SC2LAN/AcropolisLE.SC2Map'),
    fVar(4, 1344),
    fStr(6, '5.0.17.98745'),
    fVar(8, 98745),
  ]);
  const respRi = decodeResponse(Buffer.concat([fMsg(16, riPayload), fVar(97, 5), fVar(99, Status.launched)]));
  assert.equal(respRi.replayInfo.mapName, 'Acropolis LE');
  assert.equal(respRi.replayInfo.gameDurationLoops, 1344);
  assert.equal(respRi.replayInfo.baseBuild, 98745);

  // ResponseStep (field 12)
  const respStep = decodeResponse(Buffer.concat([fMsg(12, fVar(1, 500)), fVar(99, Status.in_replay)]));
  assert.equal(respStep.step.simulationLoop, 500);
  assert.equal(respStep.status, Status.in_replay);

  // ResponseStartReplay (field 4) error
  const respSrErr = decodeResponse(Buffer.concat([fMsg(4, Buffer.concat([fVar(1, 3), fStr(2, 'bad mpq')])), fVar(99, Status.launched)]));
  assert.equal(respSrErr.startReplay.error, 3);
  assert.equal(respSrErr.startReplay.errorName, 'InvalidReplayData');
  assert.equal(respSrErr.startReplay.errorDetails, 'bad mpq');
});

test('LobbyHost GOTV Live Observer: publishes snapshots, serves /live-replay, and notifies spectators only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-gotv-'));
  const fakeMap = path.join(tmpDir, 'AcropolisLE.SC2Map');
  fs.writeFileSync(fakeMap, Buffer.from('FAKE_MAP'));

  const host = new LobbyHost({
    name: 'GOTV Test Lobby',
    hostName: 'HostP1',
    hostIp: '127.0.0.1',
    lobbyPort: 7870,
    baseGamePort: 5830,
    map: {
      name: 'Acropolis LE',
      fileName: 'AcropolisLE.SC2Map',
      relativePath: 'AcropolisLE.SC2Map',
      fullPath: fakeMap,
      size: 8,
    },
    maxPlayers: 2,
  });

  const port = await host.start();
  let wsP2 = null;
  let wsObs = null;

  try {
    // Before match: /live-replay returns 404
    const res404 = await fetch(`http://127.0.0.1:${port}/live-replay`);
    assert.equal(res404.status, 404);

    // Join P2 + Observer
    wsP2 = await connectWs(port);
    const p2WelcomeP = waitForMsg(wsP2, (m) => m.type === 'welcome');
    wsP2.send(JSON.stringify({ type: 'hello', name: 'GuestP2', race: 'Terran', hasMap: true }));
    await p2WelcomeP;

    wsObs = await connectWs(port);
    const obsWelcomeP = waitForMsg(wsObs, (m) => m.type === 'welcome');
    wsObs.send(JSON.stringify({ type: 'hello', name: 'Caster1', preferRole: 'caster', hasMap: true }));
    await obsWelcomeP;

    const p2Msgs = [];
    wsP2.addEventListener('message', (ev) => {
      try { p2Msgs.push(JSON.parse(ev.data)); } catch {}
    });

    // Ready P2 before launch
    wsP2.send(JSON.stringify({ type: 'set_ready', ready: true }));
    await new Promise((r) => setTimeout(r, 40));

    // Launch match -> Observer receives observer_match_started
    const obsStartP = waitForMsg(wsObs, (m) => m.type === 'observer_match_started');
    const launchPayload = host.prepareLaunch();
    host.signalJoinGame(launchPayload);
    const obsStart = await obsStartP;
    assert.equal(obsStart.map.name, 'Acropolis LE');

    // Publish snapshot #1 -> Observer receives live_replay_ready, P2 does NOT
    const readyP1 = waitForMsg(wsObs, (m) => m.type === 'live_replay_ready' && m.seq === 1);
    host.publishLiveReplay(Buffer.from('SNAPSHOT_V1_DATA'), { matchEnded: false });
    const ready1 = await readyP1;
    assert.equal(ready1.seq, 1);
    assert.equal(ready1.matchEnded, false);
    assert.equal(p2Msgs.some((m) => m.type === 'live_replay_ready'), false);

    // Fetch /live-replay over HTTP
    const snap1Resp = await fetch(`http://127.0.0.1:${port}/live-replay`);
    assert.equal(snap1Resp.status, 200);
    assert.equal(snap1Resp.headers.get('x-replay-seq'), '1');
    assert.equal(snap1Resp.headers.get('x-match-ended'), '0');
    assert.equal(await snap1Resp.text(), 'SNAPSHOT_V1_DATA');

    // Publish final snapshot #2 with matchEnded=true -> preserved after resetToWaiting
    const readyP2 = waitForMsg(wsObs, (m) => m.type === 'live_replay_ready' && m.seq === 2);
    host.publishLiveReplay(Buffer.from('SNAPSHOT_V2_FINAL'), { matchEnded: true });
    const ready2 = await readyP2;
    assert.equal(ready2.matchEnded, true);

    host.resetToWaiting('Match ended');
    const snap2Resp = await fetch(`http://127.0.0.1:${port}/live-replay`);
    assert.equal(snap2Resp.status, 200);
    assert.equal(snap2Resp.headers.get('x-replay-seq'), '2');
    assert.equal(snap2Resp.headers.get('x-match-ended'), '1');
    assert.equal(await snap2Resp.text(), 'SNAPSHOT_V2_FINAL');

    // Follow-Observer camera relay: second spectator receives Observer's camera, P2 does NOT
    const wsObs2 = await connectWs(port);
    try {
      const obs2WelcomeP = waitForMsg(wsObs2, (m) => m.type === 'welcome');
      wsObs2.send(JSON.stringify({ type: 'hello', name: 'Caster2', preferRole: 'caster', hasMap: true }));
      await obs2WelcomeP;

      const camP = waitForMsg(wsObs2, (m) => m.type === 'observer_camera');
      wsObs.send(JSON.stringify({ type: 'observer_camera', x: 88.5, y: 42.25, gameLoop: 300 }));
      const camMsg = await camP;
      assert.equal(camMsg.fromName, 'Caster1');
      assert.equal(camMsg.x, 88.5);
      assert.equal(camMsg.y, 42.25);
      assert.equal(p2Msgs.some((m) => m.type === 'observer_camera'), false);
    } finally {
      try { wsObs2.close(); } catch {}
    }

    // Late SAC unlock_status update from Guest must update slot.guestUnlockBlocked for Auto-Swap
    wsP2.send(JSON.stringify({ type: 'unlock_status', guestUnlockBlocked: true }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(host.slots[1].guestUnlockBlocked, true);

    // Swapped match (remote peer is SC2 HOST, Lobby Host is SC2 GUEST):
    // sc2_game_created must still notify Spectators with observer_match_started and serve /live-replay
    const swappedLp = host.prepareLaunch();
    assert.equal(swappedLp.swapSc2Host, true);
    const obsSwapStartP = waitForMsg(wsObs, (m) => m.type === 'observer_match_started');
    wsP2.send(JSON.stringify({ type: 'sc2_game_created' }));
    const obsSwapStart = await obsSwapStartP;
    assert.equal(obsSwapStart.map.name, 'Acropolis LE');

    const readySwapP = waitForMsg(wsObs, (m) => m.type === 'live_replay_ready' && m.seq === 1);
    host.publishLiveReplay(Buffer.from('SWAPPED_GUEST_SNAPSHOT_V1'), { matchEnded: false });
    await readySwapP;
    const swapRep = await fetch(`http://127.0.0.1:${port}/live-replay`);
    assert.equal(swapRep.status, 200);
    assert.equal(await swapRep.text(), 'SWAPPED_GUEST_SNAPSHOT_V1');
  } finally {
    try { wsP2?.close(); } catch {}
    try { wsObs?.close(); } catch {}
    host.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GOTV initial buffer hold: does NOT launch on 6s snapshot, waits for initialBufferSec (20s/35s/50s)', () => {
  // 6s snapshot with default 35s buffer -> MUST HOLD
  const at6s = evaluateInitialGotvBuffer({ durationSec: 6, initialBufferSec: 35 });
  assert.equal(at6s.readyToLaunch, false);
  assert.equal(at6s.bufferedSec, 6);
  assert.equal(at6s.targetSec, 35);
  assert.equal(at6s.remainingSec, 29);

  // 26s snapshot with 35s buffer -> STILL HOLDS
  const at26s = evaluateInitialGotvBuffer({ durationSec: 26, initialBufferSec: 35 });
  assert.equal(at26s.readyToLaunch, false);
  assert.equal(at26s.remainingSec, 9);

  // 35s snapshot with 35s buffer -> READY TO LAUNCH (full 35s+ runway from 0:00)
  const at35s = evaluateInitialGotvBuffer({ durationSec: 35, initialBufferSec: 35 });
  assert.equal(at35s.readyToLaunch, true);
  assert.equal(at35s.remainingSec, 0);

  // Respects user-selected 20s and 50s buffer options
  assert.equal(evaluateInitialGotvBuffer({ durationSec: 20, initialBufferSec: 20 }).readyToLaunch, true);
  assert.equal(evaluateInitialGotvBuffer({ durationSec: 40, initialBufferSec: 50 }).readyToLaunch, false);
  assert.equal(evaluateInitialGotvBuffer({ durationSec: 50, initialBufferSec: 50 }).readyToLaunch, true);

  // Override button (forceImmediate) or matchEnded bypasses initial hold
  assert.equal(evaluateInitialGotvBuffer({ durationSec: 6, initialBufferSec: 35, forceImmediate: true }).readyToLaunch, true);
  assert.equal(evaluateInitialGotvBuffer({ durationSec: 6, initialBufferSec: 35, matchEnded: true }).readyToLaunch, true);
});

test('GOTV buffer policy uses max(15s, 1.5*catchup) preload threshold and >=25s runway for single-SC2 fallback', () => {
  // Active is at loop 1300 (~58s), snapshot has 2000 loops (~89s) -> ~31.25s remaining buffer!
  // New snapshot #9 arrives -> must NOT trigger reload or preload while remainingBufferMs >= max(15s, 1.5 * lastCatchupMs).
  const pPlenty = evaluateGotvBufferPolicy({
    currentLoop: 1300,
    snapshotLoops: 2000,
    loadedSeq: 8,
    latestKnownSeq: 9,
    lastCatchupMs: 1500,
    pendingJumpLive: false,
    canDualBuffer: true,
  });
  assert.equal(pPlenty.hasNewer, true);
  assert.equal(pPlenty.reloadThresholdMs, 15000);
  assert.ok(pPlenty.remainingBufferMs > 30000);
  assert.equal(pPlenty.shouldReloadOrPreload, false);

  // Buffer drops to ~13s remaining (291 loops) with newer snapshot -> MUST trigger Standby preload (< 15s)
  const pLow = evaluateGotvBufferPolicy({
    currentLoop: 1709,
    snapshotLoops: 2000,
    loadedSeq: 8,
    latestKnownSeq: 9,
    lastCatchupMs: 1500,
    pendingJumpLive: false,
    canDualBuffer: true,
  });
  assert.equal(pLow.shouldReloadOrPreload, true);

  // Adaptive threshold: slow catchup (12s) -> threshold becomes 18s (1.5 * 12000)
  const pSlowCatchup = evaluateGotvBufferPolicy({
    currentLoop: 1650, // 350 loops remaining = ~15.6s < 18s
    snapshotLoops: 2000,
    loadedSeq: 8,
    latestKnownSeq: 9,
    lastCatchupMs: 12000,
    pendingJumpLive: false,
    canDualBuffer: true,
  });
  assert.equal(pSlowCatchup.reloadThresholdMs, 18000);
  assert.equal(pSlowCatchup.shouldReloadOrPreload, true);

  // Single-SC2 fallback: MUST wait for >= 25s of new runway rather than reloading every 10s!
  const pSingleTooShort = evaluateGotvBufferPolicy({
    currentLoop: 784, // 35s
    snapshotLoops: 790, // near EOF
    loadedSeq: 4,
    latestKnownSeq: 5,
    latestKnownDurationSec: 45, // only 10s of new runway (< 25s)
    lastCatchupMs: 1000,
    canDualBuffer: false,
  });
  assert.equal(pSingleTooShort.singleSc2HasEnoughRunway, false);
  assert.equal(pSingleTooShort.shouldReloadOrPreload, false);
  assert.equal(pSingleTooShort.shouldWaitForUpdate, true);

  // Single-SC2 fallback once snapshot has >= 25s of new runway (35s -> 65s = 30s runway) -> reloads cleanly
  const pSingleReady = evaluateGotvBufferPolicy({
    currentLoop: 784, // 35s
    snapshotLoops: 790,
    loadedSeq: 4,
    latestKnownSeq: 7,
    latestKnownDurationSec: 65, // 30s of new runway (>= 25s)
    lastCatchupMs: 1000,
    canDualBuffer: false,
  });
  assert.equal(pSingleReady.singleSc2HasEnoughRunway, true);
  assert.equal(pSingleReady.shouldReloadOrPreload, true);

  // Manual Sync Live always triggers reload immediately
  const pSync = evaluateGotvBufferPolicy({
    currentLoop: 1300,
    snapshotLoops: 2000,
    loadedSeq: 8,
    latestKnownSeq: 8,
    lastCatchupMs: 1000,
    pendingJumpLive: true,
    canDualBuffer: false,
  });
  assert.equal(pSync.shouldReloadOrPreload, true);
});

test('DPI borderless rect calculation and Observer launch args match physical monitor resolution', () => {
  // Primary 1440p monitor (e.g. at 125% DPI scaling, physical rcMonitor is 2560x1440)
  const rect1440 = computeBorderlessRect({ left: 0, top: 0, right: 2560, bottom: 1440 });
  assert.deepEqual(rect1440, { left: 0, top: 0, width: 2560, height: 1440 });

  // Secondary monitor positioned to the left of primary (negative X origin)
  const rectLeft = computeBorderlessRect({ Left: -1920, Top: 0, Right: 0, Bottom: 1080 });
  assert.deepEqual(rectLeft, { left: -1920, top: 0, width: 1920, height: 1080 });

  // Borderless observer launch args pass explicit -displaymode 0 -width W -height H -windowwidth W -windowheight H
  const args = buildObserverLaunchArgs({
    wsPort: 5055,
    monitorRect: rect1440,
    config: { windowWidth: 1280, windowHeight: 720 },
    wantBorderlessPopup: true,
  });
  assert.deepEqual(args, [
    '-listen', '127.0.0.1',
    '-port', '5055',
    '-displaymode', '0',
    '-width', '2560',
    '-height', '1440',
    '-windowwidth', '2560',
    '-windowheight', '1440',
  ]);

  // Windowed observer mode falls back to configured windowWidth/windowHeight
  const winArgs = buildObserverLaunchArgs({
    wsPort: 5056,
    monitorRect: rect1440,
    config: { windowWidth: 1600, windowHeight: 900 },
    wantBorderlessPopup: false,
  });
  assert.equal(winArgs[winArgs.indexOf('-width') + 1], '1600');
  assert.equal(winArgs[winArgs.indexOf('-height') + 1], '900');
});

test('Observer raw telemetry polling is strictly 0 Hz when no /caster-hud or camera follower is active', () => {
  const now = 10000;
  // Normal playback: neither HUD nor follower active -> 0 Hz (shouldPoll === false)
  const idle = shouldPollObserverRaw({
    casterHudActive: false,
    cameraFollowersActive: false,
    followPeerId: null,
    lastTelemetryAt: 0,
    lastCameraPollAt: 0,
  }, now);
  assert.equal(idle.shouldPoll, false);
  assert.equal(idle.needTelemetry, false);
  assert.equal(idle.needCameraPoll, false);

  // /caster-hud connected -> polls at 1-2 Hz (every 600ms)
  const hudReady = shouldPollObserverRaw({
    casterHudActive: true,
    cameraFollowersActive: false,
    lastTelemetryAt: now - 600,
    lastCameraPollAt: 0,
  }, now);
  assert.equal(hudReady.shouldPoll, true);
  assert.equal(hudReady.needTelemetry, true);
  assert.equal(hudReady.needCameraPoll, false);

  const hudThrottled = shouldPollObserverRaw({
    casterHudActive: true,
    cameraFollowersActive: false,
    lastTelemetryAt: now - 300,
    lastCameraPollAt: 0,
  }, now);
  assert.equal(hudThrottled.shouldPoll, false);

  // Another spectator following -> polls camera at 3-4 Hz (every 280ms)
  const camReady = shouldPollObserverRaw({
    casterHudActive: false,
    cameraFollowersActive: true,
    followPeerId: null,
    lastTelemetryAt: 0,
    lastCameraPollAt: now - 280,
  }, now);
  assert.equal(camReady.shouldPoll, true);
  assert.equal(camReady.needCameraPoll, true);
  assert.equal(camReady.needTelemetry, false);
});
