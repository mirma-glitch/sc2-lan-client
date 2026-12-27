'use strict';

const fs = require('fs');
const { EventEmitter } = require('events');
const { ResumeHelper } = require('./resumeHelper');
const { unlockGuestNativeInput, GuestUnlockWatchdog, describeUnlockFailure, verifySc2BinaryHash, getBuildProfile } = require('./guestInputUnlock');
const { readReplay, resumeBlocker, toSteppedReplay, LOOPS_PER_SECOND } = require('../replay/replayFile');

const QUIET_POLL_MS = 10;
const QUIET_LIMIT_MS = 15000;
const LOAD_MS = 185000; // the other player's SC2 may still be starting
const PLAYBACK_MS = 15 * 60 * 1000; // the helper itself stops after 15 s without progress
const UNLOCK_TRIES = 10; // the input state can still be settling right after the takeover
const UNLOCK_RETRY_MS = 300;

/** Nothing a new try could fix. */
class FatalResumeError extends Error {
  constructor(message) {
    super(message);
    this.fatal = true;
  }
}

const clock = (loop) => {
  const s = Math.floor(loop / LOOPS_PER_SECOND);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * One player's PC while a replay is resumed: its SC2, its memory helper and its end of the tunnel.
 * The lobby host's ResumeCoordinator calls the same steps, through call(), on both PCs.
 *
 * It stands in for the SC2MatchRunner towards the server: `status`, `unlock_result`, `ended`,
 * `decided`, matchOver, stop(), abortLaunch(). `ended` comes only for a match that has gone live; before that, `lost`
 * says that this PC cannot go on, and `cancelled` that the user stopped it here. Every try gets a new SC2 process.
 */
class ResumePlayer extends EventEmitter {
  /**
   * @param {object} opts
   * @param {() => SC2MatchRunner} opts.createRunner
   * @param {1|2} opts.playerId  the player of the replay; 1 is always the SC2 Match Host
   * @param {SC2Tunnel} opts.tunnel  with a TurnBarrier
   */
  constructor({
    createRunner, tunnel, playerId, playerName, replayPath, mapPath, mapName, portConfig, targetLoop,
    unlockInput = true, createHelper = (opts) => new ResumeHelper(opts), unlockFn = unlockGuestNativeInput, verifyHash = verifySc2BinaryHash,
  }) {
    super();
    Object.assign(this, {
      createRunner, tunnel, playerId, playerName, replayPath, mapPath, mapName, portConfig, targetLoop,
      unlockInput, _createHelper: createHelper, _unlockFn: unlockFn, _verifyHash: verifyHash,
    });
    this.isSc2Host = playerId === 1;
    this.live = false;
    this.lastUnlockResult = null;
    this.watchdog = null;
    this._runner = null;
    this._helper = null;
    this._closed = false;
    this._memory = Promise.resolve(); // end of the queue of memory operations
    this._steps = {
      start: this._start, load: this._load, join: this._join, step: this._step, report: this._report,
      hold: this._hold, bulkOn: this._bulkOn, waitStop: this._waitStop, bulkOff: this._bulkOff, release: this._release,
      takeOver: this._takeOver, unlock: this._unlock, setLive: this._setLive, countdown: this._countdown, go: this._go,
      reset: this._reset,
    };
  }

  get running() {
    return Boolean(this._runner?.running);
  }

  /** See SC2MatchRunner. */
  get matchOver() {
    return Boolean(this._runner?.matchOver);
  }

  /** Runs one step. `name` and `args` can come from another PC. */
  async call(name, args = {}) {
    if (this._closed) throw new FatalResumeError('The resumed match was cancelled');
    if (this.live) throw new FatalResumeError('The match is live already');
    if (!Object.hasOwn(this._steps, name)) throw new FatalResumeError('Unknown step: both players need the same app version');
    return this._steps[name].call(this, args || {});
  }

  _status(phase, message) {
    this.emit('status', { phase, message });
  }

  /** Two helpers must never work on one SC2 at the same time. */
  _exclusive(fn) {
    const run = this._memory.then(fn);
    this._memory = run.catch(() => {});
    return run;
  }

  _ask(cmd, args, timeoutMs) {
    const helper = this._helper;
    if (!helper) return Promise.reject(new Error('SC2 is not running'));
    return this._exclusive(() => helper.ask(cmd, args, timeoutMs));
  }

  // --- Steps ---

  async _start() {
    this._replay = this._loadReplay();
    this._status('spawning', 'Launching StarCraft II to resume the replay...');
    const runner = this.createRunner();
    this._runner = runner;
    runner.on('ended', (info) => this._onSc2Ended(runner, info));
    runner.on('decided', (info) => {
      if (this._runner !== runner) return;
      this.watchdog?.stop(); // nothing to unlock on a result screen
      this.emit('decided', info);
    });
    runner.on('connection', (state) => this.emit('connection', state));
    runner.on('error', (err) => this._lost(runner, err.message));
    runner.on('status', (st) => { if (st.phase !== 'connecting' && st.phase !== 'spawning') this.emit('status', st); });
    const { pid, baseBuild, client } = await runner.startForResume();
    this._client = client;
    this._target = { pid, baseBuild, sc2ExePath: runner.exePath };
    const profile = getBuildProfile(baseBuild);
    if (!profile?.resumeTurnMs) throw new FatalResumeError(`StarCraft II build ${baseBuild} cannot resume replays`);
    const hash = this._verifyHash({ sc2ExePath: runner.exePath, profile });
    if (!hash.ok) throw new FatalResumeError('SC2_x64.exe does not match the verified build');

    this._helper = this._createHelper({
      pid,
      baseBuild,
      onProgress: (loop) => this._status('preparing', `Playing back to ${clock(this.targetLoop)}: ${Math.floor((100 * loop) / this.targetLoop)}%`),
    });
    await this._helper.start();
  }

  async _load() {
    this._status('preparing', 'Loading the replay...');
    const resp = await this._client.warmstartGame({ replayData: this._replay, playerId: this.playerId, isHost: this.isSc2Host, mapData: fs.readFileSync(this.mapPath) });
    this._check(resp, 'warmstartGame', 'load the replay');
  }

  _loadReplay() {
    try {
      const file = fs.readFileSync(this.replayPath);
      const info = readReplay(file);
      const blocker = resumeBlocker(info);
      if (blocker) throw new Error(blocker);
      if (!(this.targetLoop > 0 && this.targetLoop < info.loops)) throw new Error('that moment is not in the replay');
      return toSteppedReplay(file);
    } catch (err) {
      throw new FatalResumeError(`This replay cannot be resumed: ${err.message}`);
    }
  }

  _check(resp, field, what) {
    const error = resp[field]?.error;
    if (error || resp.errors?.length) {
      throw new Error(`StarCraft II could not ${what}: ${[error, resp[field]?.errorDetails, ...(resp.errors || [])].filter(Boolean).join(' ')}`);
    }
  }

  async _join() {
    this._status('joining', 'Loading the map (waiting for the other player)...');
    // Before the first turn, every turn must be worth one loop on both PCs, or they can start apart.
    const armed = this._ask('arm', {}, LOAD_MS);
    armed.catch(() => {});
    const { sharedPort, serverPorts, clientPorts } = this.portConfig;
    const resp = await this._client.joinGame({
      options: { raw: false, score: true },
      race: 4, // the replay decides
      playerName: this.playerName, // SC2 may ignore it: in a resumed lobby it calls itself foo<port>
      hostIp: '127.0.0.1',
      sharedPort, serverPorts, clientPorts,
    });
    this._check(resp, 'joinGame', 'join');
    await armed;
    this._status('preparing', `Playing back to ${clock(this.targetLoop)}...`);
  }

  async _step({ count }) {
    if (!isCount(count, 200) || !count) throw new Error('bad number of loops');
    const resp = await this._client.step(count);
    if (resp.errors?.length) throw new Error(`StarCraft II stopped: ${resp.errors.join(' ')}`);
  }

  /** Where this SC2 stands, once no turn has passed for `quietMs`. */
  async _report({ quietMs }) {
    if (!isCount(quietMs, 5000)) throw new Error('bad quiet time');
    const { barrier } = this.tunnel;
    const end = Date.now() + QUIET_LIMIT_MS;
    while (barrier.quietMs < quietMs) {
      if (Date.now() > end) throw new Error('The match traffic does not stop');
      await sleep(QUIET_POLL_MS);
    }
    const { loop, left } = await this._ask('state');
    return { loop, left, ...barrier.report() };
  }

  _hold({ stopTurn }) {
    this.tunnel.barrier.hold(stopTurn);
  }

  async _bulkOn({ loops }) {
    if (this.tunnel.barrier.stopTurn === null) throw new Error('nothing would stop the playback');
    await this._ask('bulk-on', { loops });
  }

  async _waitStop({ loop }) {
    await this._ask('wait-stop', { loop }, PLAYBACK_MS);
    this.tunnel.barrier.check();
  }

  async _bulkOff() {
    await this._ask('bulk-off');
  }

  _release() {
    this.tunnel.releaseBarrier();
  }

  async _takeOver() {
    this._check(await this._client.takeOver(), 'takeOver', 'take over from the replay');
  }

  /** Mouse and keyboard control, while the match still stands. The Match Guest needs it; Host normally has it. */
  async _unlock() {
    if (!this.unlockInput) return;
    this._status('preparing', 'Unlocking mouse and keyboard control...');
    const { pid } = this._target;
    const isAlive = () => !this._closed && this._target?.pid === pid && this.running;
    const unlockFn = (args) => this._exclusive(() => (isAlive() ? this._unlockFn(args) : { ok: false, skipped: true, error: 'SC2 was closed' }));
    let result;
    for (let i = 0; i < UNLOCK_TRIES; i++) {
      result = await unlockFn({ ...this._target, dryRun: false });
      if (result.ok || !isAlive()) break;
      await sleep(UNLOCK_RETRY_MS);
    }
    if (!result.ok) throw new Error(`Mouse and keyboard control could not be unlocked: ${result.error}`);
    this.watchdog = new GuestUnlockWatchdog({
      ...this._target,
      unlockFn,
      isAlive,
      onResult: (payload, raw) => {
        this.lastUnlockResult = payload;
        this.emit('unlock_result', payload);
        if (!payload.ok && !raw?.skipped) this._status('warning', describeUnlockFailure(payload));
      },
    });
    await this.watchdog.start();
  }

  async _setLive({ turnMs }) {
    const set = await this._ask('live', { turnMs });
    this.tunnel.timing?.agree({ turnMs, units: set?.perTurn, buffer: set?.buffer }); // what SC2 really has
  }

  /** SC2 itself then shows 3-2-1 and stops the game for it. */
  _countdown({ turn }) {
    this.tunnel.barrier.countdown(turn);
  }

  async _go() {
    await this._ask('go');
    this.live = true;
    this.tunnel.timing?.go();
    this._runner.timing = this.tunnel.timing ?? null;
    this._runner.link = this.tunnel;
    this._runner.peerName = this.peerName;
    this._helper.close(); // nothing more to write; from here on only the unlock watchdog looks at SC2
    this._runner.monitorResumed({ mapName: this.mapName, myPlayerId: this.playerId });
    this._status('in_game', `Match resumed at ${clock(this.targetLoop)}! (Player ${this.playerId})`);
  }

  /** Before another try: ends this SC2. A second replay in the same process could crash it. */
  async _reset() {
    const runner = this._runner;
    this._detach();
    await runner?.abortLaunch();
    this.tunnel.resetBarrier();
  }

  // --- Ending ---

  _detach() {
    this.watchdog?.stop();
    this.watchdog = null;
    this._helper?.close();
    this._helper = null;
    this._runner = null;
    this._client = null;
    this._target = null;
  }

  _onSc2Ended(runner, info) {
    if (this._runner !== runner) return;
    if (!this.live) {
      this._lost(runner, 'StarCraft II was closed');
      return;
    }
    this._closed = true;
    this._detach();
    this.emit('ended', info);
  }

  _lost(runner, reason) {
    if (this._runner !== runner || this._closed) return;
    this._closed = true;
    this._detach();
    runner.abortLaunch().catch(() => {});
    this.emit('lost', new FatalResumeError(reason));
  }

  /** As in SC2MatchRunner: a live match is left properly, anything before it is ended at once. */
  async stop() {
    if (!this.live) {
      await this.abortLaunch();
      this.emit('cancelled', new FatalResumeError('Stopped by a player'));
      return undefined;
    }
    const runner = this._runner;
    if (runner?.matchOver) return runner.stop(); // its `ended` still has to come through
    this._closed = true;
    this._detach();
    return runner?.stop();
  }

  async abortLaunch() {
    const runner = this._runner;
    this._closed = true;
    this._detach();
    await runner?.abortLaunch();
  }

  askToClose() {
    return false;
  }

  async reapplyGuestUnlock() {
    if (!this.live || !this.running) throw new Error('No active SC2_x64.exe match process is running.');
    return this._exclusive(() => this._runner.reapplyGuestUnlock());
  }
}

module.exports = { ResumePlayer, FatalResumeError, clock };
