'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { BUILD_PROFILES } = require('./guestInputUnlock');

const COMMON_SC2_SUBPATHS = [
  'StarCraft II',
  path.join('Games', 'StarCraft II'),
  path.join('Blizzard', 'StarCraft II'),
  path.join('Battle.net', 'StarCraft II'),
  path.join('Program Files (x86)', 'StarCraft II'),
  path.join('Program Files', 'StarCraft II'),
];

function normalizeCandidatePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/^"+|"+$/g, '').trim();
  if (!cleaned) return null;
  // Expand %VAR% environment variables if present
  cleaned = cleaned.replace(/%([^%]+)%/g, (_, name) => process.env[name] || `%${name}%`);
  cleaned = cleaned.replace(/\//g, path.sep);
  // If path points to an executable (e.g. DisplayIcon: ...\Support\SC2Switcher.exe), use its directory
  if (/\.exe$/i.test(cleaned)) {
    cleaned = path.dirname(cleaned);
  }
  // If path points to Support / Support64 / Versions subfolder, step up to the SC2 root
  if (/[\\/](?:Support64|Support|Versions)$/i.test(cleaned)) {
    cleaned = path.dirname(cleaned);
  }
  // Remove trailing slashes except drive root like C:\
  cleaned = cleaned.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(cleaned)) cleaned += path.sep;
  return cleaned;
}

function listBaseVersions(sc2Root) {
  if (!sc2Root) return [];
  const versionsDir = path.join(sc2Root, 'Versions');
  try {
    if (!fs.existsSync(versionsDir) || !fs.statSync(versionsDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const versions = [];
  let entries;
  try {
    entries = fs.readdirSync(versionsDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    const match = /^Base(\d+)$/i.exec(entry);
    if (!match) continue;
    const exePath = path.join(versionsDir, entry, 'SC2_x64.exe');
    try {
      if (fs.existsSync(exePath) && fs.statSync(exePath).isFile()) {
        const build = parseInt(match[1], 10);
        versions.push({
          name: entry,
          build,
          exePath,
          supported: Boolean(BUILD_PROFILES[build]),
        });
      }
    } catch {
      // ignore inaccessible files
    }
  }
  versions.sort((a, b) => b.build - a.build);
  return versions;
}

function pickPreferredBaseVersion(versions) {
  if (!Array.isArray(versions) || !versions.length) return null;
  // Prefer highest supported build (e.g. Base98745), otherwise highest available build
  const supported = versions.find((v) => v.supported || Boolean(BUILD_PROFILES[v.build]));
  return supported || versions[0];
}

function isValidSC2Root(dir) {
  if (!dir) return false;
  return listBaseVersions(dir).length > 0;
}

function queryRegValues(regKey, valueName) {
  if (process.platform !== 'win32') return [];
  const args = valueName ? ['query', regKey, '/v', valueName] : ['query', regKey];
  try {
    const stdout = execFileSync('reg.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const values = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(?:\S+.*?)?\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line);
      if (m && m[1]) {
        values.push(m[1].trim());
      }
    }
    return values;
  } catch {
    return [];
  }
}

function findSC2PathsFromRegistry() {
  if (process.platform !== 'win32') return [];
  const found = [];
  const uninstallKeys = [
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StarCraft II',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StarCraft II',
  ];
  for (const key of uninstallKeys) {
    for (const val of queryRegValues(key, 'InstallLocation')) found.push(val);
    for (const val of queryRegValues(key, 'DisplayIcon')) found.push(val);
  }
  // HKCU Blizzard Entertainment key (scan all string values)
  const hkcuVals = queryRegValues('HKCU\\SOFTWARE\\Blizzard Entertainment\\StarCraft II', null);
  for (const val of hkcuVals) {
    if (/[A-Za-z]:[\\/]/.test(val)) {
      found.push(val);
    }
  }
  return found;
}

function findSC2PathsFromBattleNetConfig() {
  const candidates = [];
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const configPath = path.join(appData, 'Battle.net', 'Battle.net.config');
  try {
    if (!fs.existsSync(configPath)) return candidates;
    const raw = fs.readFileSync(configPath, 'utf8');
    const json = JSON.parse(raw);

    const defaultInstall = json?.Client?.Install?.DefaultInstallPath;
    if (typeof defaultInstall === 'string' && defaultInstall.trim()) {
      candidates.push(defaultInstall);
      candidates.push(path.join(defaultInstall, 'StarCraft II'));
    }

    // Walk JSON for any custom SC2 install paths
    const walk = (node, keyHint = '') => {
      if (!node) return;
      if (typeof node === 'string') {
        if (/starcraft\s*ii/i.test(node) && /[A-Za-z]:[\\/]/.test(node)) {
          candidates.push(node);
        } else if (/installpath/i.test(keyHint) && /[A-Za-z]:[\\/]/.test(node)) {
          candidates.push(node);
          candidates.push(path.join(node, 'StarCraft II'));
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item, keyHint);
        return;
      }
      if (typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) walk(v, k);
      }
    };
    walk(json);
  } catch {
    // ignore missing or malformed Battle.net.config
  }
  return candidates;
}

function findSC2PathsFromProductDb() {
  const candidates = [];
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const dbPath = path.join(programData, 'Battle.net', 'Agent', 'product.db');
  try {
    if (!fs.existsSync(dbPath)) return candidates;
    const buf = fs.readFileSync(dbPath);
    const text = buf.toString('latin1');
    const regex = /[A-Za-z]:[\\/][^\x00-\x1f"<>|*?\r\n]{0,220}?StarCraft II(?=[\\/\x00-\x1f"<>|*?\r\n]|$)/gi;
    let m;
    while ((m = regex.exec(text)) !== null) {
      candidates.push(m[0]);
    }
  } catch {
    // ignore inaccessible product.db
  }
  return candidates;
}

function getFixedWindowsDrives() {
  if (process.platform !== 'win32') return [];
  try {
    const stdout = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name }",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const drives = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z]:\\?$/.test(s))
      .map((s) => (s.endsWith('\\') ? s : `${s}\\`));
    if (drives.length) return drives;
  } catch {
    // fallback below
  }

  // Fallback: check C:\ through Z:\ directly
  const drives = [];
  for (let code = 67; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(root)) drives.push(root);
    } catch {
      // ignore
    }
  }
  return drives;
}

function findSC2PathsFromDriveScan() {
  const drives = getFixedWindowsDrives();
  const candidates = [];
  for (const drive of drives) {
    for (const sub of COMMON_SC2_SUBPATHS) {
      candidates.push(path.join(drive, sub));
    }
  }
  return candidates;
}

/**
 * Multi-layer SC2 installation detector:
 * 1. Explicit customPath (if provided)
 * 2. SC2PATH environment variable
 * 3. Windows Registry (HKLM Uninstall WOW6432Node / 64-bit + HKCU Blizzard Entertainment)
 * 4. Battle.net Agent config (%APPDATA%\Battle.net\Battle.net.config + %PROGRAMDATA%\Battle.net\Agent\product.db)
 * 5. All fixed Windows drives (C:-Z:) common install roots
 *
 * Validates that <dir>\Versions\Base*\SC2_x64.exe actually exists.
 */
function detectSC2Installation(customPath) {
  const seen = new Set();

  const tryList = (rawPaths, source) => {
    for (const raw of rawPaths) {
      const normalized = normalizeCandidatePath(raw);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const versions = listBaseVersions(normalized);
      if (versions.length > 0) {
        return {
          sc2Root: normalized,
          source,
          versions,
          preferredVersion: pickPreferredBaseVersion(versions),
        };
      }
    }
    return null;
  };

  if (customPath) {
    const hit = tryList([customPath], 'custom');
    if (hit) return hit;
  }

  if (process.env.SC2PATH) {
    const hit = tryList([process.env.SC2PATH], 'env');
    if (hit) return hit;
  }

  const regHit = tryList(findSC2PathsFromRegistry(), 'registry');
  if (regHit) return regHit;

  const bnetCfgHit = tryList(findSC2PathsFromBattleNetConfig(), 'battlenet-config');
  if (bnetCfgHit) return bnetCfgHit;

  const productDbHit = tryList(findSC2PathsFromProductDb(), 'product-db');
  if (productDbHit) return productDbHit;

  const driveHit = tryList(findSC2PathsFromDriveScan(), 'drive-scan');
  if (driveHit) return driveHit;

  return {
    sc2Root: null,
    source: null,
    versions: [],
    preferredVersion: null,
  };
}

function detectSC2Root(customPath) {
  return detectSC2Installation(customPath).sc2Root;
}

/**
 * Opens a native Windows Folder Browser dialog so users can pick their StarCraft II folder.
 * Returns the selected folder path string, or null if cancelled.
 */
function browseForFolder(initialDir = '') {
  if (process.platform !== 'win32') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const safeInitial = String(initialDir || '').replace(/'/g, "''");
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = 'Select your StarCraft II installation folder (contains Versions\\BaseXXXXX\\SC2_x64.exe)'",
      '$dlg.ShowNewFolderButton = $false',
      safeInitial ? `if (Test-Path -LiteralPath '${safeInitial}') { $dlg.SelectedPath = '${safeInitial}' }` : '',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }",
    ].filter(Boolean).join('; ');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const picked = (stdout || '').trim();
        resolve(picked || null);
      }
    );
  });
}

function getSupport64Dir(sc2Root) {
  const support64 = path.join(sc2Root, 'Support64');
  if (fs.existsSync(support64)) return support64;
  return path.join(sc2Root, 'Support');
}

function scanMapsRecursive(baseDir, currentDir, results) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      scanMapsRecursive(baseDir, fullPath, results);
    } else if (entry.isFile() && /\.sc2map$/i.test(entry.name)) {
      try {
        const stat = fs.statSync(fullPath);
        const relPath = path.relative(baseDir, fullPath);
        results.push({
          name: entry.name.replace(/\.sc2map$/i, ''),
          fileName: entry.name,
          relativePath: relPath.replace(/\\/g, '/'),
          fullPath,
          size: stat.size,
          folder: path.dirname(relPath) === '.' ? 'Root' : path.dirname(relPath).replace(/\\/g, '/'),
        });
      } catch {
        // skip unreadable
      }
    }
  }
}

/** The first of each file name, compared without case. */
function uniqueByFileName(files) {
  const seen = new Set();
  return files.filter((f) => {
    const key = f.fileName.toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
}

/** Every local .SC2Map, including files that share a name. The app's own maps/ folder comes first. */
function listMapFiles(sc2Root, projectRoot) {
  const results = [];
  const dirs = [];

  if (projectRoot) {
    const localMapsDir = path.join(projectRoot, 'maps');
    if (fs.existsSync(localMapsDir)) {
      dirs.push(localMapsDir);
    }
  }
  if (sc2Root) {
    const sc2MapsDir = path.join(sc2Root, 'Maps');
    if (fs.existsSync(sc2MapsDir)) {
      dirs.push(sc2MapsDir);
    }
  }

  for (const dir of dirs) scanMapsRecursive(dir, dir, results);
  return results;
}

/** The map that ships in the app's maps/ folder. */
const DEFAULT_MAP_FILE = 'At Eternitys Edge LE.SC2Map';

/** The map to start with: the bundled one, else the first in the list, else null. */
function pickDefaultMap(maps) {
  return maps.find((m) => m.fileName.toLowerCase() === DEFAULT_MAP_FILE.toLowerCase()) || maps[0] || null;
}

/** The maps to choose from: one per file name. */
function listMaps(sc2Root, projectRoot) {
  return uniqueByFileName(listMapFiles(sc2Root, projectRoot)).sort((a, b) => a.name.localeCompare(b.name));
}

const fileHashCache = new Map(); // path -> { size, mtimeMs, hash }

/** Reads the file again only if its size or modification time changed. */
function hashFileSha256(filePath) {
  const key = path.resolve(filePath);
  const { size, mtimeMs } = fs.statSync(key);
  const cached = fileHashCache.get(key);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.hash;
  const hash = crypto.createHash('sha256').update(fs.readFileSync(key)).digest('hex').slice(0, 16);
  fileHashCache.set(key, { size, mtimeMs, hash });
  return hash;
}

/**
 * Looks for the wanted file among all local ones by content; its name does not matter.
 * @param {{ fileName: string, fullPath: string, size: number }[]} files
 * @param {{ fileName: string, sha256: string, size?: number }} wanted  without a hash nothing matches
 * @returns {{ status: 'ok'|'missing'|'different', file: object|null }}  different: only the name matches
 */
function findFileByHash(files, { fileName, sha256, size }) {
  const file = files.find((f) => {
    if (!sha256 || (size && f.size !== size)) return false; // another size cannot match, so do not read it
    try {
      return hashFileSha256(f.fullPath) === sha256;
    } catch {
      return false;
    }
  }) || null;
  if (file) return { status: 'ok', file };
  const wantedName = path.basename(String(fileName)).toLowerCase();
  return { status: files.some((f) => f.fileName.toLowerCase() === wantedName) ? 'different' : 'missing', file: null };
}

function labelInterface(name, address) {
  const lower = name.toLowerCase();
  if (lower.includes('tailscale') || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(address)) {
    return `${name} (Tailscale VPN)`;
  }
  if (lower.includes('zerotier')) return `${name} (ZeroTier Virtual LAN)`;
  if (lower.includes('radmin') || address.startsWith('26.')) return `${name} (Radmin VPN)`;
  if (lower.includes('hamachi') || address.startsWith('25.')) return `${name} (Hamachi VPN)`;
  return name;
}

function getLocalNetworkInterfaces() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        list.push({
          name: labelInterface(name, addr.address),
          address: addr.address,
          netmask: addr.netmask,
        });
      }
    }
  }
  // Always include loopback option for single-PC local testing
  list.push({
    name: 'Loopback (Same-PC Testing)',
    address: '127.0.0.1',
    netmask: '255.0.0.0',
  });
  return list;
}

async function detectPublicIp(timeoutMs = 3500) {
  const providers = [
    async (signal) => {
      const r = await fetch('https://api.ipify.org?format=json', { signal });
      if (!r.ok) return null;
      const j = await r.json();
      return j?.ip || null;
    },
    async (signal) => {
      const r = await fetch('https://ifconfig.me/ip', { signal });
      if (!r.ok) return null;
      return (await r.text()).trim();
    },
  ];

  for (const fn of providers) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const ip = await fn(ctrl.signal);
      clearTimeout(timer);
      if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        return ip;
      }
    } catch {
      clearTimeout(timer);
    }
  }
  return null;
}

function getReplaysDir(projectRoot) {
  const dir = path.join(projectRoot, 'replays');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function listReplays(projectRoot) {
  const dir = getReplaysDir(projectRoot);
  const files = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.sc2replay$/i.test(name)) continue;
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      files.push({
        name,
        fullPath,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
      });
    }
  } catch {
    // ignore
  }
  files.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return files;
}

function detectSC2DocsDir() {
  const home = os.homedir();
  const candidates = [
    path.join(home, 'Documents', 'StarCraft II'),
    path.join(home, 'OneDrive', 'Documents', 'StarCraft II'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // ignore
    }
  }
  return null;
}

function getHotkeysDir(projectRoot) {
  const dir = path.join(projectRoot, 'hotkeys');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** `gameDocsDir`: the StarCraft II folder of the app's own SC2 profile, if it has one. */
function listHotkeys(projectRoot, gameDocsDir = null) {
  const results = [];
  const seen = new Set();

  // 1. App's own hotkeys/ folder (highest priority — user can drop .SC2Hotkeys here)
  if (projectRoot) {
    const appDir = getHotkeysDir(projectRoot);
    try {
      for (const name of fs.readdirSync(appDir)) {
        if (!/\.sc2hotkeys$/i.test(name)) continue;
        const fullPath = path.join(appDir, name);
        const profileName = name.replace(/\.sc2hotkeys$/i, '');
        const key = profileName.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          results.push({ name: profileName, fileName: name, fullPath, source: 'App Folder' });
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. The app's own SC2 profile (edited inside its SC2), then Documents\StarCraft II
  for (const docsDir of [gameDocsDir, detectSC2DocsDir()].filter(Boolean)) {
    const source = docsDir === gameDocsDir ? 'SC2 LAN' : 'SC2 Docs';
    const scanDirs = [path.join(docsDir, 'Hotkeys')];
    const accountsDir = path.join(docsDir, 'Accounts');
    if (fs.existsSync(accountsDir)) {
      try {
        for (const acc of fs.readdirSync(accountsDir)) {
          scanDirs.push(path.join(accountsDir, acc, 'Hotkeys'));
        }
      } catch {
        // ignore
      }
    }
    for (const dir of scanDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!/\.sc2hotkeys$/i.test(name)) continue;
          const fullPath = path.join(dir, name);
          const profileName = name.replace(/\.sc2hotkeys$/i, '');
          const key = profileName.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            results.push({ name: profileName, fileName: name, fullPath, source });
          }
        }
      } catch {
        // ignore
      }
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

function applyHotkeyProfile(profileName, projectRoot, gameDocsDir = null) {
  if (!profileName) return false;
  const profiles = listHotkeys(projectRoot, gameDocsDir);
  const chosen = profiles.find((p) => p.name.toLowerCase() === profileName.toLowerCase());
  if (!chosen || !fs.existsSync(chosen.fullPath)) return false;

  const docsDir = gameDocsDir || detectSC2DocsDir();
  if (!docsDir) return false;

  const fileContent = fs.readFileSync(chosen.fullPath);
  const targetFileName = `${chosen.name}.SC2Hotkeys`;

  // Sync the .SC2Hotkeys file into <StarCraft II>\Hotkeys and all Accounts\*\Hotkeys
  const targetDirs = [path.join(docsDir, 'Hotkeys')];
  const accountsDir = path.join(docsDir, 'Accounts');
  if (fs.existsSync(accountsDir)) {
    try {
      for (const acc of fs.readdirSync(accountsDir)) {
        const accPath = path.join(accountsDir, acc);
        if (fs.statSync(accPath).isDirectory()) {
          targetDirs.push(path.join(accPath, 'Hotkeys'));
        }
      }
    } catch {
      // ignore
    }
  }

  for (const dir of targetDirs) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, targetFileName);
      // Hotkeys that the player changed later, inside the app's SC2, stay.
      if (gameDocsDir && fs.existsSync(dest) && fs.statSync(dest).mtimeMs >= fs.statSync(chosen.fullPath).mtimeMs) continue;
      if (path.resolve(dest).toLowerCase() !== path.resolve(chosen.fullPath).toLowerCase()) {
        fs.writeFileSync(dest, fileContent);
      }
    } catch {
      // ignore individual unwritable dirs
    }
  }

  // Update hotkeyprofile=<Name> in Variables.txt
  const varsPath = path.join(docsDir, 'Variables.txt');
  let varsText = '';
  if (fs.existsSync(varsPath)) {
    varsText = fs.readFileSync(varsPath, 'utf8');
  }
  if (/^hotkeyprofile=.*$/mi.test(varsText)) {
    varsText = varsText.replace(/^hotkeyprofile=.*$/mi, `hotkeyprofile=${chosen.name}`);
  } else {
    varsText = varsText.trimEnd() + `\r\nhotkeyprofile=${chosen.name}\r\n`;
  }
  fs.writeFileSync(varsPath, varsText, 'utf8');
  return true;
}

function getInterfacesDir(projectRoot) {
  const dir = path.join(projectRoot, 'interfaces');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** Every local .SC2Interface, including files that share a name. The app's interfaces/ folder comes first. */
function listObserverInterfaceFiles(projectRoot, sc2Root) {
  const results = [];

  const scanDir = (dir, source) => {
    if (!dir || !fs.existsSync(dir)) return;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.sc2interface$/i.test(name)) continue;
        const fullPath = path.join(dir, name);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        results.push({
          name: name.replace(/\.sc2interface$/i, ''),
          fileName: name,
          fullPath,
          size: stat.size,
          source,
        });
      }
    } catch {
      // ignore unreadable dirs
    }
  };

  if (projectRoot) {
    scanDir(getInterfacesDir(projectRoot), 'App Folder');
  }
  const docsDir = detectSC2DocsDir();
  if (docsDir) {
    scanDir(path.join(docsDir, 'Interfaces'), 'SC2 Docs');
  }
  if (sc2Root) {
    scanDir(path.join(sc2Root, 'Interfaces'), 'SC2 Built-in');
  }
  return results;
}

/**
 * The StarCraft II Observer/Caster interface mods (*.SC2Interface) to choose from: one per file name,
 * from the app's interfaces/ folder, Documents\StarCraft II\Interfaces\ and the SC2 folder.
 */
function listObserverInterfaces(projectRoot, sc2Root) {
  return uniqueByFileName(listObserverInterfaceFiles(projectRoot, sc2Root)).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Applies an Observer/Caster .SC2Interface mod to Interfaces\ in `gameDocsDir` (default: Documents\StarCraft II)
 * and sets observerinterface=<Name> in Variables.txt.
 * Should ONLY be called for Observer/Caster/Referee launches (never Player 1/2).
 * `sourcePath`: the exact file to use, because other local files can have the same name.
 */
function applyObserverInterface(interfaceName, projectRoot, sourcePath = '', gameDocsDir = null) {
  const docsDir = gameDocsDir || detectSC2DocsDir();
  if (!docsDir) return false;

  const targetName = sourcePath
    ? path.basename(sourcePath).replace(/\.sc2interface$/i, '')
    : String(interfaceName || '').trim();
  if (targetName) {
    const chosen = sourcePath
      ? { fileName: path.basename(sourcePath), fullPath: sourcePath }
      : listObserverInterfaces(projectRoot).find((m) => m.name.toLowerCase() === targetName.toLowerCase());
    if (chosen && fs.existsSync(chosen.fullPath)) {
      const destDir = path.join(docsDir, 'Interfaces');
      try {
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const destPath = path.join(destDir, chosen.fileName);
        if (path.resolve(destPath).toLowerCase() !== path.resolve(chosen.fullPath).toLowerCase()) {
          fs.copyFileSync(chosen.fullPath, destPath);
        }
      } catch {
        // ignore copy errors
      }
    }
  }

  const varsPath = path.join(docsDir, 'Variables.txt');
  let varsText = '';
  if (fs.existsSync(varsPath)) {
    varsText = fs.readFileSync(varsPath, 'utf8');
  }
  const value = targetName || 'Default';
  if (/^observerinterface=.*$/mi.test(varsText)) {
    varsText = varsText.replace(/^observerinterface=.*$/mi, `observerinterface=${value}`);
  } else {
    varsText = varsText.trimEnd() + `\r\nobserverinterface=${value}\r\n`;
  }
  fs.writeFileSync(varsPath, varsText, 'utf8');
  return true;
}

module.exports = {
  detectSC2Root,
  detectSC2Installation,
  isValidSC2Root,
  listBaseVersions,
  pickPreferredBaseVersion,
  findSC2PathsFromRegistry,
  findSC2PathsFromBattleNetConfig,
  findSC2PathsFromProductDb,
  findSC2PathsFromDriveScan,
  browseForFolder,
  getSupport64Dir,
  listMaps,
  listMapFiles,
  pickDefaultMap,
  hashFileSha256,
  findFileByHash,
  getLocalNetworkInterfaces,
  detectPublicIp,
  getReplaysDir,
  listReplays,
  detectSC2DocsDir,
  getHotkeysDir,
  listHotkeys,
  applyHotkeyProfile,
  getInterfacesDir,
  listObserverInterfaces,
  listObserverInterfaceFiles,
  applyObserverInterface,
};
