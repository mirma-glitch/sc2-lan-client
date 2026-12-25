'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { SC2Client } = require('./sc2Client');
const { getSupport64Dir, listBaseVersions, pickPreferredBaseVersion, getReplaysDir, applyHotkeyProfile, applyObserverInterface } = require('./detector');
const { unlockGuestNativeInput, GuestUnlockWatchdog, formatUnlockResultPayload } = require('./guestInputUnlock');
const { DEFAULT_TURN_MS, startTurnInterval, startObserverGate, startObserverAttach } = require('./turnInterval');
const { Race, PlayerType, Difficulty, Status } = require('../proto/sc2proto');

const LOOPS_PER_SEC = 22.4; // SC2 Faster speed
const DEFAULT_GOTV_BUFFER_SECONDS = 35;
const GOTV_BUFFER_OPTIONS = [20, 35, 50];
const FORCE_CLOSE_MS = 20000; // a second request within this time kills SC2
const MIN_RELOAD_THRESHOLD_MS = 15000;
const MIN_NEW_RUNWAY_SEC = 25;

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
 * Decides when the replay fallback loads a newer snapshot: when less than max(15 s, 1.5 * last
 * load time) is left to play and the new one adds at least 25 s, or at once for Sync Live.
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
} = {}) {
  const hasNewer = latestKnownSeq > loadedSeq;
  const remainingLoops = snapshotLoops > 0 ? Math.max(0, snapshotLoops - currentLoop) : 0;
  const remainingBufferMs = (remainingLoops / LOOPS_PER_SEC) * 1000;
  const reloadThresholdMs = Math.max(MIN_RELOAD_THRESHOLD_MS, Math.round(1.5 * Math.max(0, lastCatchupMs || 0)));
  const atSnapshotEnd = snapshotLoops > 0 && currentLoop >= snapshotLoops - 6;
  const newRunwaySec = typeof latestKnownDurationSec === 'number' && latestKnownDurationSec > 0
    ? Math.max(0, latestKnownDurationSec - currentLoop / LOOPS_PER_SEC)
    : null;
  const enoughRunway = Boolean(matchEnded || pendingJumpLive || newRunwaySec === null || newRunwaySec >= MIN_NEW_RUNWAY_SEC);
  return {
    hasNewer,
    remainingBufferMs,
    reloadThresholdMs,
    atSnapshotEnd,
    enoughRunway,
    shouldReload: Boolean(pendingJumpLive || (hasNewer && enoughRunway && (atSnapshotEnd || remainingBufferMs < reloadThresholdMs))),
    shouldWaitForUpdate: Boolean(atSnapshotEnd && (!hasNewer || !enoughRunway) && !matchEnded),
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
    this.pollTimer = null;
    this.unlockRetryTimer = null;
    this.unlockWatchdog = null;
    this.observerTimer = null;
    this._savingSnapshot = false;
    this._observerState = null;
    this._activeExePath = null;
    this._activeBaseBuild = null;
    this._activeIsGuest = false;
    this.lastUnlockResult = null;
    this.running = false;
    this._endedEmitted = false;
    this._stopRequested = false;
    this._turnAbort = null; // AbortController of the running turn-interval helper
    this._turnResult = null; // its result promise
    this.nativeObserver = false; // this SC2 observes natively: no API, one resident helper
    this.observing = false; // ...and the match is running
    this._askedToCloseAt = 0;
  }

  _resolveExePath() {
    return resolveSc2Version(this.sc2Root, this.config.sc2Version).exePath;
  }

  _applyHotkeys() {
    if (!this.config.hotkeyProfile) return;
    try {
      applyHotkeyProfile(this.config.hotkeyProfile, this.projectRoot);
    } catch {
      // non-fatal
    }
  }

  _applyObserverInterface(name) {
    try {
      applyObserverInterface(name || '', this.projectRoot);
    } catch {
      // non-fatal
    }
  }

  _launchArgs(wsPort) {
    const displayMode = this.config.displayMode ?? 0;
    return [
      '-listen', '127.0.0.1',
      '-port', String(wsPort),
      '-displayMode', String(displayMode),
      ...(displayMode === 0
        ? ['-windowwidth', String(this.config.windowWidth || 1280), '-windowheight', String(this.config.windowHeight || 720)]
        : []),
    ];
  }

  /**
   * @param {object} opts
   * @param {{role:'host'|'guest'|'observer', portConfig:object}|null} [opts.native]  This SC2's
   *   part in a match with a native Observer. Needs a peer on the same `turnMs`.
   */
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
    native = null,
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

    this.nativeObserver = native?.role === 'observer';
    this._applyHotkeys();
    if (this.nativeObserver) this._applyObserverInterface(observerInterfaceName);
    const args = this._launchArgs(wsPort);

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
        this.emit('ended', { reason: this.nativeObserver ? 'observer_closed' : 'process_exit', code, results: [] });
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
      if (!this.pollTimer && !(this.nativeObserver && this.lastUnlockResult)) {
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

    this._closesFreely = Boolean(native?.lobbyOpen); // a viewer: no player waits for this SC2
    await native?.lobbyOpen;
    if (this._endedEmitted) throw new Error('Launch was cancelled');

    const watchesStart = native && native.role !== 'guest';
    if (watchesStart || turnMs !== DEFAULT_TURN_MS) await this._armHelper(turnMs, baseBuild, native?.role);

    const isMultiplayer = slots.filter((s) => s.type === 'human').length > 1;

    // Step 1: Host sends RequestCreateGame
    if (isHost) {
      const playerSetup = slots
        .filter((s) => s.type === 'human' || s.type === 'ai') // never an observer: SC2 refuses it here
        .map((s) => {
          if (s.type === 'human') {
            return {
              type: PlayerType.Participant,
              race: mapRaceString(s.race),
              playerName: s.name || 'Player',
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

      if (native?.role !== 'host') this.emit('created', { mapName });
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
      race: mapRaceString(mySlot.race), // an Observer joins like a player; its helper sets the role
    };

    const ports = native?.portConfig || portConfig;
    if (isMultiplayer && ports) {
      joinOpts.sharedPort = ports.sharedPort;
      joinOpts.serverPorts = ports.serverPorts;
      joinOpts.clientPorts = ports.clientPorts;
      joinOpts.hostIp = hostIp;
    }

    const joined = this._join(joinOpts);
    if (this.nativeObserver) return this._observeNatively(joined, mapName);
    if (native?.role === 'host') {
      // The lobby exists only once Host has joined, and nobody may join before it is held.
      joined.catch(() => {});
      await Promise.race([this._gateHeld, joined.then(() => this._gateHeld)]);
      this.emit('created', { mapName });
    }
    const joinResp = await joined;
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

  async _join(joinOpts) {
    const resp = await this.client.joinGame(joinOpts);
    if (resp.joinGame?.error) {
      throw new Error(`JoinGame failed: ${resp.joinGame.errorName} ${resp.joinGame.errorDetails || ''}`);
    }
    if (resp.errors?.length) throw new Error(`JoinGame error: ${resp.errors.join('; ')}`);
    return resp;
  }

  /**
   * From the match start on, this SC2 answers no API request, so nothing may wait for one. Its
   * helper stays until SC2 exits, and closing it means ending the process.
   */
  async _observeNatively(joined, mapName) {
    joined.catch(() => {}); // the reply may never come
    const ended = this._turnResult.then((res) => {
      throw new Error(res.error || 'SC2 was closed before the match started');
    });
    ended.catch(() => {});
    const sound = await Promise.race([this._attached, ended, joined.then(() => this._attached)]);
    this.observing = true;
    this.emit('status', {
      phase: 'in_game',
      message: `Observing ${mapName} live${sound ? '' : ' (no sound: SC2 refused that setting)'}`,
    });
    this._turnResult.then(async (res) => {
      if (this._endedEmitted) return;
      // The helper gave up, but SC2 may just be exiting; 'exit' then reports it as closed.
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      if (this._endedEmitted) return;
      await this.abortLaunch();
      const left = res.status === 'left'; // through SC2's own menu
      this.emit('ended', { reason: left ? 'observer_closed' : 'observer_failed', error: left ? null : res.error, results: [] });
    });
    return { playerId: null };
  }

  /**
   * Starts the helper for this SC2's role and waits until it watches the process, so that no
   * session can exist before CreateGame/JoinGame is sent. Emits one `turn_result`, as early as it
   * is known. Exactly one helper may touch an SC2 at a time.
   * @param {'host'|'guest'|'observer'|undefined} role
   */
  async _armHelper(turnMs, baseBuild, role) {
    this.emit('status', { phase: 'connected', message: role && role !== 'guest' ? 'Preparing the native observer...' : `Preparing ${turnMs} ms turns for this connection...` });
    this._turnAbort = new AbortController();
    let held;
    let attached;
    this._gateHeld = new Promise((resolve) => { held = resolve; });
    this._attached = new Promise((resolve) => { attached = resolve; });
    let reported = false;
    const report = (res) => {
      if (reported) return;
      reported = true;
      this.emit('turn_result', { ...res, cancelled: Boolean(!res.ok && this._stopRequested) });
    };
    const start = { host: startObserverGate, observer: startObserverAttach }[role] || startTurnInterval;
    const { armed, result } = start({
      pid: this.proc?.pid,
      baseBuild,
      turnMs,
      signal: this._turnAbort.signal,
      onEvent: (e) => {
        if (e.event === 'held') held();
        else if (e.event === 'turn') report({ ok: true, status: 'verified', turnMs, turnFixed: e.turnFixed, error: null });
        else if (e.event === 'attached') attached(e.sound);
        else if (e.event === 'unlock') {
          this.lastUnlockResult = formatUnlockResultPayload(e);
          this.emit('unlock_result', this.lastUnlockResult);
        }
      },
    });
    this._turnResult = result.then((res) => {
      report(role === 'observer' ? { ...res, ok: false, error: res.error || 'SC2 was closed' } : res);
      return res;
    });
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
    if (this.nativeObserver) {
      // The resident helper re-checks the unlock every 10 s by itself, and a second helper must not run.
      if (!this.lastUnlockResult) throw new Error('The match has not started yet.');
      this.emit('unlock_result', this.lastUnlockResult);
      return this.lastUnlockResult;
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
   * Fallback for spectators without a native view: one SC2 plays replay snapshots of the running
   * match, some seconds behind, and loads a newer one when it runs out.
   */
  async launchLiveObserver({
    mapName,
    observerInterfaceName = '',
    initialReplayData,
    initialSeq = 1,
    initialMatchEnded = false,
    fetchLatestReplay,
    initialSpeed = 1,
    bufferSeconds = DEFAULT_GOTV_BUFFER_SECONDS,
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

    this._applyHotkeys();
    this._applyObserverInterface(observerInterfaceName);
    const args = this._launchArgs(wsPort);

    this.emit('status', { phase: 'spawning', message: `Launching SC2 Live Observer...` });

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
      lastTickNs: process.hrtime.bigint(),
      loopAccumulator: 0,
      lastEmitAt: 0,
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

    await this._loadObserverSnapshot(this.client, initialReplayData, initialSeq, initialTargetLoop, Boolean(initialMatchEnded));

    this.emit('status', {
      phase: 'observing',
      message: `Observing live on ${mapName} (delayed replay, ${safeBufferSec} s buffer)`,
    });
    this._emitObserverProgress(true);
    this._startObserverLoop();
    return { mode: 'live_observer', seq: initialSeq };
  }

  async _loadObserverSnapshot(targetClient, replayData, seq, targetLoop = 0, matchEnded = false) {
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

    st.loadedSeq = seq;
    st.snapshotLoops = totalLoops;
    st.matchEnded = st.matchEnded || Boolean(matchEnded);
    st.currentLoop = reachedLoop;
    st.lastTickNs = process.hrtime.bigint();
    st.loopAccumulator = 0;
    return { totalLoops, reachedLoop, catchupMs };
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
    });
  }

  _startObserverLoop() {
    const tick = async () => {
      const st = this._observerState;
      if (!st || !this.running || this._endedEmitted || !this.client || this.client.closed) {
        return;
      }

      try {
        const policy = evaluateGotvBufferPolicy({
          currentLoop: st.currentLoop,
          snapshotLoops: st.snapshotLoops,
          loadedSeq: st.loadedSeq,
          latestKnownSeq: st.latestKnownSeq,
          latestKnownDurationSec: st.latestKnownDurationSec,
          lastCatchupMs: st.lastCatchupMs,
          pendingJumpLive: st.pendingJumpLive,
          matchEnded: st.matchEnded,
        });

        if (policy.shouldReload && typeof st.fetchLatestReplay === 'function') {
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
                  const bufLoops = Math.round(st.bufferSeconds * LOOPS_PER_SEC);
                  targetLoop = loops > bufLoops ? loops - bufLoops : Math.max(0, loops - 45);
                } catch {
                  targetLoop = st.currentLoop;
                }
              }
              await this._loadObserverSnapshot(this.client, latest.data, latest.seq || st.loadedSeq + 1, targetLoop, Boolean(latest.matchEnded));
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
                st.currentLoop = typeof simLoop === 'number' && simLoop > st.currentLoop ? simLoop : st.currentLoop + toStep;
                st.loopAccumulator -= toStep;
              }
            }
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

  /**
   * Asks a native Observer's SC2 to close, as Alt+F4 does; the user confirms it in SC2. It then
   * leaves the match properly. If it is killed instead, both players freeze for 15 s.
   * @returns {boolean} false: not observing, or the user already asked and wants to force it
   */
  askToClose() {
    if (!this.observing || this._closesFreely || !this.proc?.pid || Date.now() - this._askedToCloseAt < FORCE_CLOSE_MS) return false;
    this._askedToCloseAt = Date.now();
    execFile('taskkill', ['/PID', String(this.proc.pid)], { windowsHide: true, timeout: 5000 }, () => {}); // no /F
    return true;
  }

  async stop() {
    if (this.nativeObserver) return this.abortLaunch(); // it would not answer leaveGame or quit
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
    return undefined;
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
  evaluateInitialGotvBuffer,
  evaluateGotvBufferPolicy,
  buildPortConfig,
  findFreePort,
  mapRaceString,
  mapDifficultyString,
};
