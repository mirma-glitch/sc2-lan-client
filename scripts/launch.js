'use strict';

/**
 * Helper for Launch-DirectLock.bat, which itself starts the server.
 *   prepare  Is the app already running? Exit 0: start the server, 10: running and now shown, 1: error.
 *   open     Waits for the server, then shows the UI. Exit 0, or 1 after printing the end of the log.
 * With --console the server logs to its terminal, so data/server.log is left alone.
 */

if (!require('../src/nodeGuard').checkNode()) process.exit(1); // before anything that needs a newer Node.js

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { profileDirFor } = require('../src/appWindow');

const ROOT = path.resolve(__dirname, '..');
const LOG_PATH = path.join(ROOT, 'data', 'server.log');
const EXIT = { ok: 0, error: 1, alreadyRunning: 10 };
const PREPARE_LIMIT_MS = 12000; // an app that is quitting may need this long to let go of its port and log
const START_LIMIT_MS = 20000;
const POLL_MS = 250;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {Promise<'free'|'app'|'other'>} 'other': another program, or our app while it shuts down */
function probePort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 65536) body += chunk; });
      res.on('end', () => {
        resolve(res.statusCode === 200 && body.includes('<title>DirectLock</title>') ? 'app' : 'other');
      });
      res.on('error', () => resolve('other'));
    });
    const timer = setTimeout(() => { resolve('other'); req.destroy(); }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => resolve(err.code === 'ECONNREFUSED' ? 'free' : 'other'));
  });
}

/** Keeps the previous run's log as server.prev.log. Returns false while another server still writes to it. */
function rotateLog(logPath = LOG_PATH) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    fs.renameSync(logPath, logPath.replace(/\.log$/, '.prev.log'));
  } catch (err) {
    return err.code === 'ENOENT';
  }
  return true;
}

/** @returns {Promise<'start'|'running'|'port-busy'|'log-busy'>} */
async function prepare({ port, logPath = LOG_PATH, limitMs = PREPARE_LIMIT_MS, announce = announceWindow }) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const found = await probePort(port);
    if (found === 'app' && (!findBrowser() || await announce(port))) return 'running'; // refused: it is quitting
    if (found === 'free' && (!logPath || rotateLog(logPath))) return 'start';
    if (Date.now() >= deadline) return found === 'free' ? 'log-busy' : 'port-busy';
    await sleep(POLL_MS);
  }
}

function readLog(logPath) {
  try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
}

/** @returns {Promise<boolean>} false when the server reported a fatal error or did not answer in time */
async function waitForApp({ port, logPath = LOG_PATH, limitMs = START_LIMIT_MS }) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (await probePort(port) === 'app') return true;
    if (Date.now() >= deadline || (logPath && readLog(logPath).includes('Fatal startup error'))) return false;
    await sleep(POLL_MS);
  }
}

/** Edge or, without it, Chrome. */
function findBrowser() {
  const { ProgramFiles, LOCALAPPDATA } = process.env;
  const dirs = [process.env['ProgramFiles(x86)'], ProgramFiles, LOCALAPPDATA].filter(Boolean);
  return ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']
    .flatMap((exe) => dirs.map((dir) => path.join(dir, exe)))
    .find((exe) => fs.existsSync(exe));
}

/** Tells the server to watch for the app window. @returns {Promise<boolean>} false if it is shutting down */
function announceWindow(port) {
  return new Promise((resolve) => {
    const options = { host: '127.0.0.1', port, path: '/api/app-window', method: 'POST', agent: false, timeout: 3000 };
    const req = http.request(options, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** The UI as its own window with its own profile, or a tab in the default browser. */
function openUi(port) {
  const url = `http://127.0.0.1:${port}`;
  const browser = findBrowser();
  const [exe, args] = browser ? [browser, [
    `--app=${url}`,
    `--user-data-dir=${profileDirFor(port)}`,
    '--no-first-run',
    '--no-default-browser-check',
    // The page is local, so the browser has no reason to contact anyone by itself.
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--window-size=1240,800',
  ]] : ['explorer.exe', [url]];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log(`Open ${url} in your browser.`));
  child.unref();
}

async function main([command, ...flags]) {
  const port = Number(process.env.SC2LAN_PORT || 7777);
  const logPath = flags.includes('--console') ? null : LOG_PATH;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('[ERROR] SC2LAN_PORT must be a port number from 1 to 65535.');
    return EXIT.error;
  }

  if (command === 'prepare') {
    const result = await prepare({ port, logPath });
    if (result === 'start') return EXIT.ok;
    if (result === 'running') {
      openUi(port);
      return EXIT.alreadyRunning;
    }
    console.error(result === 'port-busy'
      ? `[ERROR] Port ${port} is in use by another program, or by a DirectLock server that does not respond.`
      : `[ERROR] ${LOG_PATH} cannot be replaced. Another DirectLock server may still be using it.`);
    return EXIT.error;
  }

  if (command === 'open') {
    if (await waitForApp({ port, logPath })) {
      if (findBrowser()) await announceWindow(port);
      openUi(port);
      return EXIT.ok;
    }
    console.error('[ERROR] The DirectLock server did not start.');
    if (logPath) console.error(`Log: ${logPath}\n${readLog(logPath).trimEnd().split(/\r?\n/).slice(-15).join('\n')}`);
    return EXIT.error;
  }

  console.error('Usage: node scripts/launch.js prepare|open [--console]');
  return EXIT.error;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { probePort, rotateLog, prepare, waitForApp, announceWindow };
