'use strict';

const path = require('path');

/**
 * `node --test` runs the test files at the same time, on one PC. Every file that opens fixed local
 * ports takes them from its own block here, so no two files can share one. Free of Windows'
 * dynamic range (49152 and up) and of the app's own ports. Tests that can use port 0 need no block.
 * (`viewer.test.js` tests the app's own live-view ports, 5740-5899; nothing else may use those.)
 */
const FIRST = 20000;
const BLOCK = 1000;
const FILES = [
  'nativeMesh', 'virtualObserver', 'sc2Tunnel', 'sc2proto', 'guestInputUnlock',
  'milestone1', 'mapFiles', 'matchTraffic', 'ownLobby', 'globalRelay', 'resumeLobby', 'lobbyMove',
];

/** First port of the calling file's block: `portBlock(__filename)`. */
function portBlock(filename) {
  const i = FILES.indexOf(path.basename(filename, '.test.js'));
  if (i < 0) throw new Error(`${path.basename(filename)} has no ports yet: add it to test/helper/ports.js`);
  return FIRST + i * BLOCK;
}

module.exports = { portBlock };
