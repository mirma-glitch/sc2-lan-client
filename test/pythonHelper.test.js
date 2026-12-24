'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('child_process');
const {
  PYTHON_VERSION, ZIP_NAME, RUNTIME_FILES, PythonRuntimeError, verifyRuntime, loadRuntime, ensurePythonRuntime,
} = require('../src/sc2/pythonRuntime');
const { runHelper } = require('../src/sc2/helperRunner');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const PSF_SUBJECT = 'CN=Python Software Foundation, O=Python Software Foundation, L=Beaverton, S=Oregon, C=US';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A tiny stand-in runtime with one "signed" file and one plain file. */
function fakeRuntime(dir) {
  const contents = { 'python.exe': 'EXE', 'python314._pth': 'PTH' };
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(contents)) fs.writeFileSync(path.join(dir, name), data);
  return {
    'python.exe': { sha256: sha256('EXE'), signer: 'Python Software Foundation' },
    'python314._pth': { sha256: sha256('PTH') },
  };
}

const signedBy = (subject, signed = true) => async (paths) =>
  paths.map((p) => ({ path: p, exists: true, signed, status: signed ? 'Valid' : 'NotSigned', subject, thumbprint: 'AB', timestamped: true }));

/** Uses the installed runtime; never downloads during tests. */
async function runtimeOrSkip(t) {
  if (process.platform !== 'win32') {
    t.skip('Windows only');
    return null;
  }
  try {
    return await ensurePythonRuntime({ allowDownload: false });
  } catch (err) {
    if (!/not installed/.test(err.message)) throw err;
    t.skip('portable Python is not installed; start the app once');
    return null;
  }
}

test('verifyRuntime accepts only the exact file set, hashes and vendor signatures', async (t) => {
  const dir = path.join(tmpDir(t), 'rt');
  const files = fakeRuntime(dir);
  const good = signedBy(PSF_SUBJECT);

  let asked = null;
  const sig = await verifyRuntime(dir, { files, getSignatures: (p) => { asked = p; return good(p); } });
  assert.equal(sig.signed, true);
  assert.equal(sig.path, undefined, 'local paths must not reach lobby peers');
  assert.deepEqual(asked.map((p) => path.basename(p)), ['python.exe'], 'only PE files need a signature');

  await assert.rejects(verifyRuntime(dir, { files, getSignatures: signedBy(PSF_SUBJECT, false) }), /signature check failed: python\.exe/);
  await assert.rejects(verifyRuntime(dir, { files, getSignatures: signedBy('CN=x, O=Python Software Foundation Ltd') }), /signature check failed/);
  await assert.rejects(verifyRuntime(dir, { files, getSignatures: async () => { throw new Error('boom'); } }), /could not read signatures: boom/);

  fs.writeFileSync(path.join(dir, 'evil.dll'), 'x');
  await assert.rejects(verifyRuntime(dir, { files, getSignatures: good }), /unexpected file\(s\): evil\.dll/);
  fs.rmSync(path.join(dir, 'evil.dll'));

  fs.writeFileSync(path.join(dir, 'python314._pth'), 'TAMPERED');
  await assert.rejects(verifyRuntime(dir, { files, getSignatures: good }), /SHA-256 mismatch: python314\._pth/);
  fs.rmSync(path.join(dir, 'python314._pth'));
  await assert.rejects(verifyRuntime(dir, { files, getSignatures: good }), /missing file\(s\): python314\._pth/);
});

test('every PE file in the pinned manifest has a required signer', () => {
  for (const [name, { signer, sha256: hash }] of Object.entries(RUNTIME_FILES)) {
    assert.equal(Boolean(signer), /\.(exe|dll|pyd)$/.test(name), name);
    assert.match(hash, /^[0-9a-f]{64}$/);
  }
});

test('loadRuntime installs from a drop-in zip without network and refuses a wrong zip', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const root = tmpDir(t);
  const src = path.join(root, 'src');
  const files = fakeRuntime(src);
  fs.writeFileSync(path.join(src, 'unused.pyd'), 'not needed');
  const zip = path.join(root, 'made.zip');
  await new Promise((resolve, reject) => execFile(
    path.join(process.env.SystemRoot, 'System32', 'tar.exe'),
    ['-a', '-cf', zip, '-C', src, 'python.exe', 'python314._pth', 'unused.pyd'],
    { timeout: 20000 }, (err) => (err ? reject(err) : resolve())));
  const zipBytes = fs.readFileSync(zip);
  const pythonDir = path.join(root, 'python');
  const base = {
    pythonDir, files, zipSha256: sha256(zipBytes), getSignatures: signedBy(PSF_SUBJECT),
    download: async () => { throw new Error('offline'); },
  };

  await assert.rejects(loadRuntime({ ...base, allowDownload: false }), /not installed/);
  await assert.rejects(loadRuntime(base), (err) => err instanceof PythonRuntimeError && /offline.*data\\python/.test(err.message));

  fs.writeFileSync(path.join(pythonDir, ZIP_NAME), 'corrupt');
  await assert.rejects(loadRuntime(base), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(path.join(pythonDir, PYTHON_VERSION)), false);

  fs.writeFileSync(path.join(pythonDir, ZIP_NAME), zipBytes);
  const rt = await loadRuntime({ ...base, allowDownload: false });
  assert.deepEqual(fs.readdirSync(path.dirname(rt.pythonExe)).sort(), ['python.exe', 'python314._pth']);

  // Downloaded copy goes through the same checks, and no temporary files are left.
  fs.rmSync(path.join(pythonDir, ZIP_NAME));
  fs.rmSync(path.join(pythonDir, PYTHON_VERSION), { recursive: true });
  await loadRuntime({ ...base, download: async (dest) => fs.writeFileSync(dest, zipBytes) });
  assert.deepEqual(fs.readdirSync(pythonDir), [PYTHON_VERSION]);
});

test('runHelper streams events, returns the result, and honours timeout and abort', async (t) => {
  const rt = await runtimeOrSkip(t);
  if (!rt) return;
  const mainPath = path.join(tmpDir(t), 'fake_main.py');
  fs.writeFileSync(mainPath, [
    'import sys, time',
    'mode = sys.argv[1]',
    'print(\'{"type":"event","event":"armed"}\', flush=True)',
    'if mode == "hang": time.sleep(30)',
    'if mode == "crash": sys.exit("kaboom")',
    'print(\'{"type":"result","ok":false,"code":2,"error":"Slot mismatch"}\')',
    'sys.exit(2)',
  ].join('\n'));

  const events = [];
  const res = await runHelper(rt.pythonExe, 'ok', [], { mainPath, onEvent: (e) => events.push(e.event) });
  assert.deepEqual(events, ['armed']);
  assert.equal(res.exitCode, 2);
  assert.equal(res.error, 'Slot mismatch');
  assert.deepEqual(res.parsedJson, { ok: false, code: 2, error: 'Slot mismatch' });

  const crash = await runHelper(rt.pythonExe, 'crash', [], { mainPath });
  assert.equal(crash.ok, false);
  assert.match(crash.error, /kaboom/);

  const slow = await runHelper(rt.pythonExe, 'hang', [], { mainPath, timeoutMs: 700 });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /timed out after 700 ms/);

  const abort = new AbortController();
  const stopped = await runHelper(rt.pythonExe, 'hang', [], { mainPath, timeoutMs: 0, signal: abort.signal, onEvent: () => abort.abort() });
  assert.equal(stopped.ok, false);
  assert.ok(stopped.elapsedMs < 10000);

  const missing = await runHelper(path.join(os.tmpdir(), 'no-such-python.exe'), 'probe');
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'ENOENT');
});

test('Python helper passes its fake-memory suite (parity, guards, rollback)', async (t) => {
  const rt = await runtimeOrSkip(t);
  if (!rt) return;
  await new Promise((resolve, reject) => execFile(
    rt.pythonExe, ['-I', '-S', '-B', path.join(__dirname, 'helper', 'helper_tests.py')],
    { encoding: 'utf8', timeout: 60000, windowsHide: true },
    (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve())));
});
