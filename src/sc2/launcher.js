'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { SC2Client } = require('./sc2Client');
const { getSupport64Dir, listBaseVersions, pickPreferredBaseVersion, getReplaysDir, applyHotkeyProfile, applyObserverInterface } = require('./detector');
const { prepareProfile } = require('./settingsProfile');
const { unlockGuestNativeInput, GuestUnlockWatchdog, formatUnlockResultPayload, describeUnlockFailure } = require('./guestInputUnlock');
const { DEFAULT_TURN_MS, startTurnInterval, startObserverGate, startObserverAttach } = require('./turnInterval');
const { ResultScreen, GameClock, DEFAULT_PORT, whereIs } = require('./resultScreen');
const { StallNotice } = require('../net/connectionHealth');
const { WaitingWindow } = require('./waitingWindow');
const { MatchEndWatch } = require('./matchEnd');
const { checkReplay } = require('../replay/replayFile');
const { Race, PlayerType, Difficulty, Status } = require('../proto/sc2proto');

// Once the player has left the result screen or pressed Stop, SC2 has to be gone within 5 seconds: in
// exclusive fullscreen a leftover SC2 is a black screen that covers everything else.
const RESULT_MS = 3000;
const SAVE_REPLAY_MS = 10000;
const REPLAY_TRIES = 30; // right after the end SC2 can answer without a replay, and have it 0.1 s later
const REPLAY_AGAIN_MS = 100; // after a surrender there is only about 0.7 s for all of it
const FRAMES_EVERY_MS = 750;
const QUIT_MS = 2000; // to answer the quit request
const QUIT_EXIT_MS = 1500; // from then on, to be gone
const LEAVE_MS = 3000;
const STOP_SAVE_MS = 3000; // after Stop, a replay that is being saved gets this long
const STOP_END_MS = 4500; // after Stop, a finished match is closed by then, saving included
const SC2_SILENT_MS = 4000; // it answers a ping within one frame
const RESULT_POLL_MS = 500;
const LEFT_POLL_MS = 125; // once SC2 seems to be black
const RESULT_PING_MS = 3000;
const API_LOST_MS = 5000; // SC2 closes its API shortly before it exits
const FORCE_CLOSE_MS = 20000; // a second request within this time kills SC2

// Ports that Node's fetch and WebSocket, like every browser, refuse to connect to ("bad port", see
// https://fetch.spec.whatwg.org/#port-blocking). Only those a search can reach.
const BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** The first free port from `startPort` on that a WebSocket can be opened to. */
function findFreePort(startPort = 5000, host = '0.0.0.0') {
  if (BLOCKED_PORTS.has(startPort)) return findFreePort(startPort + 1, host);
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
 * Writes a file that is complete as soon as it has its name, and never replaces another one: two SC2s
 * can save the same map in the same second, also from two copies of the app. The ".part" file, which
 * only one of them can create, reserves the name until then.
 * @returns {string} its path, with "_2", "_3", ... if the name was taken
 */
function writeNewFile(base, ext, data) {
  let lastError;
  for (let i = 1; i <= 100; i++) {
    const file = `${base}${i > 1 ? `_${i}` : ''}${ext}`;
    const partial = `${file}.part`;
    let fd;
    try {
      fd = fs.openSync(partial, 'wx');
    } catch (err) {
      // Taken. Windows says EPERM, EACCES or EBUSY for one that is just being renamed or deleted.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      lastError = err;
      continue;
    }
    let mine = true; // after the rename, a file of this name is somebody else's
    try {
      try {
        if (fs.existsSync(file)) continue;
        fs.writeFileSync(fd, data);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(partial, file);
      mine = false;
      return file;
    } finally {
      if (mine) fs.rmSync(partial, { force: true });
    }
  }
  throw lastError || new Error('no free file name');
}

function replayBaseName(mapName) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${stamp}_${(mapName || 'match').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/**
 * Manages launching SC2_x64.exe, connecting via s2clientprotocol,
 * creating/joining a LAN match, monitoring match completion, and saving replays.
 *
 * The end of a match, each at most once and in this order:
 *  - `decided` ({ results, myPlayerId }): the match is over. SC2 stays open on the result screen.
 *  - `replay` ({ replayPath, error }): saved, or why not. Only if it was to be saved.
 *  - `ended` ({ reason, results, myPlayerId, replayPath }): SC2 is gone. Comes alone, without the
 *    others, if SC2 was closed during the match, and not at all after stop() during the match.
 */
class SC2MatchRunner extends EventEmitter {
  constructor({ sc2Root, projectRoot, config }) {
    super();
    this.sc2Root = sc2Root;
    this.projectRoot = projectRoot;
    this.config = config;
    this.proc = null;
    this.client = null;
    this._endWatch = null; // MatchEndWatch, from the match start on
    this._framesAt = -Infinity; // see _timeFrames()
    this.unlockRetryTimer = null;
    this.unlockWatchdog = null;
    this._activeExePath = null;
    this._activeBaseBuild = null;
    this._activeIsGuest = false;
    this.lastUnlockResult = null;
    this.running = false;
    this.timing = null; // TimingController of this match, if it goes through a tunnel
    this._endedEmitted = false;
    this._stopRequested = false;
    this._stopAt = null; // when stop() was called
    this._stopSignal = new Promise((resolve) => { this._signalStop = resolve; });
    this._finishing = null; // from the end of the match until SC2 is gone; never rejects
    this._finished = false; // `ended` has been sent after that
    this.link = null; // { lastSentAt }: the tunnel that this SC2's match goes through, if any
    this.peerName = null; // the other player, for messages
    this._stall = null; // StallNotice of a match through a tunnel
    this._waiting = null; // WaitingWindow for it
    this._clockPorts = [DEFAULT_PORT];
    this._clock = null;
    this._turnAbort = null; // AbortController of the running turn-interval helper
    this._turnResult = null; // its result promise
    this.nativeObserver = false; // this SC2 observes natively: no API, one resident helper
    this.observing = false; // ...and the match is running
    this._askedToCloseAt = 0;
    this._gameDocsDir = null; // SC2's settings folder, if the app has its own
  }

  /** @returns {object} the environment for SC2: with its own settings folder where possible */
  _prepareSettings(profile = prepareProfile(this.projectRoot)) {
    this._gameDocsDir = profile.docsDir;
    if (profile.status !== 'kept') {
      const detail = {
        imported: 'Copied your Battle.net StarCraft II settings for LAN games.',
        not_found: 'No Battle.net StarCraft II settings found; SC2 starts with its defaults.',
        unavailable: `SC2 uses its normal settings folder, so hotkeys and observer mods chosen in the app do not apply. Reason: ${profile.fallbackReason}`,
        failed: 'Could not copy your Battle.net StarCraft II settings. Try the import in Settings.',
      }[profile.status];
      this.emit('status', { phase: 'preparing', message: profile.error ? `${detail} (${profile.error})` : detail });
    }
    return profile.home ? { ...process.env, USERPROFILE: profile.home } : process.env;
  }

  _resolveExePath() {
    return resolveSc2Version(this.sc2Root, this.config.sc2Version).exePath;
  }

  _applyHotkeys() {
    if (!this.config.hotkeyProfile) return;
    try {
      applyHotkeyProfile(this.config.hotkeyProfile, this.projectRoot, this._gameDocsDir);
    } catch {
      // non-fatal
    }
  }

  _applyObserverInterface(name, sourcePath) {
    try {
      applyObserverInterface(name || '', this.projectRoot, sourcePath, this._gameDocsDir);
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
      // Another SC2 has the usual port of the status page: one of its own (works on build 98745).
      ...(this._ownClockPort ? ['-clientapi', `127.0.0.1:${this._ownClockPort}`] : []),
    ];
  }

  /** The usual port of the status page stays the first choice, because stream overlays read it too. */
  async _chooseClockPort(findPort = findFreePort) {
    if (await findPort(DEFAULT_PORT, '127.0.0.1') === DEFAULT_PORT) return;
    this._ownClockPort = await findPort(DEFAULT_PORT + 1 + Math.floor(Math.random() * 200), '127.0.0.1');
    this._clockPorts = [this._ownClockPort, DEFAULT_PORT];
  }

  /** Starts SC2 and connects to its API. @param {() => void} [beforeStart]  once its settings folder is known */
  async _startSc2(beforeStart = () => {}) {
    if (this.running) {
      throw new Error('A StarCraft II match is already running.');
    }
    if (this._endedEmitted) throw new Error('Launch was cancelled');
    this.running = true;

    const exePath = this._resolveExePath();
    const supportDir = getSupport64Dir(this.sc2Root);
    const wsPort = await findFreePort(5000 + Math.floor(Math.random() * 200));
    await this._chooseClockPort();
    if (this._endedEmitted) throw new Error('Launch was cancelled');

    const env = this._prepareSettings();
    this._applyHotkeys();
    beforeStart();
    const args = this._launchArgs(wsPort);

    this.emit('status', { phase: 'spawning', message: `Launching SC2_x64.exe (API port ${wsPort})...` });

    this.proc = spawn(exePath, args, {
      cwd: supportDir,
      env,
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
      if (!this._endWatch && !(this.nativeObserver && this.lastUnlockResult)) {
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
    return { exePath, baseBuild };
  }

  /** The SC2_x64.exe in use, once it answers. */
  get exePath() {
    return this._activeExePath;
  }

  /** For resumePlayer.js, which loads the match by itself: a started SC2 with nothing in it yet. */
  async startForResume({ observer = false, observerInterfaceName = '', observerInterfacePath = '' } = {}) {
    const { baseBuild } = await this._startSc2(() => {
      this.nativeObserver = observer;
      if (observer) this._applyObserverInterface(observerInterfaceName, observerInterfacePath);
    });
    if (this._endedEmitted) throw new Error('Launch was cancelled');
    return { pid: this.proc.pid, baseBuild, client: this.client };
  }

  /** The resumed match is live: from here on it ends like any other. SC2 cannot save a replay of it. */
  monitorResumed({ mapName, myPlayerId }) {
    this._startMatchMonitor({ mapName, autoSaveReplay: false, myPlayerId });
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
    observerInterfacePath = '',
    turnMs = DEFAULT_TURN_MS,
    native = null,
  }) {
    const { exePath, baseBuild } = await this._startSc2(() => {
      this.nativeObserver = native?.role === 'observer';
      if (this.nativeObserver) this._applyObserverInterface(observerInterfaceName, observerInterfacePath);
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
              message: describeUnlockFailure(payload),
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

  _createWaitingWindow(opts) { return new WaitingWindow(opts); }

  /** Nothing may end the match, or ask SC2 about its end, while its -listen value is cleared. */
  async _settleNotice() {
    this._stall?.stop();
    await this._waiting?.settle();
  }

  /** Tells this player, in the game itself, why it stands still. Players on one PC have no tunnel to watch. */
  _watchConnection() {
    if (!this.link?.health) return;
    this._answeredAt = Date.now();
    const { proc } = this;
    this._waiting = this._createWaitingWindow({
      pid: proc?.pid,
      baseBuild: this._activeBaseBuild,
      alive: () => Boolean(proc?.pid) && (proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null,
    });
    this._stall = new StallNotice({
      link: this.link,
      peerName: this.peerName,
      openWindow: () => this._waiting.open(),
      draw: (lines, { above }) => this.client.drawText(lines.map((text, i) => ({
        text, x: above ? 0.31 : 0.36, y: (above ? 0.02 : 0.08) + i * 0.04, size: i || above ? 18 : 22, color: i ? [255, 255, 255] : [255, 210, 60],
      }))),
      sc2Answers: () => Date.now() - this._answeredAt < SC2_SILENT_MS,
      onChange: (state) => this.emit('connection', state),
    });
    this._stall.start();
  }

  _startMatchMonitor({ mapName, autoSaveReplay, myPlayerId }) {
    this._watchConnection();
    const { client } = this;
    this._endWatch = new MatchEndWatch({
      ping: () => client.ping(), // 2 bytes, no work for SC2; an observation would make it stutter
      closed: () => client.closed,
      health: this.link?.health ?? null,
      onAnswer: () => { this._answeredAt = Date.now(); },
      between: () => this._timeFrames(),
      onEnded: () => {
        if (this._endedEmitted) return; // stopped meanwhile
        this._endedEmitted = true;
        this._finishing = this._finishMatch({ mapName, autoSaveReplay, myPlayerId })
          .catch((err) => console.error('[SC2 LAN Client] The end of the match:', err));
      },
      onLost: () => { // 'exit' reports the end; without one, SC2 hangs
        if (!this._endedEmitted) this._waitForExitOrKill(API_LOST_MS);
      },
    });
    this._endWatch.start();
  }

  /** Listeners write files and talk to the lobby. Whatever fails there, SC2 still gets closed. */
  _tell(event, info) {
    try {
      this.emit(event, info);
    } catch (err) {
      console.error(`[SC2 LAN Client] After the match (${event}):`, err);
    }
  }

  /** From the end of the match until SC2 is gone. */
  async _finishMatch({ mapName, autoSaveReplay, myPlayerId }) {
    const { client } = this;
    this.timing?.end(); // what follows is not the match any more
    await this._settleNotice();
    let results = [];
    try {
      const obsResp = await this._unlessStopped(client.observation({}, RESULT_MS)); // only now: later it can crash SC2
      results = obsResp.observation?.playerResult || [];
    } catch {
      // the match is over all the same
    }
    this._tell('decided', { results, myPlayerId });

    let replayPath = null;
    if (autoSaveReplay) {
      let error = null;
      try {
        replayPath = await this._saveReplay(client, mapName);
      } catch (err) {
        error = err.message || 'unknown error';
      }
      this._tell('replay', { replayPath, error });
    }

    if (!this._stopRequested) {
      const outcome = results.find((r) => r.playerId === myPlayerId)?.resultName || 'Match over';
      this._tell('status', { phase: 'ended', message: `${outcome}! Leave the match in StarCraft II when you are done.` });
      const why = await this._waitUntilResultClosed(client);
      if (why) console.log(`[SC2 LAN Client] Closing StarCraft II: ${why}`);
    }
    // Started through the API, SC2 has no menus to go back to: only a black screen would remain.
    await this._quitOrKill(this._stopAt === null ? undefined : this._stopAt + STOP_END_MS - Date.now());
    this._cleanup(true);
    this._finished = true;
    this._tell('ended', { reason: 'match_completed', results, myPlayerId, replayPath });
  }

  /** The answer, or an error a few seconds after stop() if SC2 has not answered by then. */
  _unlessStopped(promise) {
    const tooLate = this._stopSignal.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('StarCraft II did not answer in time')), Math.max(0, this._stopAt + STOP_SAVE_MS - Date.now()));
      timer.unref?.();
    }));
    return Promise.race([promise, tooLate]);
  }

  /** @returns {Promise<string>} its path. Under its final name there is never a half-written replay. */
  async _saveReplay(client, mapName) {
    const until = Date.now() + SAVE_REPLAY_MS;
    for (let tries = 1; ; tries++) {
      const { saveReplay, errors } = await this._unlessStopped(client.saveReplay(Math.max(1, until - Date.now())));
      if (errors?.length) throw new Error(errors.join('; ')); // it says that there is none
      const data = saveReplay?.data;
      const problem = data?.length ? checkReplay(data) : 'StarCraft II returned no replay';
      if (!problem) return writeNewFile(path.join(getReplaysDir(this.projectRoot), replayBaseName(mapName)), '.SC2Replay', data);
      if (tries >= REPLAY_TRIES || Date.now() + REPLAY_AGAIN_MS >= until) throw new Error(problem);
      await this._unlessStopped(new Promise((resolve) => { setTimeout(resolve, REPLAY_AGAIN_MS); }));
    }
  }

  /** Resolves once the player has left the result screen (see resultScreen.js), closed SC2, or pressed Stop. */
  async _waitUntilResultClosed(client) {
    const screen = new ResultScreen(Date.now());
    const see = async () => {
      let status = null;
      try {
        ({ status } = await client.ping(RESULT_PING_MS));
      } catch { /* slow, or gone: then the client is closed */ }
      const clock = await this._readGameClock();
      if (status === Status.ended && screen.wantsToAsk(Date.now())) await ask();
      return { status, clock };
    };
    const ask = async () => {
      const at = Date.now();
      let where = null;
      try {
        where = whereIs(await client.saveReplay(RESULT_PING_MS));
      } catch { /* slow, or gone */ }
      screen.answered(where, Date.now(), Date.now() - at);
    };
    while (this.running && !this._stopRequested && !client.closed) {
      const seen = await Promise.race([this._stopSignal, see()]); // Stop never waits for SC2's answers
      if (!seen || client.closed) return null;
      const why = screen.look({ ...seen, now: Date.now(), sentAt: this.link ? this.link.lastSentAt : null });
      if (why) return why;
      await Promise.race([this._stopSignal, new Promise((resolve) => { setTimeout(resolve, screen.goneSince === null ? RESULT_POLL_MS : LEFT_POLL_MS); })]);
    }
    return null;
  }

  /** Seconds on this SC2's game clock, or null. Never another SC2's. */
  _readGameClock() {
    this._clock ??= new GameClock({ pid: this.proc?.pid, ports: this._clockPorts });
    return this._clock.read();
  }

  /** Only for the timing report, which is off by default: three more pings in a row, each answered with a frame of its own. */
  async _timeFrames() {
    const { client, timing } = this;
    if (!timing?.watching || !client || this._timingFrames) return;
    if (performance.now() - this._framesAt < FRAMES_EVERY_MS) return; // however often the end is asked for
    this._framesAt = performance.now();
    this._timingFrames = true; // one series at a time, however slowly SC2 answers
    try {
      let last = performance.now();
      for (let i = 0; i < 3 && !this._endedEmitted && !this._endWatch?.urgent; i++) {
        await client.ping();
        const now = performance.now();
        timing.frameGap(now - last);
        last = now;
      }
    } catch { /* SC2 is closing, or did not answer: no frame time */ } finally {
      this._timingFrames = false;
    }
  }

  /** Asks SC2 to quit, and ends the process if it does not. Always settles within `limitMs` or a few seconds. */
  async _quitOrKill(limitMs = QUIT_MS + QUIT_EXIT_MS) {
    const until = Date.now() + limitMs;
    try {
      await this.client?.quit(Math.min(QUIT_MS, Math.max(0, limitMs)));
    } catch {
      // closing already, or not answering
    }
    await this._waitForExitOrKill(Math.min(QUIT_EXIT_MS, Math.max(0, until - Date.now())));
  }

  _waitForExitOrKill(timeoutMs = QUIT_EXIT_MS) {
    const proc = this.proc;
    if (!proc || (proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) {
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
    this._requestStop();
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

  /** The match has ended by itself, but `ended` is still to come: the result is open, or being closed. */
  get matchOver() {
    return this._finishing !== null && !this._finished;
  }

  _requestStop() {
    this._stopRequested = true;
    this._stopAt ??= Date.now();
    this._signalStop();
  }

  /** Ends the match, or closes the result screen. A replay that is being saved may finish, within limits. */
  async stop() {
    if (this.nativeObserver) return this.abortLaunch(); // it would not answer leaveGame or quit
    this._requestStop();
    if (this._finishing) return this._finishing; // it closes SC2 and reports the result
    this._endedEmitted = true;
    this._endWatch?.stop();
    await this._settleNotice();
    if (this.client && !this.client.closed) {
      try {
        await this.client.leaveGame(LEAVE_MS);
      } catch {
        // ignore
      }
    }
    await this._quitOrKill();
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
    this._activeIsGuest = false;
    this._stall?.stop();
    this._stall = null;
    this._waiting?.settle();
    this._waiting = null;
    this._endWatch?.stop();
    this._endWatch = null;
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
  writeNewFile,
  replayBaseName,
  resolveSc2Version,
  buildPortConfig,
  findFreePort,
  mapRaceString,
  mapDifficultyString,
};
