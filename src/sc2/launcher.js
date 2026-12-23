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
    this.pollTimer = null;
    this.unlockRetryTimer = null;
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
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.client) {
      this.client.close();
      this.client = null;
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
