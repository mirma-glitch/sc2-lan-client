'use strict';

/*
 * Refuses to start on a Node.js that is too old, and offers to update it. Runs before anything else
 * is loaded, so this file is written for very old versions too: no syntax newer than ES5.
 *   node src/nodeGuard.js     exit 0: new enough, 1: not (after asking, if there is a console)
 */
var childProcess = require('child_process');
var path = require('path');

var REQUIRED = '22.2.0'; // zlib.crc32; the same as "engines" in package.json
var DOWNLOAD_URL = 'https://nodejs.org';
var WINGET_ARGS = ['install', '-e', '--id', 'OpenJS.NodeJS.LTS'];

/** [major, minor, patch, 1 for a release and 0 for a pre-release], or null. */
function parseVersion(text) {
  var m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+.*)?$/.exec(String(text).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? 0 : 1] : null;
}

/** Below 0: a is older than b. Throws on something that is not a version. */
function compareVersions(a, b) {
  var x = parseVersion(a);
  var y = parseVersion(b);
  if (!x || !y) throw new Error('not a version: ' + (x ? b : a));
  for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function isSupported(version, required) {
  return Boolean(parseVersion(version)) && compareVersions(version, required || REQUIRED) >= 0;
}

/** Runs a program in this console. Its exit code, or null if it could not be started. */
function runHere(file, args) {
  var res = childProcess.spawnSync(file, args, { stdio: 'inherit' });
  return res.error || res.status === undefined ? null : res.status;
}

/** Yes or no from the person at the console. choice.exe is part of Windows, and waits for a key. */
function askYesNo(question, run) {
  var choice = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'choice.exe');
  return run(choice, ['/C', 'YN', '/M', question]) === 1;
}

/**
 * True if this Node.js can run the app. Otherwise says why, offers the update and returns false:
 * the caller has to exit, because an update only counts for programs started after it.
 */
function checkNode(opts) {
  var o = opts || {};
  var version = o.version || process.versions.node;
  var platform = o.platform || process.platform;
  var interactive = o.interactive === undefined ? Boolean(process.stdin.isTTY && process.stdout.isTTY) : o.interactive;
  var run = o.run || runHere;
  var print = o.print || function (line) { console.error(line); };
  if (isSupported(version)) return true;

  print('[ERROR] This Node.js is too old for SC2 LAN Client.');
  print('  Found:    ' + version);
  print('  Required: ' + REQUIRED + ' or newer');
  var byHand = 'Get the current LTS version from ' + DOWNLOAD_URL + ' and start SC2 LAN Client again.';
  if (platform !== 'win32' || !interactive) {
    print(byHand);
    return false;
  }
  if (run('where.exe', ['/Q', 'winget']) !== 0) {
    print('Windows Package Manager (winget) is not on this PC. ' + byHand);
    return false;
  }
  if (!askYesNo('Update to the current Node.js LTS now, with winget?', run)) {
    print('Nothing was changed. ' + byHand);
    return false;
  }
  if (run('winget', WINGET_ARGS) === 0) {
    print('Node.js was updated. Close this window and start SC2 LAN Client again.');
  } else {
    print('winget did not finish the update. ' + byHand);
  }
  return false;
}

module.exports = {
  REQUIRED: REQUIRED, DOWNLOAD_URL: DOWNLOAD_URL, compareVersions: compareVersions, isSupported: isSupported, checkNode: checkNode,
};

if (require.main === module) process.exit(checkNode() ? 0 : 1);
