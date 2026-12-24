'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { SC2Client } = require('./sc2Client');
const { getSupport64Dir, listBaseVersions, pickPreferredBaseVersion, getReplaysDir, applyHotkeyProfile, applyObserverInterface } = require('./detector');
const { unlockGuestNativeInput, GuestUnlockWatchdog, formatUnlockResultPayload } = require('./guestInputUnlock');
const { DEFAULT_TURN_MS, startTurnInterval } = require('./turnInterval');
const { Race, PlayerType, Difficulty, Status } = require('../proto/sc2proto');
const {
  buildBroadcastTelemetry,
  getPrimaryMonitorRect,
  sendObserverWindowHotkey,
  swapObserverWindows,
  applyBorderlessPopupWindow,
  minimizeWindow,
} = require('./casterTelemetry');

const LOOPS_PER_SEC = 22.4; // SC2 Faster speed
const DEFAULT_GOTV_BUFFER_SECONDS = 35;
const GOTV_BUFFER_OPTIONS = [20, 35, 50];
const MIN_PRELOAD_THRESHOLD_MS = 15000;
const SINGLE_SC2_MIN_NEW_RUNWAY_SEC = 25;
const HOTKEY_MIN_STEPPED_LOOPS = 20;
const TELEMETRY_POLL_INTERVAL_MS = 600; // ~1.67 Hz (1-2 Hz) ONLY when /caster-hud is connected
const CAMERA_POLL_INTERVAL_MS = 280; // ~3.57 Hz (3-4 Hz) ONLY when another Spectator is following

/**
 * Pure initial GOTV buffer gate:
 * Holds spawning Active SC2 until the match has accumulated at least `initialBufferSec`
 * (default 35s, matching user's 20s / 35s / 50s selection) of replay duration — unless
 * the match already ended or the user explicitly clicked "Watch Immediately".
 */
function evaluateInitialGotvBuffer({
  durationSec = 0,
  initialBufferSec = DEFAULT_GOTV_BUFFER_SECONDS,
  matchEnded = false,
  forceImmediate = false,
} = {}) {
  const targetSec = GOTV_BUFFER_OPTIONS.includes(Number(initialBufferSec))
    ? Number(initialBufferSec)
    : DEFAULT_GOTV_BUFFER_SECONDS;
  const bufferedSec = Math.max(0, Math.floor(Number(durationSec) || 0));
  const readyToLaunch = Boolean(forceImmediate || matchEnded || bufferedSec >= targetSec);
  return {
    readyToLaunch,
    bufferedSec,
    targetSec,
    remainingSec: Math.max(0, targetSec - bufferedSec),
  };
}

/**
 * Pure helper building SC2_x64.exe launch arguments for Observer instances.
 * Uses explicit physical monitor resolution (-width / -height / -windowwidth / -windowheight
 * with -displaymode 0) so SC2's DX11 backbuffer matches the exact monitor rect without cropping.
 */
function buildObserverLaunchArgs({ wsPort, monitorRect = null, config = {}, wantBorderlessPopup = true } = {}) {
  const width = wantBorderlessPopup && monitorRect?.width >= 320
    ? monitorRect.width
    : (config.windowWidth || 1280);
  const height = wantBorderlessPopup && monitorRect?.height >= 240
    ? monitorRect.height
    : (config.windowHeight || 720);
  return [
    '-listen', '127.0.0.1',
    '-port', String(wsPort),
    '-displaymode', '0',
    '-width', String(width),
    '-height', String(height),
    '-windowwidth', String(width),
    '-windowheight', String(height),
  ];
}

/**
 * Pure GOTV buffer policy deciding when to preload/reload a newer snapshot.
 * - Starts Standby preload when Active has < max(15s, 1.5 * lastCatchupMs) remaining.
 * - In single-SC2 fallback (!canDualBuffer), requires >= 25s of new runway before reloading
 *   so single-SC2 never falls into a 10-second reload loop (unless matchEnded or Jump Live).
 */
function evaluateGotvBufferPolicy({
  currentLoop = 0,
  snapshotLoops = 0,
  loadedSeq = 0,
  latestKnownSeq = 0,
  latestKnownDurationSec = null,
  lastCatchupMs = 0,
  pendingJumpLive = false,
  matchEnded = false,
  canDualBuffer = true,
} = {}) {
  const hasNewer = latestKnownSeq > loadedSeq;
  const remainingLoops = snapshotLoops > 0 ? Math.max(0, snapshotLoops - currentLoop) : 0;
  const remainingBufferMs = (remainingLoops / LOOPS_PER_SEC) * 1000;
  const reloadThresholdMs = Math.max(MIN_PRELOAD_THRESHOLD_MS, Math.round(1.5 * Math.max(0, lastCatchupMs || 0)));
  const atSnapshotEnd = snapshotLoops > 0 && currentLoop >= snapshotLoops - 6;

  // In single-SC2 fallback, ensure the newer snapshot adds >= 25s of new runway beyond currentLoop
  const currentSec = currentLoop / LOOPS_PER_SEC;
  const estimatedNewRunwaySec = typeof latestKnownDurationSec === 'number' && latestKnownDurationSec > 0
    ? Math.max(0, latestKnownDurationSec - currentSec)
    : null;
  const singleSc2HasEnoughRunway = Boolean(
    canDualBuffer ||
    matchEnded ||
    pendingJumpLive ||
    estimatedNewRunwaySec === null ||
    estimatedNewRunwaySec >= SINGLE_SC2_MIN_NEW_RUNWAY_SEC
  );

  const shouldReloadOrPreload = Boolean(
    pendingJumpLive ||
    (hasNewer && singleSc2HasEnoughRunway && (atSnapshotEnd || remainingBufferMs < reloadThresholdMs))
  );
  return {
    hasNewer,
    remainingLoops,
    remainingBufferMs,
    reloadThresholdMs,
    atSnapshotEnd,
    estimatedNewRunwaySec,
    singleSc2HasEnoughRunway,
    shouldReloadOrPreload,
    shouldWaitForUpdate: Boolean(atSnapshotEnd && (!hasNewer || !singleSc2HasEnoughRunway) && !matchEnded),
  };
}

/**
 * Pure telemetry gating predicate:
 * - 1-2 Hz ObservationRaw ONLY when /caster-hud has an active client
 * - 3-4 Hz camera poll ONLY when another Spectator is actively following this Observer
 * - 0 Hz otherwise
 */
function shouldPollObserverRaw({
  casterHudActive = false,
  cameraFollowersActive = false,
  followPeerId = null,
  lastTelemetryAt = 0,
  lastCameraPollAt = 0,
} = {}, nowMs = Date.now()) {
  const needTelemetry = Boolean(casterHudActive) && (nowMs - lastTelemetryAt >= TELEMETRY_POLL_INTERVAL_MS);
  const needCameraPoll = Boolean(cameraFollowersActive) && !followPeerId && (nowMs - lastCameraPollAt >= CAMERA_POLL_INTERVAL_MS);
  return {
    shouldPoll: needTelemetry || needCameraPoll,
    needTelemetry,
    needCameraPoll,
  };
}

function findFreePort(startPort = 5000, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => {
      resolve(findFreePort(startPort + 1, host));
    });
    server.listen(startPort, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Allocates a PortConfig block for SC2 multiplayer:
 * - sharedPort: 1 port
 * - serverPorts: { gamePort, basePort }
 * - clientPorts: N-1 PortSets (at least 1 for multiplayer)
 */
function buildPortConfig(basePort = 5677, humanCount = 2) {
  const numClientSets = Math.max(1, humanCount - 1);
  const sharedPort = basePort;
  const serverPorts = {
    gamePort: basePort + 1,
    basePort: basePort + 2,
  };
  const clientPorts = [];
  let cursor = basePort + 3;
  for (let i = 0; i < numClientSets; i++) {
    clientPorts.push({
      gamePort: cursor,
      basePort: cursor + 1,
    });
    cursor += 2;
  }
  return { sharedPort, serverPorts, clientPorts };
}

function mapRaceString(raceStr) {
  switch ((raceStr || 'Random').toLowerCase()) {
    case 'terran': return Race.Terran;
    case 'zerg': return Race.Zerg;
    case 'protoss': return Race.Protoss;
    default: return Race.Random;
  }
}

function mapDifficultyString(diffStr) {
  const map = {
    veryeasy: Difficulty.VeryEasy,
    easy: Difficulty.Easy,
    medium: Difficulty.Medium,
    mediumhard: Difficulty.MediumHard,
    hard: Difficulty.Hard,
    harder: Difficulty.Harder,
    veryhard: Difficulty.VeryHard,
    cheatvision: Difficulty.CheatVision,
    cheatmoney: Difficulty.CheatMoney,
    cheatinsane: Difficulty.CheatInsane,
  };
  return map[(diffStr || 'medium').toLowerCase()] || Difficulty.Medium;
}

/** The installed version a match will use: { name, build, exePath }. */
function resolveSc2Version(sc2Root, wantedName) {
  const versions = listBaseVersions(sc2Root);
  if (!versions.length) {
    throw new Error(`No SC2_x64.exe found under ${sc2Root}\\Versions`);
  }
  return (wantedName && versions.find((v) => v.name === wantedName)) || pickPreferredBaseVersion(versions) || versions[0];
}

/**
 * Manages launching SC2_x64.exe, connecting via s2clientprotocol,
 * creating/joining a LAN match, monitoring match completion, and saving replays.
 */
class SC2MatchRunner extends EventEmitter {
  constructor({ sc2Root, projectRoot, config }) {
    super();
    this.sc2Root = sc2Root;
    this.projectRoot = projectRoot;
    this.config = config;
    this.proc = null;
    this.client = null;
    this._standbyProc = null;
    this._standbyClient = null;
    this.pollTimer = null;
    this.unlockRetryTimer = null;
    this.unlockWatchdog = null;
    this.observerTimer = null;
    this._savingSnapshot = false;
    this._observerState = null;
    this._pidHotkeyState = new Map(); // pid -> { replayBarHidden: boolean, pure3dActive: boolean }
    this._activeExePath = null;
    this._activeBaseBuild = null;
    this._activeIsGuest = false;
    this.lastUnlockResult = null;
    this.running = false;
    this._endedEmitted = false;
    this._stopRequested = false;
    this._turnAbort = null; // AbortController of the running turn-interval helper
    this._turnResult = null; // its result promise
  }

  _resolveExePath() {
    return resolveSc2Version(this.sc2Root, this.config.sc2Version).exePath;
  }

  async launchMatch({
    isHost,
    mapFullPath,
    mapName,
    slots,
    mySlot,
    hostIp,
    portConfig,
    realtime = true,
    disableFog = false,
    autoSaveReplay = true,
    observerInterfaceName = '',
    turnMs = DEFAULT_TURN_MS,
  }) {
    if (this.running) {
      throw new Error('A StarCraft II match is already running.');
    }
    if (this._endedEmitted) throw new Error('Launch was cancelled');
    this.running = true;

    const exePath = this._resolveExePath();
    const supportDir = getSupport64Dir(this.sc2Root);
    const wsPort = await findFreePort(5000 + Math.floor(Math.random() * 200));
    if (this._endedEmitted) throw new Error('Launch was cancelled');

    // Apply selected SC2 hotkey profile before launching SC2_x64.exe
    if (this.config.hotkeyProfile) {
      try {
        applyHotkeyProfile(this.config.hotkeyProfile, this.projectRoot);
      } catch {
        // non-fatal
      }
    }

    // Apply Observer/Caster .SC2Interface mod ONLY for Observer/Caster/Referee launches
    if (mySlot?.type === 'observer') {
      try {
        applyObserverInterface(observerInterfaceName || '', this.projectRoot);
      } catch {
        // non-fatal
      }
    }

    const args = [
      '-listen', '127.0.0.1',
      '-port', String(wsPort),
      '-displayMode', String(this.config.displayMode ?? 0),
    ];

    if ((this.config.displayMode ?? 0) === 0) {
      args.push(
        '-windowwidth', String(this.config.windowWidth || 1280),
        '-windowheight', String(this.config.windowHeight || 720)
      );
    }

    this.emit('status', { phase: 'spawning', message: `Launching SC2_x64.exe (API port ${wsPort})...` });

    this.proc = spawn(exePath, args, {
      cwd: supportDir,
      stdio: 'ignore',
      detached: false,
    });

    this.proc.on('exit', (code) => {
      const alreadyEnded = this._endedEmitted;
      this._endedEmitted = true;
      this._cleanup(false);
      if (!alreadyEnded) {
        this.emit('ended', { reason: 'process_exit', code, results: [] });
      }
    });

    this.proc.on('error', (err) => {
      this._cleanup();
      this.emit('error', err);
    });

    this.client = new SC2Client(wsPort, '127.0.0.1');
    this.client.on('error', (err) => {
      // Ignore expected socket reset noise while SC2 is shutting down or already ended
      if (this._endedEmitted || !this.running || this.client?.closed) return;
      // Only surface if SC2 is not yet in-game (during gameplay, process exit handles cleanup)
      if (!this.pollTimer) {
        this.emit('status', { phase: 'error', message: err?.message || 'SC2 WebSocket error' });
      }
    });
    this.emit('status', { phase: 'connecting', message: 'Waiting for StarCraft II API WebSocket...' });
    await this.client.connect(45000, 500);

    const pingResp = await this.client.ping();
    const baseBuild = pingResp.ping?.baseBuild || null;
    this._activeExePath = exePath;
    this._activeBaseBuild = baseBuild;
    this.emit('status', {
      phase: 'connected',
      message: `Connected to SC2 ${pingResp.ping?.gameVersion || ''} (Base ${baseBuild || '?'})`,
    });

    if (turnMs !== DEFAULT_TURN_MS) await this._armTurnInterval(turnMs, baseBuild);

    const activeHumanSlots = slots.filter((s) => s.type === 'human' || s.type === 'observer');
    const isMultiplayer = activeHumanSlots.length > 1;

    // Step 1: Host sends RequestCreateGame
    if (isHost) {
      const playerSetup = slots
        .filter((s) => s.type === 'human' || s.type === 'ai' || s.type === 'observer')
        .map((s) => {
          if (s.type === 'human') {
            return {
              type: PlayerType.Participant,
              race: mapRaceString(s.race),
              playerName: s.name || 'Player',
            };
          }
          if (s.type === 'observer') {
            return {
              type: PlayerType.Observer,
              playerName: s.name || 'Observer',
            };
          }
          return {
            type: PlayerType.Computer,
            race: mapRaceString(s.race),
            difficulty: mapDifficultyString(s.difficulty),
            playerName: s.name || `AI (${s.difficulty || 'Medium'})`,
          };
        });

      this.emit('status', { phase: 'creating', message: `Creating match on ${mapName}...` });

      // Stage the map inside <SC2_ROOT>\Maps\SC2LAN\<fileName> and pass the relative path
      // ("SC2LAN\<fileName>") so remote Guests on different drives/folders resolve the exact same map!
      let createMapPath = mapFullPath;
      try {
        const sc2LanMapsDir = path.join(this.sc2Root, 'Maps', 'SC2LAN');
        if (!fs.existsSync(sc2LanMapsDir)) fs.mkdirSync(sc2LanMapsDir, { recursive: true });
        const baseName = path.basename(mapFullPath);
        const stagedPath = path.join(sc2LanMapsDir, baseName);
        if (path.resolve(stagedPath).toLowerCase() !== path.resolve(mapFullPath).toLowerCase()) {
          fs.copyFileSync(mapFullPath, stagedPath);
        }
        createMapPath = path.join('SC2LAN', baseName);
      } catch {
        // Fallback to absolute path if SC2 Maps dir is read-only
        createMapPath = mapFullPath;
      }

      const createResp = await this.client.createGame({
        localMap: { mapPath: createMapPath },
        playerSetup,
        disableFog,
        realtime,
      });

      if (createResp.createGame?.error) {
        throw new Error(
          `CreateGame failed: ${createResp.createGame.errorName} ${createResp.createGame.errorDetails || ''}`
        );
      }
      if (createResp.errors?.length) {
        throw new Error(`CreateGame error: ${createResp.errors.join('; ')}`);
      }

      this.emit('created', { mapName });
    }

    // Step 2: Everyone (Host + Clients) sends RequestJoinGame with matching PortConfig + hostIp
    this.emit('status', {
      phase: 'joining',
      message: isMultiplayer
        ? `Joining LAN match at ${hostIp} (waiting for all players)...`
        : 'Loading match...',
    });

    const joinOpts = {
      // Disable `raw` bot interface so SC2 keeps native human UI/selection input active;
      // `score: true` satisfies InterfaceOptions with zero runtime cost (we only poll RequestPing).
      options: { raw: false, score: true },
      playerName: mySlot.name || this.config.playerName || 'Commander',
    };

    if (mySlot.type === 'observer') {
      joinOpts.observedPlayerId = 0;
    } else {
      joinOpts.race = mapRaceString(mySlot.race);
    }

    if (isMultiplayer && portConfig) {
      joinOpts.sharedPort = portConfig.sharedPort;
      joinOpts.serverPorts = portConfig.serverPorts;
      joinOpts.clientPorts = portConfig.clientPorts;
      joinOpts.hostIp = hostIp;
    }

    const joinResp = await this.client.joinGame(joinOpts);
    if (joinResp.joinGame?.error) {
      throw new Error(
        `JoinGame failed: ${joinResp.joinGame.errorName} ${joinResp.joinGame.errorDetails || ''}`
      );
    }
    if (joinResp.errors?.length) {
      throw new Error(`JoinGame error: ${joinResp.errors.join('; ')}`);
    }

    const myPlayerId = joinResp.joinGame?.playerId || 1;
    this._activeIsGuest = Boolean(!isHost && isMultiplayer);

    // Must finish before the Guest unlock: two helpers must never suspend the same SC2 at once.
    if (this._turnResult) await this._confirmTurnInterval();

    // Unlock native 3D world-space mouse input on Guest multiplayer peers (players & observers)
    // using SHA-256 verification, NDJSON logging, and the post-JoinGame watchdog (+1s/+3s/+10s/+30s/10s for 3m).
    if (!isHost && isMultiplayer && this.config.guestNativeInput !== false && this.proc?.pid) {
      const guestPid = this.proc.pid;
      this.unlockWatchdog = new GuestUnlockWatchdog({
        pid: guestPid,
        baseBuild,
        sc2ExePath: exePath,
        isAlive: () => Boolean(this.running && !this._endedEmitted && this.proc?.pid === guestPid),
        onResult: (payload, raw) => {
          this.lastUnlockResult = payload;
          this.emit('unlock_result', payload);
          if (!payload.ok && !raw?.skipped) {
            this.emit('status', {
              phase: 'warning',
              message: `Guest native input unlock failed (code ${payload.exitCode}): ${payload.error || 'unknown error'}`,
            });
          }
        },
      });
      await this.unlockWatchdog.start();
    }

    this.emit('status', {
      phase: 'in_game',
      message: `Match started! (Player ID ${myPlayerId})`,
      playerId: myPlayerId,
    });

    // Step 3: Monitor match state in background (human controls SC2 window directly in realtime!)
    this._startMatchMonitor({ mapName, autoSaveReplay, myPlayerId });
    return { playerId: myPlayerId };
  }

  /**
   * Starts the turn-interval helper and waits until it watches this SC2, so that no session can
   * exist before CreateGame/JoinGame is sent. Emits one `turn_result`, as early as it is known.
   */
  async _armTurnInterval(turnMs, baseBuild) {
    this.emit('status', { phase: 'connected', message: `Preparing ${turnMs} ms turns for this connection...` });
    this._turnAbort = new AbortController();
    const { armed, result } = startTurnInterval({ pid: this.proc?.pid, baseBuild, turnMs, signal: this._turnAbort.signal });
    let reported = false;
    const report = (res) => {
      if (reported) return;
      reported = true;
      this.emit('turn_result', { ...res, cancelled: Boolean(!res.ok && this._stopRequested) });
    };
    this._turnResult = result.then((res) => { report(res); return res; });
    this._failTurn = (error) => {
      report({ ok: false, status: 'failed', turnMs: null, error });
      return new Error(`Turn length was not applied: ${error}`);
    };
    if (await armed) return;
    const res = await Promise.race([result, null]);
    throw this._failTurn(res?.error || 'the helper did not start in time');
  }

  async _confirmTurnInterval() {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 10000, null); });
    const res = await Promise.race([this._turnResult, timeout]);
    clearTimeout(timer);
    if (!res?.ok) throw this._failTurn(res?.error || 'no confirmation after the match started');
  }

  /**
   * Manual Guest unlock re-application triggered from the in-game status bar
   * (`POST /api/match/reapply-unlock`). Logs to data/guest-unlock.log and emits `unlock_result`.
   */
  async reapplyGuestUnlock() {
    if (!this.running || this._endedEmitted || !this.proc?.pid) {
      throw new Error('No active SC2_x64.exe match process is running.');
    }
    await this._turnResult; // never overlap two helpers on one SC2
    const raw = await unlockGuestNativeInput({
      pid: this.proc.pid,
      baseBuild: this._activeBaseBuild || 98745,
      sc2ExePath: this._activeExePath || null,
      dryRun: false,
    });
    const payload = formatUnlockResultPayload(raw);
    this.lastUnlockResult = payload;
    this.emit('unlock_result', payload);
    return payload;
  }

  /**
   * Captures a mid-game .SC2Replay snapshot via RequestSaveReplay() while Status.in_game.
   * Empirically verified on Base98745: ~30-40 ms, zero errors, zero impact on P1 <-> P2 lockstep.
   */
  async saveReplaySnapshot() {
    if (!this.running || this._endedEmitted || !this.client || this.client.closed) {
      return null;
    }
    if (this._savingSnapshot) return null;
    this._savingSnapshot = true;
    const t0 = Date.now();
    try {
      const resp = await this.client.saveReplay();
      const data = resp.saveReplay?.data;
      if (data && data.length > 0) {
        return { data, ms: Date.now() - t0 };
      }
      return null;
    } catch {
      return null;
    } finally {
      this._savingSnapshot = false;
    }
  }

  /**
   * Launches SC2_x64.exe as a GOTV-style Live Delayed Observer using RequestStartReplay
   * (observedPlayerId = 0, full all-vision + synced .SC2Interface HUD, 100% SAC-safe).
   * Automatically reloads newer mid-game replay snapshots in-place and fast-forwards to
   * the observer's current game loop without restarting SC2_x64.exe.
   */
  async launchLiveObserver({
    mapName,
    observerInterfaceName = '',
    initialReplayData,
    initialSeq = 1,
    initialMatchEnded = false,
    fetchLatestReplay,
    initialSpeed = 1,
    seamlessDualBuffer = true,
    bufferSeconds = DEFAULT_GOTV_BUFFER_SECONDS,
    hideReplayControls = 'timeline', // 'timeline' (Ctrl+Shift+T) | 'full' (Ctrl+W) | 'none'
    playerMeta = [],
    casterHudActive = false,
    cameraFollowersActive = false,
  }) {
    if (this.running) {
      throw new Error('A StarCraft II session is already running.');
    }
    if (!initialReplayData || !initialReplayData.length) {
      throw new Error('Initial live replay snapshot is empty.');
    }

    this.running = true;
    this._endedEmitted = false;

    const exePath = this._resolveExePath();
    const supportDir = getSupport64Dir(this.sc2Root);
    const wsPort = await findFreePort(5000 + Math.floor(Math.random() * 200));

    if (this.config.hotkeyProfile) {
      try {
        applyHotkeyProfile(this.config.hotkeyProfile, this.projectRoot);
      } catch {
        // non-fatal
      }
    }

    try {
      applyObserverInterface(observerInterfaceName || '', this.projectRoot);
    } catch {
      // non-fatal
    }

    // Always launch Observer SC2 in displayMode 0 (Windowed) with exact physical monitor resolution
    // to prevent DX11 "Graphics device is not available" contention AND prevent viewport cropping;
    // borderless full-monitor styling (WS_POPUP | WS_VISIBLE + rcMonitor) is applied once in_replay renders.
    const wantBorderlessPopup = (this.config.displayMode ?? 2) !== 0;
    const monitorRect = wantBorderlessPopup ? await getPrimaryMonitorRect().catch(() => null) : null;
    const args = buildObserverLaunchArgs({
      wsPort,
      monitorRect,
      config: this.config,
      wantBorderlessPopup,
    });

    this.emit('status', { phase: 'spawning', message: `Launching SC2 Live Observer...` });

    this.proc = spawn(exePath, args, {
      cwd: supportDir,
      stdio: 'ignore',
      detached: false,
    });

    this.proc.on('exit', (code) => {
      // Ignore exit if this proc was swapped out as standby
      if (this.proc && this.proc.pid !== undefined && this.proc.exitCode === null) return;
      const alreadyEnded = this._endedEmitted;
      this._endedEmitted = true;
      this._cleanup(false);
      if (!alreadyEnded) {
        this.emit('ended', { reason: 'observer_closed', code, results: [] });
      }
    });

    this.proc.on('error', (err) => {
      this._cleanup();
      this.emit('error', err);
    });

    this.client = new SC2Client(wsPort, '127.0.0.1');
    this.client.on('error', (err) => {
      if (this._endedEmitted || !this.running || this.client?.closed) return;
      if (!this.observerTimer) {
        this.emit('status', { phase: 'error', message: err?.message || 'SC2 Observer WebSocket error' });
      }
    });

    this.emit('status', { phase: 'connecting', message: 'Connecting to SC2 Observer API...' });
    await this.client.connect(45000, 500);
    const pingResp = await this.client.ping();
    this.emit('status', {
      phase: 'loading_replay',
      message: `Loading live stream on ${mapName} (Base ${pingResp.ping?.baseBuild || '?'})...`,
    });

    const safeBufferSec = GOTV_BUFFER_OPTIONS.includes(Number(bufferSeconds))
      ? Number(bufferSeconds)
      : DEFAULT_GOTV_BUFFER_SECONDS;

    this._observerState = {
      mapName,
      loadedSeq: initialSeq,
      latestKnownSeq: initialSeq,
      latestKnownDurationSec: null,
      matchEnded: Boolean(initialMatchEnded),
      currentLoop: 0,
      snapshotLoops: 0,
      speed: initialSpeed,
      bufferSeconds: safeBufferSec,
      lastCatchupMs: 0,
      reloading: false,
      waitingForUpdate: false,
      pendingJumpLive: false,
      fetchLatestReplay,
      seamlessDualBuffer: Boolean(seamlessDualBuffer),
      standbyFailed: false,
      wantBorderlessPopup,
      monitorRect,
      hideReplayControls: hideReplayControls || 'timeline',
      desiredReplayBarHidden: hideReplayControls === 'timeline' || hideReplayControls === 'full',
      desiredPure3dActive: hideReplayControls === 'full',
      steppedLoopsSinceLoad: 0,
      initialUiAppliedForPid: null,
      playerMeta: Array.isArray(playerMeta) ? playerMeta : [],
      casterHudActive: Boolean(casterHudActive),
      cameraFollowersActive: Boolean(cameraFollowersActive),
      lastCamera: null,
      lastEmittedCamera: null,
      followPeerId: null,
      pendingFollowCamera: null,
      lastAppliedFollowCamera: null,
      standbyPreloading: false,
      standbyReady: null, // { seq, snapshotLoops, handoffLoop, targetSwapLoop, catchupMs, matchEnded }
      lastTickNs: process.hrtime.bigint(),
      loopAccumulator: 0,
      lastEmitAt: 0,
      lastTelemetryAt: 0,
      lastCameraPollAt: 0,
    };

    // Start at 0:00 for initial buffered launches (>=35s replay gives full 35s+ runway);
    // only fast-forward if joining well into an already-running match (> buffer + 15s).
    let initialTargetLoop = 0;
    try {
      const info = await this.client.replayInfo({ replayData: initialReplayData });
      const totalLoops = info.replayInfo?.gameDurationLoops || 0;
      const bufLoops = Math.round(safeBufferSec * LOOPS_PER_SEC);
      const midMatchThreshold = Math.round((safeBufferSec + 15) * LOOPS_PER_SEC);
      if (totalLoops > midMatchThreshold) {
        initialTargetLoop = totalLoops - bufLoops;
      }
      if (totalLoops > 0) {
        this._observerState.latestKnownDurationSec = totalLoops / LOOPS_PER_SEC;
      }
    } catch { /* non-fatal */ }

    await this._loadObserverSnapshot(this.client, initialReplayData, initialSeq, initialTargetLoop, Boolean(initialMatchEnded), true);

    // Fetch GameInfo player metadata if not provided by lobby
    try {
      const gi = await this.client.gameInfo();
      if (gi.gameInfo?.playerInfo?.length) {
        this._observerState.playerMeta = gi.gameInfo.playerInfo.map((p, i) => ({
          ...p,
          playerName: this._observerState.playerMeta[i]?.playerName || p.playerName || `Player ${p.playerId}`,
        }));
      }
    } catch { /* non-fatal */ }

    // Apply DPI-aware borderless window styling once Active is in_replay (hotkeys wait for first >=20 stepped loops!)
    if (this.proc?.pid && wantBorderlessPopup) {
      const activePid = this.proc.pid;
      applyBorderlessPopupWindow(activePid)
        .then((res) => {
          console.log(`[GOTV Window] Active PID=${activePid} borderless ok=${res?.ok} matched=${res?.matched} monitor=${JSON.stringify(res?.monitorRect)} win=${JSON.stringify(res?.windowRect)}`);
        })
        .catch(() => {});
    }

    // Strictly serialize spawning: ONLY spawn Standby Instance B AFTER Active Instance A
    // has passed RequestPing AND entered in_replay!
    if (this._observerState.seamlessDualBuffer) {
      this._spawnStandbyObserver(exePath, supportDir).catch(() => {
        if (this._observerState) {
          this._observerState.standbyFailed = true;
          console.log('[GOTV Swap] swapSuccess=false fallbackReason=standby_spawn_failed');
        }
      });
    }

    this.emit('status', {
      phase: 'observing',
      message: `Observing live on ${mapName} (${this._observerState.seamlessDualBuffer ? 'Seamless Dual-Buffer' : 'GOTV'} • ${safeBufferSec}s buffer • #${initialSeq})`,
    });
    this._emitObserverProgress(true);
    this._startObserverLoop();
    return { mode: 'live_observer', seq: initialSeq };
  }

  async _syncHotkeysForPid(pid, { retryIfUnfocused = true } = {}) {
    const st = this._observerState;
    if (!st || !pid) return;
    let tracked = this._pidHotkeyState.get(pid);
    if (!tracked) {
      tracked = { replayBarHidden: false, pure3dActive: false };
      this._pidHotkeyState.set(pid, tracked);
    }
    let needRetry = false;
    if (tracked.replayBarHidden !== st.desiredReplayBarHidden) {
      const res = await sendObserverWindowHotkey(pid, 'timeline').catch(() => ({ ok: false, focused: false }));
      console.log(`[GOTV Hotkey] pid=${pid} mode=timeline desired=${st.desiredReplayBarHidden} focused=${Boolean(res?.focused)} ok=${Boolean(res?.ok)}`);
      if (res?.ok) {
        tracked.replayBarHidden = st.desiredReplayBarHidden;
      } else {
        needRetry = true;
      }
    }
    if (tracked.pure3dActive !== st.desiredPure3dActive) {
      const res = await sendObserverWindowHotkey(pid, 'full').catch(() => ({ ok: false, focused: false }));
      console.log(`[GOTV Hotkey] pid=${pid} mode=full desired=${st.desiredPure3dActive} focused=${Boolean(res?.focused)} ok=${Boolean(res?.ok)}`);
      if (res?.ok) {
        tracked.pure3dActive = st.desiredPure3dActive;
      } else {
        needRetry = true;
      }
    }
    if (needRetry && retryIfUnfocused) {
      setTimeout(() => {
        if (!this.running || this._endedEmitted || this.proc?.pid !== pid) return;
        this._syncHotkeysForPid(pid, { retryIfUnfocused: false }).catch(() => {});
      }, 1500);
    }
  }

  async _spawnStandbyObserver(exePath, supportDir) {
    if (!this.running || this._endedEmitted || this._standbyClient) return;
    const wsPort = await findFreePort(5260 + Math.floor(Math.random() * 150));
    const args = buildObserverLaunchArgs({
      wsPort,
      monitorRect: this._observerState?.monitorRect || null,
      config: this.config,
      wantBorderlessPopup: Boolean(this._observerState?.wantBorderlessPopup),
    });
    const proc = spawn(exePath, args, { cwd: supportDir, stdio: 'ignore', detached: false });
    const client = new SC2Client(wsPort, '127.0.0.1');
    try {
      await client.connect(45000, 500);
      await client.ping();
      if (!this.running || this._endedEmitted) {
        try { await client.quit(); } catch {}
        client.close();
        this._forceKillProc(proc);
        return;
      }
      this._standbyProc = proc;
      this._standbyClient = client;
      if (proc.pid) {
        if (this._observerState?.wantBorderlessPopup) {
          await applyBorderlessPopupWindow(proc.pid).catch(() => {});
        }
        minimizeWindow(proc.pid).catch(() => {});
      }
      console.log(`[GOTV Standby] Standby SC2 ready (PID=${proc.pid}, port=${wsPort})`);
      this._emitObserverProgress(true);
    } catch (err) {
      client.close();
      this._forceKillProc(proc);
      if (this._observerState) {
        // Fall back cleanly to single-SC2 mode while still obeying the >=25s new runway rule
        this._observerState.standbyFailed = true;
        console.log(`[GOTV Swap] swapSuccess=false fallbackReason=standby_spawn_failed err=${err?.message || 'unknown'}`);
        this._emitObserverProgress(true);
      }
    }
  }

  async _loadObserverSnapshot(targetClient, replayData, seq, targetLoop = 0, matchEnded = false, isActive = true) {
    const st = this._observerState;
    if (!st || !targetClient || targetClient.closed) return { totalLoops: 0, reachedLoop: 0, catchupMs: 0 };

    const t0 = Date.now();
    let totalLoops = 0;
    try {
      const info = await targetClient.replayInfo({ replayData });
      totalLoops = info.replayInfo?.gameDurationLoops || 0;
    } catch {
      totalLoops = 0;
    }

    const startResp = await targetClient.startReplay({
      replayData,
      observedPlayerId: 0,
      options: { raw: true, score: true },
      disableFog: true,
      realtime: false,
    });
    if (startResp.startReplay?.error) {
      throw new Error(
        `StartReplay failed: ${startResp.startReplay.errorName} ${startResp.startReplay.errorDetails || ''}`
      );
    }
    if (startResp.errors?.length) {
      throw new Error(`StartReplay error: ${startResp.errors.join('; ')}`);
    }

    // Fast-forward with large RequestStep(2000) chunks, stepping down cleanly near targetLoop
    const safeTarget = totalLoops > 0 ? Math.min(targetLoop, Math.max(0, totalLoops - 2)) : targetLoop;
    let remaining = Math.max(0, Math.floor(safeTarget));
    let reachedLoop = 0;
    while (remaining > 0 && this.running && !this._endedEmitted && !targetClient.closed) {
      const chunk = remaining > 2000 ? 2000 : (remaining > 500 ? 500 : remaining);
      const stepResp = await targetClient.step(chunk);
      const simLoop = stepResp.step?.simulationLoop;
      reachedLoop = typeof simLoop === 'number' && simLoop > reachedLoop ? simLoop : reachedLoop + chunk;
      remaining -= chunk;
      if (stepResp.status === Status.ended) break;
    }

    const catchupMs = Date.now() - t0;
    st.lastCatchupMs = catchupMs;

    if (isActive) {
      st.loadedSeq = seq;
      st.snapshotLoops = totalLoops;
      st.matchEnded = st.matchEnded || Boolean(matchEnded);
      st.currentLoop = reachedLoop;
      st.lastTickNs = process.hrtime.bigint();
      st.loopAccumulator = 0;
    }
    return { totalLoops, reachedLoop, catchupMs };
  }

  async _preloadStandbySnapshot() {
    const st = this._observerState;
    if (!st || !this._standbyClient || this._standbyClient.closed || st.standbyPreloading) return;
    if (typeof st.fetchLatestReplay !== 'function') return;
    st.standbyPreloading = true;
    try {
      const latest = await st.fetchLatestReplay();
      if (!latest?.data?.length || latest.seq <= st.loadedSeq) return;
      // Estimate catch-up lead loops so Standby lands ahead of Active for zero-latency handoff BEFORE Active hits EOF
      const leadSec = Math.max(4, Math.min(12, Math.ceil(((st.lastCatchupMs || 2500) * 1.4) / 1000)));
      const swapLeadLoops = Math.round(leadSec * LOOPS_PER_SEC * Math.max(1, st.speed || 1));
      const targetSwapLoop = Math.max(st.currentLoop + swapLeadLoops, 20);
      const { totalLoops, reachedLoop, catchupMs } = await this._loadObserverSnapshot(
        this._standbyClient,
        latest.data,
        latest.seq,
        targetSwapLoop,
        Boolean(latest.matchEnded),
        false
      );
      if (this.running && !this._endedEmitted) {
        st.standbyReady = {
          seq: latest.seq,
          snapshotLoops: totalLoops,
          handoffLoop: reachedLoop,
          targetSwapLoop,
          catchupMs,
          matchEnded: Boolean(latest.matchEnded),
        };
        console.log(
          `[GOTV Preload] Standby ready seq=#${latest.seq} activeLoop=${st.currentLoop} targetSwapLoop=${targetSwapLoop} reachedLoop=${reachedLoop} snapshotMaxLoop=${totalLoops} standbyCatchupMs=${catchupMs}`
        );
      }
    } catch (err) {
      st.standbyReady = null;
      console.log(
        `[GOTV Swap] activeLoop=${st.currentLoop} snapshotMaxLoop=${st.snapshotLoops} standbyCatchupMs=0 swapSuccess=false fallbackReason=standby_preload_error:${err?.message || 'unknown'}`
      );
    } finally {
      st.standbyPreloading = false;
    }
  }

  async _executeStandbySwap() {
    const st = this._observerState;
    if (!st || !st.standbyReady || !this._standbyClient || !this._standbyProc) return false;
    const ready = st.standbyReady;
    st.standbyReady = null;
    const activeLoopBeforeSwap = st.currentLoop;

    // Fetch Active's latest camera once if we haven't been polling raw observations (0 Hz mode)
    let cam = st.lastCamera;
    if (!cam && this.client && !this.client.closed) {
      try {
        const obs = await this.client.observation({});
        if (obs.observation?.rawData?.camera) {
          cam = obs.observation.rawData.camera;
          st.lastCamera = cam;
        }
      } catch { /* non-fatal */ }
    }
    if (cam && typeof cam.x === 'number' && typeof cam.y === 'number') {
      try {
        await this._standbyClient.obsAction([{ cameraMove: { x: cam.x, y: cam.y } }]);
      } catch { /* non-fatal */ }
    }

    // Swap OS windows seamlessly (same exact DPI-aware physical monitor rect, zero loading screen!)
    const oldProc = this.proc;
    const oldClient = this.client;
    const newProc = this._standbyProc;
    const newClient = this._standbyClient;

    await swapObserverWindows(oldProc?.pid, newProc?.pid);
    if (newProc?.pid) {
      this._syncHotkeysForPid(newProc.pid).catch(() => {});
    }

    this.proc = newProc;
    this.client = newClient;
    this._standbyProc = oldProc;
    this._standbyClient = oldClient;

    st.loadedSeq = ready.seq;
    st.snapshotLoops = ready.snapshotLoops;
    st.currentLoop = ready.handoffLoop;
    st.matchEnded = st.matchEnded || ready.matchEnded;
    st.waitingForUpdate = false;
    st.steppedLoopsSinceLoad = 0;
    st.lastTickNs = process.hrtime.bigint();
    st.loopAccumulator = 0;
    console.log(
      `[GOTV Swap] activeLoop=${activeLoopBeforeSwap} -> handoffLoop=${ready.handoffLoop} snapshotMaxLoop=${ready.snapshotLoops} standbyCatchupMs=${ready.catchupMs || 0} swapSuccess=true fallbackReason=none`
    );
    this._emitObserverProgress(true);
    return true;
  }

  setReplayControlsMode(mode = 'timeline') {
    const st = this._observerState;
    if (!st) return;
    if (mode === 'timeline') {
      st.desiredReplayBarHidden = !st.desiredReplayBarHidden;
      st.hideReplayControls = st.desiredPure3dActive ? 'full' : (st.desiredReplayBarHidden ? 'timeline' : 'none');
    } else if (mode === 'full') {
      st.desiredPure3dActive = !st.desiredPure3dActive;
      st.hideReplayControls = st.desiredPure3dActive ? 'full' : (st.desiredReplayBarHidden ? 'timeline' : 'none');
    } else {
      st.desiredReplayBarHidden = false;
      st.desiredPure3dActive = false;
      st.hideReplayControls = 'none';
    }
    if (this.proc?.pid) {
      this._syncHotkeysForPid(this.proc.pid).catch(() => {});
    }
    this._emitObserverProgress(true);
  }

  setBufferSeconds(seconds) {
    const st = this._observerState;
    if (!st) return;
    const val = Number(seconds);
    if (GOTV_BUFFER_OPTIONS.includes(val)) {
      st.bufferSeconds = val;
      this._emitObserverProgress(true);
    }
  }

  setCasterHudActive(active) {
    const st = this._observerState;
    if (!st) return;
    st.casterHudActive = Boolean(active);
  }

  setCameraFollowersActive(active) {
    const st = this._observerState;
    if (!st) return;
    st.cameraFollowersActive = Boolean(active);
  }

  setFollowCameraTarget(peerId) {
    const st = this._observerState;
    if (!st) return;
    st.followPeerId = peerId || null;
    st.pendingFollowCamera = null;
    st.lastAppliedFollowCamera = null;
    this._emitObserverProgress(true);
  }

  applyFollowedCamera({ x, y }) {
    const st = this._observerState;
    if (!st || !st.followPeerId) return;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
    st.pendingFollowCamera = { x, y };
    st.lastCamera = { x, y };
  }

  notifyLiveReplayAvailable({ seq, matchEnded, durationSec } = {}) {
    const st = this._observerState;
    if (!st) return;
    if (typeof seq === 'number' && seq > st.latestKnownSeq) {
      st.latestKnownSeq = seq;
    }
    if (typeof durationSec === 'number' && durationSec > 0) {
      st.latestKnownDurationSec = Math.max(st.latestKnownDurationSec || 0, durationSec);
    }
    if (matchEnded) {
      st.matchEnded = true;
    }
    this._emitObserverProgress(true);
  }

  setObserverSpeed(speed) {
    const st = this._observerState;
    if (!st) return;
    const allowed = [0, 1, 2, 4];
    st.speed = allowed.includes(Number(speed)) ? Number(speed) : 1;
    st.lastTickNs = process.hrtime.bigint();
    st.loopAccumulator = 0;
    this._emitObserverProgress(true);
  }

  jumpToLive() {
    const st = this._observerState;
    if (!st) return;
    st.pendingJumpLive = true;
    this._emitObserverProgress(true);
  }

  _emitObserverProgress(force = false) {
    const st = this._observerState;
    if (!st) return;
    const now = Date.now();
    if (!force && now - st.lastEmitAt < 800) return;
    st.lastEmitAt = now;
    const remainingLoops = st.snapshotLoops > 0 ? Math.max(0, st.snapshotLoops - st.currentLoop) : 0;
    this.emit('observer_progress', {
      mapName: st.mapName,
      currentLoop: st.currentLoop,
      snapshotLoops: st.snapshotLoops,
      remainingBufferSec: Math.round(remainingLoops / LOOPS_PER_SEC),
      bufferSeconds: st.bufferSeconds,
      seq: st.loadedSeq,
      latestKnownSeq: st.latestKnownSeq,
      speed: st.speed,
      paused: st.speed === 0,
      reloading: st.reloading,
      waitingForUpdate: st.waitingForUpdate,
      matchEnded: st.matchEnded,
      seamlessDualBuffer: Boolean(st.seamlessDualBuffer && this._standbyClient && !st.standbyFailed),
      hideReplayControls: st.hideReplayControls,
      replayBarHidden: st.desiredReplayBarHidden,
      pure3dActive: st.desiredPure3dActive,
      followPeerId: st.followPeerId || null,
    });
  }

  _startObserverLoop() {
    const tick = async () => {
      const st = this._observerState;
      if (!st || !this.running || this._endedEmitted || !this.client || this.client.closed) {
        return;
      }

      try {
        const canDualBuffer = Boolean(st.seamlessDualBuffer && this._standbyClient && !st.standbyFailed);
        const policy = evaluateGotvBufferPolicy({
          currentLoop: st.currentLoop,
          snapshotLoops: st.snapshotLoops,
          loadedSeq: st.loadedSeq,
          latestKnownSeq: st.latestKnownSeq,
          latestKnownDurationSec: st.latestKnownDurationSec,
          lastCatchupMs: st.lastCatchupMs,
          pendingJumpLive: st.pendingJumpLive,
          matchEnded: st.matchEnded,
          canDualBuffer,
        });

        // Dual-buffer preload when remaining buffered loops drop below max(15s, 1.5*lastCatchupMs)
        if (canDualBuffer && policy.shouldReloadOrPreload && policy.hasNewer && !st.standbyPreloading && !st.standbyReady && !st.pendingJumpLive) {
          this._preloadStandbySnapshot().catch(() => {});
        }

        // Seamless instant swap BEFORE Active reaches EOF (handoffLoop reached OR <=2s safety margin before EOF)
        const nearEofSafetyMargin = st.snapshotLoops > 0 && policy.remainingBufferMs <= 2000;
        if (st.standbyReady && (st.currentLoop >= st.standbyReady.handoffLoop || nearEofSafetyMargin || policy.atSnapshotEnd) && !st.pendingJumpLive) {
          await this._executeStandbySwap();
        } else if (
          (st.pendingJumpLive || (!canDualBuffer && policy.shouldReloadOrPreload) || (policy.atSnapshotEnd && policy.hasNewer && policy.singleSc2HasEnoughRunway && !st.standbyPreloading)) &&
          typeof st.fetchLatestReplay === 'function'
        ) {
          const jumpingLive = st.pendingJumpLive;
          const fallbackReason = jumpingLive
            ? 'manual_sync_live'
            : (!canDualBuffer ? (st.standbyFailed ? 'standby_spawn_failed' : 'single_sc2_mode') : 'standby_not_ready_at_eof');
          st.pendingJumpLive = false;
          st.reloading = true;
          st.waitingForUpdate = false;
          this._emitObserverProgress(true);

          try {
            const latest = await st.fetchLatestReplay();
            if (latest?.data?.length && (latest.seq > st.loadedSeq || jumpingLive)) {
              let targetLoop = st.currentLoop;
              if (jumpingLive) {
                try {
                  const info = await this.client.replayInfo({ replayData: latest.data });
                  const loops = info.replayInfo?.gameDurationLoops || 0;
                  const bufLoops = Math.round(st.bufferSeconds * LOOPS_PER_SEC);
                  targetLoop = loops > bufLoops ? loops - bufLoops : Math.max(0, loops - 45);
                } catch {
                  targetLoop = st.currentLoop;
                }
              }
              const activeLoopBefore = st.currentLoop;
              const { totalLoops, catchupMs } = await this._loadObserverSnapshot(
                this.client,
                latest.data,
                latest.seq || st.loadedSeq + 1,
                targetLoop,
                Boolean(latest.matchEnded),
                true
              );
              st.steppedLoopsSinceLoad = 0;
              console.log(
                `[GOTV Swap] activeLoop=${activeLoopBefore} snapshotMaxLoop=${totalLoops} standbyCatchupMs=${catchupMs} swapSuccess=false fallbackReason=${fallbackReason}`
              );
              // Per-PID hotkey tracking ensures same-PID reloads never invert UI state!
              if (this.proc?.pid) {
                this._syncHotkeysForPid(this.proc.pid).catch(() => {});
              }
            }
          } finally {
            st.reloading = false;
            this._emitObserverProgress(true);
          }
        } else if (policy.shouldWaitForUpdate) {
          st.waitingForUpdate = true;
          st.lastTickNs = process.hrtime.bigint();
          this._emitObserverProgress();
        } else if (policy.atSnapshotEnd && !policy.hasNewer && st.matchEnded) {
          st.waitingForUpdate = false;
          st.speed = 0;
          this._emitObserverProgress(true);
        } else if (st.speed > 0) {
          st.waitingForUpdate = false;
          // Drift-compensated monotonic hrtime pacing for smooth 1x Faster playback
          const nowNs = process.hrtime.bigint();
          const dtSec = Math.min(0.25, Math.max(0, Number(nowNs - st.lastTickNs) / 1e9));
          st.lastTickNs = nowNs;
          st.loopAccumulator += dtSec * LOOPS_PER_SEC * st.speed;

          const steps = Math.floor(st.loopAccumulator);
          if (steps >= 1) {
            const maxStep = st.snapshotLoops > 0
              ? Math.max(0, st.snapshotLoops - st.currentLoop - 2)
              : steps;
            const toStep = Math.min(steps, maxStep, 8);
            if (toStep >= 1) {
              const stepResp = await this.client.step(toStep);
              const simLoop = stepResp.step?.simulationLoop;
              if (stepResp.status === Status.ended || (typeof simLoop === 'number' && simLoop <= st.currentLoop)) {
                st.snapshotLoops = Math.max(st.snapshotLoops, st.currentLoop, 1);
                st.loopAccumulator = 0;
              } else {
                const prevLoop = st.currentLoop;
                st.currentLoop = typeof simLoop === 'number' && simLoop > st.currentLoop ? simLoop : st.currentLoop + toStep;
                st.steppedLoopsSinceLoad += Math.max(0, st.currentLoop - prevLoop);
                st.loopAccumulator -= toStep;

                // Apply initial replay-bar hotkey AFTER in_replay has rendered its first ~20 stepped loops
                // (never while still on the loading screen!)
                if (this.proc?.pid && st.initialUiAppliedForPid !== this.proc.pid && st.steppedLoopsSinceLoad >= HOTKEY_MIN_STEPPED_LOOPS) {
                  const activePid = this.proc.pid;
                  st.initialUiAppliedForPid = activePid;
                  this._syncHotkeysForPid(activePid).catch(() => {});
                }
              }
            }
          }

          // Apply followed Observer's camera smoothly if Caster is locked to an Observer
          if (st.followPeerId && st.pendingFollowCamera) {
            const target = st.pendingFollowCamera;
            st.pendingFollowCamera = null;
            const prev = st.lastAppliedFollowCamera;
            const moved = !prev || Math.hypot(target.x - prev.x, target.y - prev.y) >= 0.25;
            if (moved) {
              st.lastAppliedFollowCamera = target;
              try {
                await this.client.obsAction([{ cameraMove: { x: target.x, y: target.y } }]);
              } catch { /* non-fatal */ }
            }
          }

          // Strictly gated ObservationRaw polling (0 Hz by default!):
          // - 1-2 Hz ONLY when /caster-hud has an active client
          // - 3-4 Hz ONLY when another Spectator is actively following this Observer
          // Never overlaps RequestStep because this loop awaits sequentially.
          const now = Date.now();
          const poll = shouldPollObserverRaw(st, now);
          if (poll.shouldPoll) {
            if (poll.needCameraPoll) st.lastCameraPollAt = now;
            if (poll.needTelemetry) st.lastTelemetryAt = now;
            try {
              const obs = await this.client.observation({});
              if (obs.observation?.rawData) {
                const cam = obs.observation.rawData.camera;
                if (cam && typeof cam.x === 'number' && typeof cam.y === 'number') {
                  st.lastCamera = cam;
                  if (poll.needCameraPoll && !st.followPeerId) {
                    const prevCam = st.lastEmittedCamera;
                    if (!prevCam || Math.hypot(cam.x - prevCam.x, cam.y - prevCam.y) >= 0.25) {
                      st.lastEmittedCamera = { x: cam.x, y: cam.y };
                      this.emit('observer_camera', {
                        x: cam.x,
                        y: cam.y,
                        gameLoop: obs.observation.gameLoop || st.currentLoop,
                      });
                    }
                  }
                }
                if (poll.needTelemetry) {
                  const telem = buildBroadcastTelemetry({
                    gameLoop: obs.observation.gameLoop || st.currentLoop,
                    mapName: st.mapName,
                    playerMeta: st.playerMeta,
                    rawData: obs.observation.rawData,
                  });
                  this.emit('observer_telemetry', telem);
                }
              }
            } catch { /* non-fatal */ }
          }

          this._emitObserverProgress();
        } else {
          st.lastTickNs = process.hrtime.bigint();
          this._emitObserverProgress();
        }
      } catch {
        return;
      }

      if (this.running && !this._endedEmitted) {
        this.observerTimer = setTimeout(tick, 40);
      }
    };

    this.observerTimer = setTimeout(tick, 40);
  }

  _startMatchMonitor({ mapName, autoSaveReplay, myPlayerId }) {
    // Poll lightweight 2-byte RequestPing instead of heavy RequestObservation so SC2's main
    // game thread never hitches serializing unit/map grids during human gameplay!
    const pollOnce = async () => {
      if (!this.client || this.client.closed || this._endedEmitted) {
        return;
      }
      try {
        const pingResp = await this.client.ping();
        const status = pingResp.status;

        if (status === Status.ended || status === Status.quit) {
          this._endedEmitted = true;

          // Fetch playerResult once after the match has already ended
          let results = [];
          try {
            const obsResp = await this.client.observation({});
            results = obsResp.observation?.playerResult || [];
          } catch {
            // ignore
          }

          let replayPath = null;
          if (autoSaveReplay) {
            try {
              const repResp = await this.client.saveReplay();
              if (repResp.saveReplay?.data?.length) {
                const dir = getReplaysDir(this.projectRoot);
                const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
                const safeMap = (mapName || 'match').replace(/[^a-zA-Z0-9_-]/g, '_');
                replayPath = path.join(dir, `${stamp}_${safeMap}.SC2Replay`);
                fs.writeFileSync(replayPath, repResp.saveReplay.data);
              }
            } catch {
              // Replay save is best-effort
            }
          }

          // Gracefully quit SC2_x64.exe and ensure the OS process closes so no black screen remains.
          try {
            await this.client.quit();
          } catch {
            // ignore if SC2 already closed
          }

          await this._waitForExitOrKill(700);
          this._cleanup(true);
          this.emit('ended', {
            reason: 'match_completed',
            results,
            myPlayerId,
            replayPath,
          });
          return;
        }
      } catch {
        // SC2 may have been closed by the user
        return;
      }

      if (this.running && !this._endedEmitted) {
        this.pollTimer = setTimeout(pollOnce, 750);
      }
    };

    this.pollTimer = setTimeout(pollOnce, 750);
  }

  _waitForExitOrKill(timeoutMs = 700) {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.killed) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      proc.once('exit', finish);
      const timer = setTimeout(() => {
        this._forceKillProc(proc);
        finish();
      }, timeoutMs);
    });
  }

  _forceKillProc(proc) {
    if (!proc || proc.exitCode !== null) return;
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    if (process.platform === 'win32' && proc.pid) {
      try {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } catch {
        // ignore
      }
    }
  }

  /** Ends this match at once, at any stage of the launch, without asking SC2 to quit first. */
  async abortLaunch() {
    this._stopRequested = true;
    this._endedEmitted = true;
    const proc = this.proc;
    this._forceKillProc(proc);
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    this._cleanup(true);
  }

  async stop() {
    this._stopRequested = true;
    this._endedEmitted = true;
    if (this.client && !this.client.closed) {
      try {
        await this.client.leaveGame();
      } catch {
        // ignore
      }
      try {
        await this.client.quit();
      } catch {
        // ignore
      }
    }
    await this._waitForExitOrKill(500);
    this._cleanup(true);
  }

  _cleanup(killProc = false) {
    if (killProc && this.proc) this._forceKillProc(this.proc);
    // Only once SC2 is gone or dying: killing the helper mid-write could leave a live SC2 suspended.
    this._turnAbort?.abort();
    this._turnAbort = null;
    if (this.unlockRetryTimer) {
      clearTimeout(this.unlockRetryTimer);
      this.unlockRetryTimer = null;
    }
    if (this.unlockWatchdog) {
      this.unlockWatchdog.stop();
      this.unlockWatchdog = null;
    }
    if (this.observerTimer) {
      clearTimeout(this.observerTimer);
      this.observerTimer = null;
    }
    this._observerState = null;
    this._pidHotkeyState.clear();
    this._savingSnapshot = false;
    this._activeIsGuest = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.client) {
      this.client.close();
      this.client = null;
    }
    if (this._standbyClient) {
      this._standbyClient.close();
      this._standbyClient = null;
    }
    if (this._standbyProc) {
      this._forceKillProc(this._standbyProc);
      this._standbyProc = null;
    }
    this.proc = null;
    this.running = false;
  }
}

module.exports = {
  SC2MatchRunner,
  resolveSc2Version,
  LOOPS_PER_SEC,
  DEFAULT_GOTV_BUFFER_SECONDS,
  GOTV_BUFFER_OPTIONS,
  MIN_PRELOAD_THRESHOLD_MS,
  SINGLE_SC2_MIN_NEW_RUNWAY_SEC,
  HOTKEY_MIN_STEPPED_LOOPS,
  TELEMETRY_POLL_INTERVAL_MS,
  CAMERA_POLL_INTERVAL_MS,
  evaluateInitialGotvBuffer,
  buildObserverLaunchArgs,
  evaluateGotvBufferPolicy,
  shouldPollObserverRaw,
  buildPortConfig,
  findFreePort,
  mapRaceString,
  mapDifficultyString,
};
