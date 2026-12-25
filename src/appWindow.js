'use strict';

/**
 * The app's own browser window: Edge or Chrome in --app mode with a profile of its own. That makes it
 * a separate browser process, so its PID stands for this window and never for the user's own browser.
 * scripts/launch.js opens it; the server finds, watches and closes it.
 */

const path = require('path');
const { execFile } = require('child_process');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const FIND_LIMIT_MS = 15000;
const POLL_MS = 500;
const SELF_CLOSE_MS = 600; // the page closes itself on quitting
const CLOSE_LIMIT_MS = 4000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One profile per port, so that two servers never share a window process. */
function profileDirFor(port) {
  return path.join(DATA_DIR, port === 7777 ? 'browser-profile' : `browser-profile-${port}`);
}

/**
 * PID of the browser that runs with exactly this profile, or null. Child processes carry --type=.
 * Of two, the older one owns the profile; the newer only hands its window over and exits.
 * The comparison is made in PowerShell because its output would mangle non-ASCII paths.
 */
function findBrowserPid(profileDir) {
  const script = [
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\"",
    "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SC2LAN_PROFILE_ARG) -and -not $_.CommandLine.Contains('--type=') }",
    'Sort-Object CreationDate',
    'Select-Object -First 1 -ExpandProperty ProcessId',
  ].join(' | ');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      // the closing quote keeps 'browser-profile' from matching 'browser-profile-7799'
      env: { ...process.env, SC2LAN_PROFILE_ARG: `--user-data-dir=${profileDir}${/\s/.test(profileDir) ? '"' : ' '}` },
    }, (err, stdout) => resolve(err ? null : parseInt(stdout, 10) || null));
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Like clicking X: without /F the browser saves its state and shows no restore banner next time. */
function askToClose(pid) {
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid)], { windowsHide: true, timeout: 3000 }, () => resolve());
  });
}

class AppWindow {
  /** @param onClosed called when the window went away without close() having been called */
  constructor({ profileDir, onClosed, find = findBrowserPid, alive = isAlive, ask = askToClose, pollMs = POLL_MS }) {
    Object.assign(this, { profileDir, onClosed, find, alive, ask, pollMs });
    this.pid = null;
    this._closing = false;
    this._timer = null;
    this._searching = null;
  }

  get open() {
    return this.pid !== null || this._searching !== null;
  }

  /** The launcher is about to open the window: look until it is there. */
  expect(limitMs = FIND_LIMIT_MS) {
    this._searching ??= this._search(Date.now() + limitMs).finally(() => { this._searching = null; });
    return this._searching;
  }

  async _search(deadline) {
    while (!this._closing && this.pid === null) {
      if (await this.refresh() || Date.now() >= deadline) return;
      await sleep(this.pollMs);
    }
  }

  /** Looks once. @returns {Promise<boolean>} whether the window exists */
  async refresh() {
    if (this.pid === null) {
      const pid = await this.find(this.profileDir);
      if (pid && this.pid === null) {
        this.pid = pid;
        this._watch();
      }
    }
    return this.pid !== null;
  }

  _watch() {
    this._timer = setInterval(() => {
      if (this.alive(this.pid)) return;
      this._forget();
      if (!this._closing) this.onClosed();
    }, this.pollMs);
  }

  _forget() {
    clearInterval(this._timer);
    this._timer = null;
    this.pid = null;
  }

  async _goneWithin(ms) {
    const deadline = Date.now() + ms;
    while (this.pid !== null && this.alive(this.pid)) {
      if (Date.now() >= deadline) return false;
      await sleep(50);
    }
    return true;
  }

  /** Closes the window gracefully; never by force. Waits, so that a relaunch does not meet the old process. */
  async close() {
    this._closing = true;
    await this._searching;
    if (this.pid !== null && !await this._goneWithin(SELF_CLOSE_MS)) {
      await this.ask(this.pid);
      await this._goneWithin(CLOSE_LIMIT_MS);
    }
    this._forget();
  }
}

module.exports = { AppWindow, profileDirFor, findBrowserPid };
