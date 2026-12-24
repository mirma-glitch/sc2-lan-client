'use strict';

/**
 * Locates, installs and verifies the portable Python that runs src/sc2/helper/.
 *
 * The runtime is the official python.org embeddable package, reduced to the files the
 * helper needs, in data/python/<version>/ (gitignored). It is trusted only if every file
 * matches its pinned SHA-256, there are no other files, and every executable file has a
 * valid Authenticode signature from its expected vendor. System Python is never used.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const PYTHON_VERSION = '3.14.11';
const ZIP_NAME = `python-${PYTHON_VERSION}-embed-amd64.zip`;
const ZIP_URL = `https://www.python.org/ftp/python/${PYTHON_VERSION}/${ZIP_NAME}`;
const ZIP_SHA256 = '52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964';
const ZIP_MAX_BYTES = 32 * 1024 * 1024;
const PYTHON_DIR = path.join(__dirname, '..', '..', 'data', 'python');

const PSF = 'Python Software Foundation';
const MICROSOFT = 'Microsoft Corporation';

/** Every file of the runtime. `signer` is the certificate organization; set for all PE files. */
const RUNTIME_FILES = {
  'python.exe': { sha256: 'fc50e7da042c5afdf66de615ddeb8aeea12bbfe098edd81b82340dbd9d8d0da6', signer: PSF },
  'python314.dll': { sha256: 'b197419fe856549a3615d2040de386aca089b8c4a76905079dd2fed2bad528b4', signer: PSF },
  '_ctypes.pyd': { sha256: '3e934dd40386d47440609a03dc5c6562b237641a3b88ed14ea7fde38148f62e6', signer: PSF },
  'libffi-8.dll': { sha256: 'eff52743773eb550fcc6ce3efc37c85724502233b6b002a35496d828bd7b280a', signer: PSF },
  'vcruntime140.dll': { sha256: 'd1f4225df2cd877dbf130d5668a021dce3f94118455ff5ec952061c30afc9ce7', signer: MICROSOFT },
  'vcruntime140_1.dll': { sha256: 'a7146c08f89fe5b04541ab507cdb59ff7b44534d4ba3c668a426c6450a03434e', signer: MICROSOFT },
  'python314.zip': { sha256: 'd0290f279047beb72b5fa10df41d20c7ea375bf0028bdd19454def713f9a2fd9' },
  'python314._pth': { sha256: '2ed7ccda80e9e28ab5877902a9a325586c8a7b7b3e6731d944565bee082e216c' },
  'LICENSE.txt': { sha256: '935cf13e19f8c31b497d20b05d73623431a226b230c3599bc30fa3348979bc68' },
};

const UNKNOWN_SIGNATURE = { exists: false, signed: false, status: 'Missing', subject: null, thumbprint: null, timestamped: false };

/** The runtime is missing or untrusted. This is not a Smart App Control block. */
class PythonRuntimeError extends Error {
  constructor(message, { signature = UNKNOWN_SIGNATURE } = {}) {
    super(message);
    this.name = 'PythonRuntimeError';
    this.signature = signature;
  }
}

function system32(...parts) {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts);
}

async function sha256File(filePath) {
  return crypto.createHash('sha256').update(await fs.promises.readFile(filePath)).digest('hex');
}

/**
 * Authenticode status of many files with one PowerShell start (Get-AuthenticodeSignature
 * also works in Constrained Language Mode under Smart App Control).
 */
async function getAuthenticodeSignatures(filePaths) {
  const list = filePaths.map((p) => `'${p.replace(/'/g, "''")}'`).join(',');
  const script = `ConvertTo-Json -Compress @(Get-AuthenticodeSignature -LiteralPath ${list} | ForEach-Object { [pscustomobject]@{ path = $_.Path; status = $_.Status.ToString(); subject = $_.SignerCertificate.Subject; thumbprint = $_.SignerCertificate.Thumbprint; timestamped = [bool]$_.TimeStamperCertificate } })`;
  // A PSModulePath inherited from PowerShell 7 stops Windows PowerShell from loading its own modules.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  const { stdout } = await execFileAsync(
    system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 20000, env }
  );
  return JSON.parse(stdout).map((s) => ({ ...s, exists: true, signed: s.status === 'Valid' }));
}

async function verifyHashes(dir, files) {
  const expected = Object.keys(files);
  const present = await fs.promises.readdir(dir);
  const extra = present.filter((name) => !expected.includes(name));
  const missing = expected.filter((name) => !present.includes(name));
  if (extra.length) throw new PythonRuntimeError(`unexpected file(s): ${extra.join(', ')}`);
  if (missing.length) throw new PythonRuntimeError(`missing file(s): ${missing.join(', ')}`);
  await Promise.all(expected.map(async (name) => {
    if (await sha256File(path.join(dir, name)) !== files[name].sha256) {
      throw new PythonRuntimeError(`SHA-256 mismatch: ${name}`);
    }
  }));
}

function checkSignatures(files, signatures) {
  const byName = new Map(signatures.map((s) => [path.basename(s.path || '').toLowerCase(), s]));
  const signature = byName.get('python.exe') || UNKNOWN_SIGNATURE;
  for (const [name, { signer }] of Object.entries(files)) {
    if (!signer) continue;
    const s = byName.get(name.toLowerCase());
    const signedByVendor = (s?.subject || '').split(/,\s*/).includes(`O=${signer}`);
    if (!s?.signed || !signedByVendor) {
      throw new PythonRuntimeError(
        `signature check failed: ${name} (${s?.status || 'Unknown'}, ${s?.subject || 'no signer'})`,
        { signature: { ...signature, signed: false } }
      );
    }
  }
  const { path: _localPath, ...shareable } = signature; // sent to lobby peers with the helper status
  return shareable;
}

/** Throws PythonRuntimeError unless `dir` is exactly the pinned, vendor-signed runtime. */
async function verifyRuntime(dir, { files = RUNTIME_FILES, getSignatures = getAuthenticodeSignatures } = {}) {
  const pePaths = Object.keys(files).filter((n) => files[n].signer).map((n) => path.join(dir, n));
  // Both checks only read, so they can overlap; both must pass before anything is run.
  const [hashes, signatures] = await Promise.allSettled([verifyHashes(dir, files), getSignatures(pePaths)]);
  if (hashes.status === 'rejected') throw hashes.reason;
  if (signatures.status === 'rejected') {
    throw new PythonRuntimeError(`could not read signatures: ${signatures.reason?.message || signatures.reason}`);
  }
  return checkSignatures(files, signatures.value);
}

async function downloadZip(destPath, { fetchFn = fetch } = {}) {
  const res = await fetchFn(ZIP_URL, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from python.org`);
  if (Number(res.headers.get('content-length')) > ZIP_MAX_BYTES) throw new Error('download is larger than expected');
  await fs.promises.writeFile(destPath, Buffer.from(await res.arrayBuffer()));
}

async function verifyZip(zipPath, zipSha256) {
  if (await sha256File(zipPath) !== zipSha256) {
    throw new PythonRuntimeError(`SHA-256 mismatch: ${path.basename(zipPath)}`);
  }
}

async function installRuntime(targetDir, { pythonDir, allowDownload, zipSha256, files, download }) {
  await fs.promises.mkdir(pythonDir, { recursive: true });
  const workDir = await fs.promises.mkdtemp(path.join(pythonDir, '.install-'));
  try {
    let zipPath = path.join(pythonDir, ZIP_NAME); // offline drop-in
    if (!fs.existsSync(zipPath)) {
      if (!allowDownload) throw new PythonRuntimeError('not installed');
      zipPath = path.join(workDir, ZIP_NAME);
      try {
        await download(zipPath);
      } catch (err) {
        throw new PythonRuntimeError(
          `download failed (${err?.message || err}). Connect to the internet and restart the app, or put ${ZIP_NAME} from python.org in data\\python`
        );
      }
    }
    await verifyZip(zipPath, zipSha256);
    const outDir = path.join(workDir, 'out');
    await fs.promises.mkdir(outDir);
    await execFileAsync(system32('tar.exe'), ['-xf', zipPath, '-C', outDir, ...Object.keys(files)], { windowsHide: true, timeout: 60000 });
    // Rename last, so an interrupted install never leaves a partial runtime behind.
    await fs.promises.rename(outDir, targetDir);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

async function loadRuntime({
  pythonDir = PYTHON_DIR,
  allowDownload = true,
  zipSha256 = ZIP_SHA256,
  files = RUNTIME_FILES,
  download = downloadZip,
  getSignatures = getAuthenticodeSignatures,
} = {}) {
  const dir = path.join(pythonDir, PYTHON_VERSION);
  try {
    if (!fs.existsSync(dir)) await installRuntime(dir, { pythonDir, allowDownload, zipSha256, files, download });
    const signature = await verifyRuntime(dir, { files, getSignatures });
    return { pythonExe: path.join(dir, 'python.exe'), version: PYTHON_VERSION, signature };
  } catch (err) {
    const hint = fs.existsSync(dir) ? ` Delete data\\python\\${PYTHON_VERSION} and restart the app to reinstall it.` : '';
    throw new PythonRuntimeError(`Portable Python ${PYTHON_VERSION}: ${err?.message || err}.${hint}`, { signature: err?.signature });
  }
}

let _runtime = null;

/** Installs if needed and verifies once per app start. A failure is not remembered. */
function ensurePythonRuntime({ allowDownload = true } = {}) {
  if (!_runtime) {
    const attempt = loadRuntime({ allowDownload });
    _runtime = attempt;
    attempt.catch(() => { if (_runtime === attempt) _runtime = null; });
  }
  return _runtime;
}

module.exports = {
  PYTHON_VERSION,
  PYTHON_DIR,
  ZIP_NAME,
  ZIP_SHA256,
  RUNTIME_FILES,
  UNKNOWN_SIGNATURE,
  PythonRuntimeError,
  getAuthenticodeSignatures,
  verifyRuntime,
  loadRuntime,
  ensurePythonRuntime,
};
