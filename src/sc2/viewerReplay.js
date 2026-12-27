'use strict';

const fs = require('fs');
const path = require('path');
const { getReplaysDir } = require('./detector');
const { getProfile } = require('./settingsProfile');
const { writeNewFile, replayBaseName } = require('./launcher');
const { readReplay } = require('../replay/replayFile');

/**
 * A spectator's SC2 answers no RequestSaveReplay, but it saves the match by itself when the spectator
 * leaves it: in <Documents>\StarCraft II\Replays\Multiplayer. (Not a resumed match, and not when its
 * process is ended.) This copies that file into the app's replays folder. SC2's own stays where it is.
 */
const MAX_BYTES = 50 * 1024 * 1024;

/** @returns {Map<string, string>} path -> what tells a changed file from the one that was there */
function look(dir) {
  const found = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch { /* SC2 creates the folder with its first replay */ }
  for (const name of names) {
    if (!/\.sc2replay$/i.test(name)) continue;
    try {
      const { size, mtimeMs } = fs.statSync(path.join(dir, name));
      found.set(path.join(dir, name), `${size} ${mtimeMs}`);
    } catch { /* just deleted */ }
  }
  return found;
}

function alreadySaved(dir, data) {
  return [...look(dir)].some(([file, key]) => Number(key.split(' ')[0]) === data.length && fs.readFileSync(file).equals(data));
}

/**
 * Call it before SC2 starts, while no other SC2 of this app runs: what is there then is of older matches.
 * In Battle.net's own folder (`fallbackReason`) another SC2 could save too, so nothing is taken from it.
 * @returns {() => string|null}  call it once SC2 is gone: the new file's path; null if SC2 saved nothing
 */
function watchForReplay({ projectRoot, mapName, profile = getProfile(projectRoot) }) {
  if (!profile.docsDir) return () => null;
  const dir = path.join(profile.docsDir, 'Replays', 'Multiplayer');
  const before = look(dir);
  return () => {
    const fresh = [...look(dir)].filter(([file, key]) => before.get(file) !== key).map(([file]) => file);
    if (!fresh.length) return null;
    if (fresh.length > 1) throw new Error('StarCraft II saved more than one replay');
    if (fs.statSync(fresh[0]).size > MAX_BYTES) throw new Error('the replay is too large');
    const data = fs.readFileSync(fresh[0]);
    if (!(readReplay(data).loops > 0)) throw new Error('the replay is empty'); // throws for a damaged one
    const saved = getReplaysDir(projectRoot);
    return alreadySaved(saved, data) ? null : writeNewFile(path.join(saved, replayBaseName(mapName)), '.SC2Replay', data);
  };
}

module.exports = { watchForReplay };
