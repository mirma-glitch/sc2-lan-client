'use strict';

const fs = require('fs');
const { EventEmitter } = require('events');
const { ResumeHelper } = require('./resumeHelper');
const { getBuildProfile, verifySc2BinaryHash, formatUnlockResultPayload } = require('./guestInputUnlock');
const { readReplay, resumeBlocker, toSteppedReplay } = require('../replay/replayFile');
const { clock } = require('./resumePlayer');

const RESUME_VIEWER_PROTOCOL = 1; // announced in the lobby hello
const LOAD_MS = 185000;
const LIVE_MS = 30000; // opening the view, with its tries to unlock the input
const PLAYBACK_MS = 15 * 60 * 1000; // the helper itself stops after 15 s without progress
const KINDS = ['bulk', 'bulkEnd', 'takeover', 'live'];
const EVERYONE = 0; // player_id: sees both players' vision from the first frame on

const isCount = (v, max = 0xffffffff) => Number.isInteger(v) && v >= 0 && v <= max;

/** A mark comes from the lobby host's PC. Null if it is not one. */
function readMark(m) {
  if (!m || !KINDS.includes(m.kind) || !isCount(m.turn) || !isCount(m.loop)) return null;
  if (m.kind === 'bulk' && !(isCount(m.loops, 128) && m.loops > 1)) return null;
  if (m.kind === 'live' && !isCount(m.turnMs, 1000)) return null;
  return { kind: m.kind, turn: m.turn, loop: m.loop, loops: m.loops, turnMs: m.turnMs };
}

/**
 * A spectator's SC2 in a resumed match. It is in no match with the players: it loads the same
 * replay, and plays their recorded turns from a ViewerFeed. What a turn is worth is not in the
 * turns, so the players' PCs also send marks: from turn `turn` on, which is played at loop `loop`,
 * something changes. This SC2 is fed up to each mark, and changed once it stands on that loop. The
 * players never wait for it.
 *
 * Stands in for the SC2MatchRunner of a LiveViewer: `status`, `unlock_result`, `ended`, abortLaunch().
 */
class ResumeViewer extends EventEmitter {
  /** @param {() => SC2MatchRunner} opts.createRunner */
  constructor({ createRunner, createHelper = (opts) => new ResumeHelper(opts), verifyHash = verifySc2BinaryHash }) {
    super();
    Object.assign(this, { _createRunner: createRunner, _createHelper: createHelper, _verifyHash: verifyHash });
    this.live = false; // it plays the live part, at normal speed
    this.lastUnlockResult = null;
    this._runner = null;
    this._helper = null;
    this._marks = [];
    this._wake = null;
    this._stopped = false;
  }

  get running() {
    return Boolean(this._runner?.running);
  }

  mark(message) {
    const mark = readMark(message);
    if (!mark) throw new Error('the lobby host uses another app version');
    this._marks.push(mark);
    this._wake?.();
  }

  /** False: the players' PCs went away before the match was live, so there is nothing to watch. */
  get complete() {
    return this._marks.some((m) => m.kind === 'live');
  }

  _status(phase, message) {
    if (!this._stopped) this.emit('status', { phase, message });
  }

  _check() {
    if (this._stopped) throw new Error('Launch was cancelled');
  }

  /** Resolves once this SC2 plays the live match. */
  async watch({ feed, portConfig, playerName, replayPath, mapPath, mapName, targetLoop, observerInterfaceName, observerInterfacePath }) {
    const replay = this._loadReplay(replayPath);
    await this._start({ targetLoop, observerInterfaceName, observerInterfacePath });
    this._status('preparing', 'Waiting for the players to load the replay...');
    await feed.ready;
    this._check();
    await this._join({ replay, portConfig, playerName, mapPath });
    await feed.whenPlaying();
    this._check();
    await this._helper.ask('run');
    this._status('preparing', `Playing back to ${clock(targetLoop)}...`);
    for (let i = 0; !this.live; i++) await this._apply(await this._nextMark(i), feed);
    this._status('in_game', `Observing ${mapName} live, resumed at ${clock(targetLoop)}`);
  }

  _loadReplay(replayPath) {
    const file = fs.readFileSync(replayPath);
    const blocker = resumeBlocker(readReplay(file));
    if (blocker) throw new Error(`This replay cannot be resumed: ${blocker}`);
    return toSteppedReplay(file);
  }

  async _start({ targetLoop, observerInterfaceName, observerInterfacePath }) {
    this._check();
    const runner = this._createRunner();
    this._runner = runner;
    runner.on('ended', (info) => { if (this._runner === runner) this._ended(info); });
    runner.on('error', (err) => { if (this._runner === runner) this.emit('error', err); });
    runner.on('status', (st) => this._status(st.phase, st.message));
    const { pid, baseBuild, client } = await runner.startForResume({ observer: true, observerInterfaceName, observerInterfacePath });
    this._check();
    this._client = client;
    const profile = getBuildProfile(baseBuild);
    if (!profile?.resumeViewerTurnBuffer) throw new Error(`StarCraft II build ${baseBuild} cannot show resumed matches`);
    if (!this._verifyHash({ sc2ExePath: runner.exePath, profile }).ok) throw new Error('SC2_x64.exe does not match the verified build');
    this._helper = this._createHelper({
      command: 'resume-view',
      pid,
      baseBuild,
      onProgress: (loop) => this._status('preparing', `Playing back to ${clock(targetLoop)}: ${Math.min(100, Math.floor((100 * loop) / targetLoop))}%`),
      onEvent: (e) => this._onHelperEvent(e),
      onEnd: (result, reason) => this._onHelperEnd(result, reason),
    });
    await this._helper.start();
    this._check();
  }

  async _join({ replay, portConfig, playerName, mapPath }) {
    this._status('joining', 'Loading the map...');
    const resp = await this._client.warmstartGame({ replayData: replay, playerId: EVERYONE, disableFog: true, isHost: false, mapData: fs.readFileSync(mapPath) });
    const error = resp.warmstartGame?.error;
    if (error || resp.errors?.length) throw new Error(`StarCraft II could not load the replay: ${[error, resp.warmstartGame?.errorDetails, ...(resp.errors || [])].filter(Boolean).join(' ')}`);
    this._check();
    const waiting = new Promise((resolve) => { this._onArmed = resolve; });
    const armed = this._helper.ask('arm', {}, LOAD_MS);
    await Promise.race([waiting, armed]); // it now watches for the moment in which the role can be set
    const { sharedPort, serverPorts, clientPorts } = portConfig;
    const refused = this._client.joinGame({
      options: { raw: false, score: true }, race: 4, playerName, hostIp: '127.0.0.1', sharedPort, serverPorts, clientPorts,
    }).then((r) => {
      const why = r.joinGame?.error || r.errors?.length;
      if (why) throw new Error(`StarCraft II could not join: ${[r.joinGame?.errorName, r.joinGame?.errorDetails, ...(r.errors || [])].filter(Boolean).join(' ')}`);
      return armed;
    });
    refused.catch(() => {}); // once the view is open, the API is gone and the reply may never come
    await Promise.race([armed, refused]);
  }

  async _nextMark(i) {
    while (!this._marks[i]) {
      this._check();
      await new Promise((resolve) => { this._wake = resolve; });
    }
    this._check();
    return this._marks[i];
  }

  /** Plays up to a mark and stands still there, whatever the players are doing by now. */
  async _playTo(feed, turn, loop) {
    feed.limit = turn - 1;
    await feed.whenReceived(turn - 1);
    this._check();
    await this._helper.ask('wait-stop', { loop }, PLAYBACK_MS);
  }

  async _apply({ kind, turn, loop, loops, turnMs }, feed) {
    await this._playTo(feed, turn, loop);
    if (kind === 'bulk') await this._helper.ask('pace', { loops });
    else if (kind === 'bulkEnd') await this._helper.ask('pace', { loops: 1 });
    else if (kind === 'takeover') {
      // For the players it counts from the end of the next loop on.
      await this._playTo(feed, turn + 1, loop + 1);
      await this._helper.ask('stop-replay', { loop: loop + 1 });
    } else {
      this._status('preparing', 'Opening the observer view...');
      const { perTurn, buffer } = await this._helper.ask('live', { turnMs }, LIVE_MS);
      this._check();
      this.live = true;
      feed.turnMs = turnMs;
      feed.startPacing({ turnMs, perTurn, buffer, turn });
      feed.limit = Infinity;
    }
  }

  // --- Ending ---

  _onHelperEvent(e) {
    if (e.event === 'armed') this._onArmed?.();
    else if (e.event === 'unlock') {
      this.lastUnlockResult = formatUnlockResultPayload(e);
      if (this._runner) this._runner.lastUnlockResult = this.lastUnlockResult;
      this.emit('unlock_result', this.lastUnlockResult);
    }
  }

  /** Before the match is live, the step that was waiting for the helper reports this. */
  _onHelperEnd(result, reason) {
    if (!this.live || this._stopped) return;
    // The helper gave up, but SC2 may just be exiting; its exit then says that it was closed.
    setTimeout(() => {
      if (this._stopped) return;
      const left = ['left', 'exited'].includes(result?.status);
      this._ended({ reason: left ? 'observer_closed' : 'observer_failed', error: left ? null : reason, results: [] });
    }, 1000).unref?.();
  }

  _ended(info) {
    if (this._stopped) return;
    this.abortLaunch().catch(() => {});
    this.emit('ended', info);
  }

  /** Nobody waits for this SC2, so its process can be ended at any time. */
  async abortLaunch() {
    this._stopped = true;
    this._wake?.();
    const runner = this._runner;
    const helper = this._helper;
    this._runner = null;
    this._helper = null;
    await runner?.abortLaunch();
    helper?.close(); // after SC2: it could otherwise be left suspended
  }

  stop() { return this.abortLaunch(); }

  askToClose() { return false; }

  async reapplyGuestUnlock() { throw new Error('The live view renews mouse and keyboard control by itself.'); }
}

module.exports = { ResumeViewer, readMark, RESUME_VIEWER_PROTOCOL };
