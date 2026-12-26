'use strict';

const readline = require('readline');
const { spawn } = require('child_process');
const { HELPER_MAIN } = require('./helperRunner');
const { ensurePythonRuntime } = require('./pythonRuntime');

const REPLY_MS = 10000;
const CLOSE_MS = 3000;

/**
 * One resident `resume-match` or `resume-view` helper for one SC2: ask() sends a command and resolves with its
 * reply, or rejects. The helper ends with its stdin, so also when this process dies.
 */
class ResumeHelper {
  /**
   * @param {(loop: number) => void} [onProgress]  the loop reached during `wait-stop`
   * @param {(event: object) => void} [onEvent]  the helper's other events
   * @param {(result: object|null, reason: string) => void} [onEnd]  the helper has ended by itself
   */
  constructor({ pid, baseBuild, command = 'resume-match', onProgress = () => {}, onEvent = () => {}, onEnd = () => {}, pythonExe = null, spawnFn = spawn }) {
    Object.assign(this, { pid, baseBuild, command, onProgress, onEvent, onEnd, _pythonExe: pythonExe, _spawn: spawnFn });
    this._child = null;
    this._nextId = 1;
    this._waiting = new Map();
    this._ended = null; // Error, once the helper is gone
  }

  async start() {
    const pythonExe = this._pythonExe || (await ensurePythonRuntime()).pythonExe;
    if (this._ended) throw this._ended;
    const child = this._spawn(pythonExe, ['-I', '-S', '-B', HELPER_MAIN, this.command, '--pid', String(this.pid), '--build', String(this.baseBuild)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._child = child;
    let result = null;
    let stderr = '';
    const ready = this._expect('ready', 30000); // it hashes SC2_x64.exe first
    child.stdin.on('error', () => {}); // 'close' follows
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'result') result = msg;
      else if (msg.event === 'ready') this._settle('ready', msg);
      else if (msg.event === 'progress') this.onProgress(msg.loop);
      else if (msg.event === 'reply') this._settle(msg.id, msg);
      else this.onEvent(msg);
    });
    child.on('error', (err) => this._end(err.message));
    child.on('close', () => {
      const byItself = !this._ended;
      this._end(result?.error || stderr.trim() || 'the resume helper ended');
      if (byItself) this.onEnd(result, this._ended.message);
    });
    await ready;
  }

  ask(cmd, args = {}, timeoutMs = REPLY_MS) {
    if (this._ended || !this._child) return Promise.reject(this._ended || new Error('the resume helper is not running'));
    const id = this._nextId++;
    const reply = this._expect(id, timeoutMs, cmd);
    this._child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    return reply;
  }

  _expect(key, timeoutMs, what = 'start') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiting.delete(key);
        reject(new Error(`The resume helper did not answer (${what})`));
      }, timeoutMs);
      this._waiting.set(key, { resolve, reject, timer });
    });
  }

  _settle(key, msg) {
    const entry = this._waiting.get(key);
    if (!entry) return;
    this._waiting.delete(key);
    clearTimeout(entry.timer);
    if (msg.ok === false) entry.reject(new Error(msg.error || 'the resume helper failed'));
    else entry.resolve(msg);
  }

  _end(reason) {
    this._ended ??= new Error(reason);
    for (const key of [...this._waiting.keys()]) this._settle(key, { ok: false, error: this._ended.message });
  }

  /** Lets a running write finish: a helper killed in the middle would leave SC2 suspended. */
  close() {
    const child = this._child;
    this._end('the resume helper was closed');
    if (!child || child.exitCode !== null) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), CLOSE_MS);
    child.once('close', () => clearTimeout(timer));
  }
}

module.exports = { ResumeHelper };
