'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { SC2Client } = require('./sc2Client');
const { getSupport64Dir, listBaseVersions, pickPreferredBaseVersion, getReplaysDir, applyHotkeyProfile, applyObserverInterface } = require('./detector');
const { unlockGuestNativeInput } = require('./guestInputUnlock');
const { Race, PlayerType, Difficulty, Status } = require('../proto/sc2proto');
const {
  buildBroadcastTelemetry,
  sendObserverWindowHotkey,
  swapObserverWindows,
  minimizeWindow,
} = require('./casterTelemetry');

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
    this.observerTimer = null;
    this._savingSnapshot = false;
    this._observerState = null;
    this.running = false;
    this._endedEmitted = false;
  }

  _resolveExePath() {
    const versions = listBaseVersions(this.sc2Root);
    if (!versions.length) {
      throw new Error(`No SC2_x64.exe found under ${this.sc2Root}\\Versions`);
    }
    if (this.config.sc2Version) {
      const exact = versions.find((v) => v.name === this.config.sc2Version);
      if (exact) return exact.exePath;
    }
    const preferred = pickPreferredBaseVersion(versions);
    return (preferred || versions[0]).exePath;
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
  }) {
    if (this.running) {
      throw new Error('A StarCraft II match is already running.');
    }
    this.running = true;
    this._endedEmitted = false;

    const exePath = this._resolveExePath();
    const supportDir = getSupport64Dir(this.sc2Root);
    const wsPort = await findFreePort(5000 + Math.floor(Math.random() * 200));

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
    this.emit('status', {
      phase: 'connected',
      message: `Connected to SC2 ${pingResp.ping?.gameVersion || ''} (Base ${baseBuild || '?'})`,
    });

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

    // Unlock native 3D world-space mouse input on Guest multiplayer peers (players & observers)
    // (pure `.data` dual-copy bit-10 clear; non-fatal if build is unsupported).
    if (!isHost && isMultiplayer && this.config.guestNativeInput !== false && this.proc?.pid) {
      const guestPid = this.proc.pid;
      const unlockRes = await unlockGuestNativeInput({ pid: guestPid, baseBuild });
      if (unlockRes.ok) {
        if (unlockRes.status === 'already_unlocked') {
          // Schedule one idempotent re-check in case SC2 applies the lock a frame after JoinGame
          this.unlockRetryTimer = setTimeout(() => {
            this.unlockRetryTimer = null;
            if (!this.running || this._endedEmitted || this.proc?.pid !== guestPid) return;
            unlockGuestNativeInput({ pid: guestPid, baseBuild }).catch(() => {});
          }, 500);
        }
      } else if (!unlockRes.skipped) {
        this.emit('status', {
          phase: 'warning',
          message: `Guest native input unlock skipped: ${unlockRes.error || 'unknown error'}`,
        });
      }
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
    seamlessDualBuffer = false,
    hideReplayControls = 'timeline', // 'timeline' (Ctrl+Shift+T) | 'full' (Ctrl+W) | 'none'
    playerMeta = [],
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

    this._observerState = {
      mapName,
      loadedSeq: initialSeq,
      latestKnownSeq: initialSeq,
      matchEnded: Boolean(initialMatchEnded),
      currentLoop: 0,
      snapshotLoops: 0,
      speed: initialSpeed,
      reloading: false,
      waitingForUpdate: false,
      pendingJumpLive: false,
      fetchLatestReplay,
      seamlessDualBuffer: Boolean(seamlessDualBuffer),
      hideReplayControls: hideReplayControls || 'timeline',
      playerMeta: Array.isArray(playerMeta) ? playerMeta : [],
      lastCamera: null,
      lastEmittedCamera: null,
      followPeerId: null,
      pendingFollowCamera: null,
      lastAppliedFollowCamera: null,
      standbyPreloading: false,
      standbyReady: null, // { seq, snapshotLoops, handoffLoop, matchEnded }
      lastTickAt: Date.now(),
      loopAccumulator: 0,
      lastEmitAt: 0,
      lastTelemetryAt: 0,
      lastCameraPollAt: 0,
    };

    await this._loadObserverSnapshot(this.client, initialReplayData, initialSeq, 0, Boolean(initialMatchEnded), true);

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

    // Automatically collapse/hide SC2 replay bar on launch if requested
    if (this._observerState.hideReplayControls !== 'none' && this.proc?.pid) {
      setTimeout(() => {
        if (this.running && !this._endedEmitted && this.proc?.pid) {
          sendObserverWindowHotkey(this.proc.pid, this._observerState.hideReplayControls).catch(() => {});
        }
      }, 900);
    }

    // Spawn Standby SC2 in background for zero-loading-screen seamless swaps!
    if (this._observerState.seamlessDualBuffer) {
      this._spawnStandbyObserver(exePath, supportDir).catch(() => {});
    }

    this.emit('status', {
      phase: 'observing',
      message: `Observing live on ${mapName} (${this._observerState.seamlessDualBuffer ? 'Seamless Dual-Buffer' : 'GOTV'} #${initialSeq})`,
    });
    this._emitObserverProgress(true);
    this._startObserverLoop();
    return { mode: 'live_observer', seq: initialSeq };
  }

  async _spawnStandbyObserver(exePath, supportDir) {
    if (!this.running || this._endedEmitted || this._standbyClient) return;
    const wsPort = await findFreePort(5260 + Math.floor(Math.random() * 150));
    const args = [
      '-listen', '127.0.0.1',
      '-port', String(wsPort),
      '-displayMode', '0',
      '-windowwidth', String(this.config.windowWidth || 1280),
      '-windowheight', String(this.config.windowHeight || 720),
    ];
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
      if (proc.pid) minimizeWindow(proc.pid).catch(() => {});
    } catch {
      client.close();
      this._forceKillProc(proc);
    }
  }

  async _loadObserverSnapshot(targetClient, replayData, seq, targetLoop = 0, matchEnded = false, isActive = true) {
    const st = this._observerState;
    if (!st || !targetClient || targetClient.closed) return { totalLoops: 0, reachedLoop: 0 };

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

    // Fast-forward in 500-loop chunks (~39x speed on Base98745) to resume seamlessly
    const safeTarget = totalLoops > 0 ? Math.min(targetLoop, Math.max(0, totalLoops - 2)) : targetLoop;
    let remaining = Math.max(0, Math.floor(safeTarget));
    let reachedLoop = 0;
    while (remaining > 0 && this.running && !this._endedEmitted && !targetClient.closed) {
      const chunk = Math.min(remaining, 500);
      await targetClient.step(chunk);
      reachedLoop += chunk;
      remaining -= chunk;
    }

    if (isActive) {
      st.loadedSeq = seq;
      st.snapshotLoops = totalLoops;
      st.matchEnded = st.matchEnded || Boolean(matchEnded);
      st.currentLoop = reachedLoop;
      st.lastTickAt = Date.now();
      st.loopAccumulator = 0;
    }
    return { totalLoops, reachedLoop };
  }

  async _preloadStandbySnapshot() {
    const st = this._observerState;
    if (!st || !this._standbyClient || this._standbyClient.closed || st.standbyPreloading) return;
    if (typeof st.fetchLatestReplay !== 'function') return;
    st.standbyPreloading = true;
    try {
      const latest = await st.fetchLatestReplay();
      if (!latest?.data?.length || latest.seq <= st.loadedSeq) return;
      // Fast-forward Standby to ~2.5s (56 loops) ahead of Active so handoff is zero-latency!
      const handoffLoop = Math.max(st.currentLoop + 56, 20);
      const { totalLoops, reachedLoop } = await this._loadObserverSnapshot(
        this._standbyClient,
        latest.data,
        latest.seq,
        handoffLoop,
        Boolean(latest.matchEnded),
        false
      );
      if (this.running && !this._endedEmitted) {
        st.standbyReady = {
          seq: latest.seq,
          snapshotLoops: totalLoops,
          handoffLoop: reachedLoop,
          matchEnded: Boolean(latest.matchEnded),
        };
      }
    } catch {
      st.standbyReady = null;
    } finally {
      st.standbyPreloading = false;
    }
  }

  async _executeStandbySwap() {
    const st = this._observerState;
    if (!st || !st.standbyReady || !this._standbyClient || !this._standbyProc) return false;
    const ready = st.standbyReady;
    st.standbyReady = null;

    // Sync Standby camera to Active's exact camera (x, y) before foreground swap!
    if (st.lastCamera && typeof st.lastCamera.x === 'number' && typeof st.lastCamera.y === 'number') {
      try {
        await this._standbyClient.obsAction([{ cameraMove: { x: st.lastCamera.x, y: st.lastCamera.y } }]);
      } catch { /* non-fatal */ }
    }

    // Swap OS windows seamlessly (same exact position & size, zero loading screen!)
    const oldProc = this.proc;
    const oldClient = this.client;
    const newProc = this._standbyProc;
    const newClient = this._standbyClient;

    await swapObserverWindows(oldProc?.pid, newProc?.pid);
    if (st.hideReplayControls !== 'none' && newProc?.pid) {
      sendObserverWindowHotkey(newProc.pid, st.hideReplayControls).catch(() => {});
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
    st.lastTickAt = Date.now();
    st.loopAccumulator = 0;
    this._emitObserverProgress(true);
    return true;
  }

  setReplayControlsMode(mode = 'timeline') {
    const st = this._observerState;
    if (!st) return;
    st.hideReplayControls = mode;
    if (mode !== 'none' && this.proc?.pid) {
      sendObserverWindowHotkey(this.proc.pid, mode).catch(() => {});
    }
    this._emitObserverProgress(true);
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

  notifyLiveReplayAvailable({ seq, matchEnded } = {}) {
    const st = this._observerState;
    if (!st) return;
    if (typeof seq === 'number' && seq > st.latestKnownSeq) {
      st.latestKnownSeq = seq;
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
    st.lastTickAt = Date.now();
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
    this.emit('observer_progress', {
      mapName: st.mapName,
      currentLoop: st.currentLoop,
      snapshotLoops: st.snapshotLoops,
      seq: st.loadedSeq,
      latestKnownSeq: st.latestKnownSeq,
      speed: st.speed,
      paused: st.speed === 0,
      reloading: st.reloading,
      waitingForUpdate: st.waitingForUpdate,
      matchEnded: st.matchEnded,
      seamlessDualBuffer: Boolean(st.seamlessDualBuffer && this._standbyClient),
      hideReplayControls: st.hideReplayControls,
      followPeerId: st.followPeerId || null,
    });
  }

  _startObserverLoop() {
    const LOOPS_PER_SEC = 22.4; // SC2 Faster speed

    const tick = async () => {
      const st = this._observerState;
      if (!st || !this.running || this._endedEmitted || !this.client || this.client.closed) {
        return;
      }

      try {
        const nearEnd =
          (st.snapshotLoops > 0 && st.currentLoop >= st.snapshotLoops - 6) ||
          (st.snapshotLoops === 0 && st.latestKnownSeq > st.loadedSeq);
        const hasNewer = st.latestKnownSeq > st.loadedSeq;

        // Proactively preload newer snapshot in Standby SC2 so handoff has ZERO loading screen!
        if (st.seamlessDualBuffer && hasNewer && this._standbyClient && !st.standbyPreloading && !st.standbyReady) {
          this._preloadStandbySnapshot().catch(() => {});
        }

        // Seamless instant swap when Standby has reached our upcoming handoff loop!
        if (st.standbyReady && (st.currentLoop >= st.standbyReady.handoffLoop || nearEnd) && !st.pendingJumpLive) {
          await this._executeStandbySwap();
        } else if ((st.pendingJumpLive || (nearEnd && hasNewer)) && typeof st.fetchLatestReplay === 'function') {
          const jumpingLive = st.pendingJumpLive;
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
                  targetLoop = Math.max(0, loops - 45);
                } catch {
                  targetLoop = st.currentLoop;
                }
              }
              await this._loadObserverSnapshot(
                this.client,
                latest.data,
                latest.seq || st.loadedSeq + 1,
                targetLoop,
                Boolean(latest.matchEnded),
                true
              );
              if (st.hideReplayControls !== 'none' && this.proc?.pid) {
                sendObserverWindowHotkey(this.proc.pid, st.hideReplayControls).catch(() => {});
              }
            }
          } finally {
            st.reloading = false;
            this._emitObserverProgress(true);
          }
        } else if (nearEnd && !hasNewer) {
          if (st.matchEnded) {
            st.waitingForUpdate = false;
            st.speed = 0;
            this._emitObserverProgress(true);
          } else {
            st.waitingForUpdate = true;
            st.lastTickAt = Date.now();
            this._emitObserverProgress();
          }
        } else if (st.speed > 0) {
          st.waitingForUpdate = false;
          const now = Date.now();
          const dtSec = Math.min(0.25, Math.max(0, (now - st.lastTickAt) / 1000));
          st.lastTickAt = now;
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
                // Reached actual end of this replay snapshot (even if replayInfo reported 0 loops)
                st.snapshotLoops = Math.max(st.snapshotLoops, st.currentLoop, 1);
                st.loopAccumulator = 0;
              } else {
                st.currentLoop = typeof simLoop === 'number' && simLoop > st.currentLoop ? simLoop : st.currentLoop + toStep;
                st.loopAccumulator -= toStep;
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

          // Sample live Observer raw telemetry (~2 Hz) & broadcast camera (~6 Hz when not following)
          const needTelemetry = now - st.lastTelemetryAt >= 500;
          const needCameraPoll = !st.followPeerId && (now - st.lastCameraPollAt >= 160);
          if (needTelemetry || needCameraPoll) {
            if (needCameraPoll) st.lastCameraPollAt = now;
            if (needTelemetry) st.lastTelemetryAt = now;
            try {
              const obs = await this.client.observation({});
              if (obs.observation?.rawData) {
                const cam = obs.observation.rawData.camera;
                if (cam && typeof cam.x === 'number' && typeof cam.y === 'number') {
                  st.lastCamera = cam;
                  if (!st.followPeerId) {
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
                if (needTelemetry) {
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
          st.lastTickAt = Date.now();
          this._emitObserverProgress();
        }
      } catch {
        return;
      }

      if (this.running && !this._endedEmitted) {
        this.observerTimer = setTimeout(tick, 45);
      }
    };

    this.observerTimer = setTimeout(tick, 45);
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

  async stop() {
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
    if (this.unlockRetryTimer) {
      clearTimeout(this.unlockRetryTimer);
      this.unlockRetryTimer = null;
    }
    if (this.observerTimer) {
      clearTimeout(this.observerTimer);
      this.observerTimer = null;
    }
    this._observerState = null;
    this._savingSnapshot = false;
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
    if (killProc && this.proc) {
      this._forceKillProc(this.proc);
    }
    this.proc = null;
    this.running = false;
  }
}

module.exports = {
  SC2MatchRunner,
  buildPortConfig,
  findFreePort,
  mapRaceString,
  mapDifficultyString,
};
