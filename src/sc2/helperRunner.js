'use strict';

const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const HELPER_MAIN = path.join(__dirname, 'helper', 'main.py');
const DEFAULT_TIMEOUT_MS = 10000;

/**
 * Runs one subcommand of helper/main.py and resolves with its result. Never rejects.
 *
 * The helper prints JSON lines: `event` lines go to `onEvent` as they arrive, and the
 * final `result` line is spread into the returned object.
 *
 * @param {string} pythonExe  Verified python.exe from pythonRuntime.js
 * @param {string} command    Subcommand, e.g. 'guest-unlock'
 * @param {string[]} args
 * @param {object} [options]
 * @param {number} [options.timeoutMs]     Kill after this long; 0 means no limit
 * @param {AbortSignal} [options.signal]   Stops a long-running subcommand
 * @param {(event: object) => void} [options.onEvent]
 */
function runHelper(pythonExe, command, args = [], {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  onEvent = () => {},
  mainPath = HELPER_MAIN,
} = {}) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let result = null;
    let spawnError = null;
    let timedOut = false;
    let stderr = '';
    let timer = null;

    const finish = (code) => {
      clearTimeout(timer);
      const { type, ...parsed } = result || {};
      const base = {
        exitCode: typeof code === 'number' && code >= 0 ? code : 1,
        errorCode: typeof spawnError?.code === 'string' ? spawnError.code : null,
        errno: typeof spawnError?.errno === 'number' ? spawnError.errno : null,
        stderr: stderr.trim(),
        elapsedMs: Date.now() - t0,
        parsedJson: result ? parsed : null,
      };
      if (result && !timedOut && !spawnError) return resolve({ ...base, ...parsed });
      const reason = timedOut
        ? `Helper '${command}' timed out after ${timeoutMs} ms`
        : (spawnError?.message || base.stderr || `Helper '${command}' returned no result`);
      resolve({ ...base, ok: false, exitCode: base.exitCode || 1, error: reason });
    };

    let child;
    try {
      child = spawn(pythonExe, ['-I', '-S', '-B', mainPath, command, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      });
    } catch (err) {
      spawnError = err;
      return finish(1);
    }

    child.on('error', (err) => {
      spawnError = err;
      if (!child.pid) finish(1); // never started, so 'close' may not follow
    });
    child.on('close', finish);
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg?.type === 'result') result = msg;
      else if (msg?.type === 'event') onEvent(msg);
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
    }
  });
}

module.exports = { runHelper, HELPER_MAIN, DEFAULT_TIMEOUT_MS };
