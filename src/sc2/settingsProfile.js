'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { detectSC2DocsDir } = require('./detector');

/**
 * The app's own SC2 settings folder, filled once from the player's Battle.net settings.
 *
 * SC2 finds its settings in <Documents>\StarCraft II. Windows stores <Documents> as
 * "%USERPROFILE%\Documents", so an SC2 started with another USERPROFILE uses another folder.
 * Battle.net's files are only ever read here.
 */

const USER_SHELL_FOLDERS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const PRIVATE_VARIABLES = new Set(['lastaccountname']); // the account's e-mail address

/**
 * Why SC2 cannot get its own settings folder:
 * - known-folder-override: Documents has a fixed path, so USERPROFILE does not move it
 * - missing: Windows has no path for Documents at this place
 * - error: the path could not be read, or the app's folder could not be created
 * @typedef {'known-folder-override'|'missing'|'error'} FallbackReason
 *
 * Windows' unexpanded path of the Documents folder.
 * @typedef {{ path: string|null, fallbackReason?: FallbackReason, error?: string }} DocumentsSetting
 */

let documentsCache = null;
let folderError = null; // why the app's own folder could not be created at the last launch

/** @returns {DocumentsSetting} */
function queryDocumentsSetting(run = execFileSync) {
  try {
    // The whole key: for a single value, reg.exe reports "missing" and "failed" alike.
    const out = run('reg.exe', ['query', USER_SHELL_FOLDERS], {
      encoding: 'utf8', windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const found = /^\s*Personal\s+REG_(?:EXPAND_)?SZ[ \t]+(\S.*?)\s*$/im.exec(out)?.[1];
    return found ? { path: found } : { path: null, fallbackReason: 'missing' };
  } catch (err) {
    return { path: null, fallbackReason: 'error', error: `reg.exe: ${err.code || `exit code ${err.status}`}` };
  }
}

/** @param {{ retry?: boolean }} [o]  retry: ask Windows again if it failed before */
function readDocumentsSetting({ retry = false } = {}) {
  if (!documentsCache || (retry && !documentsCache.path)) documentsCache = queryDocumentsSetting();
  return documentsCache;
}

function underUserProfile(documentsPath) {
  return /^%USERPROFILE%[\\/]+(.+)$/i.exec(documentsPath || '')?.[1] || null;
}

/**
 * Where an SC2 started by this app keeps its settings. With a `fallbackReason` it is SC2's normal
 * folder, which is Battle.net's: the app then neither writes nor links anything there.
 * @returns {{ home: string|null, docsDir: string|null, fallbackReason: FallbackReason|null, error?: string }}
 */
function getProfile(projectRoot, documents = readDocumentsSetting()) {
  const none = { home: null, docsDir: null };
  if (!documents.path) return { ...none, fallbackReason: documents.fallbackReason, error: documents.error };
  const relative = underUserProfile(documents.path);
  if (!relative) return { ...none, fallbackReason: 'known-folder-override' };
  const home = path.resolve(projectRoot, 'data', 'sc2-profile');
  return { home, docsDir: path.join(home, relative, 'StarCraft II'), fallbackReason: null };
}

/** For Settings and the debug bundle, including a failure at the last launch. */
function describeProfile(projectRoot, documents = readDocumentsSetting()) {
  const { fallbackReason, error } = getProfile(projectRoot, documents);
  if (!fallbackReason && folderError) return { fallbackReason: 'error', error: folderError };
  return { fallbackReason, error: error || null };
}

/** The player's normal StarCraft II folder in Documents, or null. */
function findBattleNetDir(documents = readDocumentsSetting()) {
  const relative = underUserProfile(documents.path);
  const documentsDir = relative ? path.join(os.homedir(), relative) : documents.path;
  if (documentsDir) {
    const dir = path.join(documentsDir, 'StarCraft II');
    if (fs.existsSync(dir)) return dir;
  }
  return detectSC2DocsDir();
}

/** Later texts win. SC2 without a login reads one file only, so both kinds have to go into it. */
function mergeVariables(...texts) {
  const merged = new Map(); // lower-case name -> line
  for (const text of texts) {
    for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const at = line.indexOf('=');
      if (at <= 0) continue;
      const name = line.slice(0, at).trim().toLowerCase();
      if (!PRIVATE_VARIABLES.has(name)) merged.set(name, line);
    }
  }
  return [...merged.values()].map((line) => `${line}\r\n`).join('');
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Battle.net's settings: Variables.txt has graphics, and Accounts\<id>\Variables.txt has sound,
 * gameplay and the hotkey profile. With several accounts, the one whose settings changed last counts.
 */
function readBattleNetSettings(sourceDir) {
  const accounts = listDir(path.join(sourceDir, 'Accounts'))
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = path.join(sourceDir, 'Accounts', e.name);
      const file = path.join(dir, 'Variables.txt');
      return { dir, file, changed: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0 };
    })
    .sort((a, b) => b.changed - a.changed);

  const variableFiles = [path.join(sourceDir, 'Variables.txt')];
  if (accounts[0]?.changed) variableFiles.push(accounts[0].file);
  const texts = variableFiles.filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8'));

  const hotkeys = new Map(); // of files with one name, the current account's comes first
  const [current, ...others] = accounts.map((a) => a.dir);
  for (const dir of [current, sourceDir, ...others].filter(Boolean)) {
    for (const entry of listDir(path.join(dir, 'Hotkeys'))) {
      const key = entry.name.toLowerCase();
      if (!entry.isFile() || !key.endsWith('.sc2hotkeys') || hotkeys.has(key)) continue;
      hotkeys.set(key, path.join(dir, 'Hotkeys', entry.name));
    }
  }
  return { variables: mergeVariables(...texts), hotkeys: [...hotkeys.values()] };
}

/**
 * Copies Battle.net's settings over the app's own ones.
 * @returns {{ status: 'imported'|'not_found'|'unavailable', hotkeys?: number, fallbackReason?: FallbackReason, error?: string }}
 */
function importBattleNetSettings(projectRoot, documents = readDocumentsSetting({ retry: true })) {
  const profile = getProfile(projectRoot, documents);
  if (profile.fallbackReason) return { status: 'unavailable', fallbackReason: profile.fallbackReason, error: profile.error };
  const sourceDir = findBattleNetDir(documents);
  const found = sourceDir && readBattleNetSettings(sourceDir);
  if (!found || (!found.variables && !found.hotkeys.length)) return { status: 'not_found' };

  const hotkeysDir = path.join(profile.docsDir, 'Hotkeys');
  fs.mkdirSync(hotkeysDir, { recursive: true });
  for (const file of found.hotkeys) fs.copyFileSync(file, path.join(hotkeysDir, path.basename(file)));

  // Last and in one step: this file is what marks the first run as done.
  const target = path.join(profile.docsDir, 'Variables.txt');
  fs.writeFileSync(`${target}.tmp`, found.variables, 'utf8');
  fs.renameSync(`${target}.tmp`, target);
  return { status: 'imported', hotkeys: found.hotkeys.length };
}

/**
 * Call before every SC2 launch. Imports only while the app has no settings of its own; from then on
 * they belong to the player. Never throws, because SC2 also starts without any settings.
 * @returns {{ status: 'kept'|'imported'|'not_found'|'unavailable'|'failed', home: string|null,
 *   docsDir: string|null, fallbackReason: FallbackReason|null, hotkeys?: number, error?: string }}
 */
function prepareProfile(projectRoot, documents = readDocumentsSetting({ retry: true })) {
  folderError = null;
  const profile = getProfile(projectRoot, documents);
  if (profile.fallbackReason) return { status: 'unavailable', ...profile };
  try {
    if (fs.existsSync(path.join(profile.docsDir, 'Variables.txt'))) return { status: 'kept', ...profile };
    fs.mkdirSync(profile.docsDir, { recursive: true });
  } catch (err) {
    folderError = err.message;
    return { status: 'unavailable', home: null, docsDir: null, fallbackReason: 'error', error: err.message };
  }
  try {
    return { ...importBattleNetSettings(projectRoot, documents), ...profile };
  } catch (err) {
    return { status: 'failed', ...profile, error: err.message };
  }
}

module.exports = {
  describeProfile,
  findBattleNetDir,
  getProfile,
  importBattleNetSettings,
  prepareProfile,
  queryDocumentsSetting,
};
