'use strict';

const { ensurePythonRuntime } = require('./pythonRuntime');
const { runHelper: runPythonHelper } = require('./helperRunner');
const { getBuildProfile, appendUnlockLog, DEFAULT_UNLOCK_LOG_PATH } = require('./guestInputUnlock');

const HELPER_MS = 5000; // the helper itself is done after about 2 s at most
const RESTORE_TRIES = 3;

/**
 * SC2's own "Waiting for players" window on a player's PC (helper/waiting_window.py). SC2 hides its
 * dialogs because of the -listen value; the helper clears it for the moment in which the window opens.
 * One helper at a time. If it ends without having put the value back, another one does only that.
 */
class WaitingWindow {
  constructor({
    pid,
    baseBuild,
    alive = () => true,
    logPath = DEFAULT_UNLOCK_LOG_PATH,
    ensureRuntime = () => ensurePythonRuntime({ allowDownload: false }), // never download during a match
    runHelper = runPythonHelper,
  }) {
    Object.assign(this, { pid, baseBuild, _alive: alive, _logPath: logPath, _ensureRuntime: ensureRuntime, _runHelper: runHelper });
    this._busy = null;
    this._closed = false;
  }

  /** @returns {Promise<string>} 'open', or why it is not. Never rejects. */
  open() {
    if (this._busy) return this._busy;
    if (this._closed || !this._alive()) return Promise.resolve('closed');
    if (!getBuildProfile(this.baseBuild)?.rvaGameUi) return Promise.resolve('unsupported_build');
    this._busy = this._open().finally(() => { this._busy = null; });
    return this._busy;
  }

  /** Before anything that ends the match: no helper starts any more, and the value is back in place. */
  async settle() {
    this._closed = true;
    await this._busy;
  }

  async _open() {
    let value = null;
    let res;
    try {
      const { pythonExe } = await this._ensureRuntime();
      if (this._closed) return 'closed';
      res = await this._run(pythonExe, [], (e) => { if (e.event === 'clearing') value = e.value; });
      if (value !== null && !res.restored) res = await this._recover(pythonExe, value) || res;
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    return res.ok ? res.status : res.status || 'failed';
  }

  /** @returns the answer of the helper that put the value back; its window may be open all the same. */
  async _recover(pythonExe, value) {
    for (let i = 0; i < RESTORE_TRIES && this._alive(); i++) {
      const res = await this._run(pythonExe, ['--restore', String(value)]);
      if (res.ok) return res;
    }
    if (this._alive()) console.error('[SC2 LAN Client] SC2 keeps a changed -listen value: the end of this match may not be noticed. Close SC2 after the match.');
    return null;
  }

  async _run(pythonExe, extra, onEvent) {
    const ts = new Date().toISOString();
    const args = ['--pid', String(this.pid), '--build', String(this.baseBuild), ...extra];
    const res = await this._runHelper(pythonExe, 'waiting-window', args, { timeoutMs: HELPER_MS, onEvent });
    appendUnlockLog({ ts, command: 'waiting-window', pid: this.pid, baseBuild: this.baseBuild, args, exitCode: res.exitCode, parsedJson: res.parsedJson ?? null, stderr: res.stderr || '', elapsedMs: res.elapsedMs }, this._logPath);
    return res;
  }
}

module.exports = { WaitingWindow };
