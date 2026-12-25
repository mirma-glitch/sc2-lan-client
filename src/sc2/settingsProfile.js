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

let documentsSettingCache = null;

/** Windows' unexpanded path of the Documents folder, or null. */
function readDocumentsSetting() {
  if (documentsSettingCache || process.platform !== 'win32') return documentsSettingCache;
  try {
    const out = execFileSync('reg.exe', ['query', USER_SHELL_FOLDERS, '/v', 'Personal'], {
      encoding: 'utf8', windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'],
    });
    documentsSettingCache = /^\s*Personal\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(out)?.[1] || null;
    return documentsSettingCache;
  } catch {
    return null;
  }
}

function underUserProfile(documentsSetting) {
  return /^%USERPROFILE%[\\/]+(.+)$/i.exec(documentsSetting || '')?.[1] || null;
}

/**
 * Where an SC2 started by this app keeps its settings.
 * @returns {{ home: string, docsDir: string }|null}  null: Documents was moved to a fixed path, so
 *   SC2 cannot be given its own folder and uses the normal one
 */
function getProfile(projectRoot, documentsSetting = readDocumentsSetting()) {
  const relative = underUserProfile(documentsSetting);
  if (!relative) return null;
  const home = path.resolve(projectRoot, 'data', 'sc2-profile');
  return { home, docsDir: path.join(home, relative, 'StarCraft II') };
}

/** The player's normal StarCraft II folder in Documents, or null. */
function findBattleNetDir(documentsSetting = readDocumentsSetting()) {
  const relative = underUserProfile(documentsSetting);
  const documents = relative ? path.join(os.homedir(), relative) : documentsSetting;
  if (documents) {
    const dir = path.join(documents, 'StarCraft II');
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
 * @returns {{ status: 'imported'|'not_found'|'unavailable', hotkeys?: number }}
 */
function importBattleNetSettings(projectRoot, documentsSetting = readDocumentsSetting()) {
  const profile = getProfile(projectRoot, documentsSetting);
  if (!profile) return { status: 'unavailable' };
  const sourceDir = findBattleNetDir(documentsSetting);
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
 *   docsDir: string|null, hotkeys?: number, error?: string }}
 */
function prepareProfile(projectRoot, documentsSetting = readDocumentsSetting()) {
  const profile = getProfile(projectRoot, documentsSetting);
  if (!profile) return { status: 'unavailable', home: null, docsDir: null };
  try {
    if (fs.existsSync(path.join(profile.docsDir, 'Variables.txt'))) return { status: 'kept', ...profile };
    fs.mkdirSync(profile.docsDir, { recursive: true });
  } catch (err) {
    return { status: 'unavailable', home: null, docsDir: null, error: err.message };
  }
  try {
    return { ...importBattleNetSettings(projectRoot, documentsSetting), ...profile };
  } catch (err) {
    return { status: 'failed', ...profile, error: err.message };
  }
}

module.exports = { getProfile, findBattleNetDir, importBattleNetSettings, prepareProfile, readDocumentsSetting };
