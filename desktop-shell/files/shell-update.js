'use strict';
/* Lazy Billing desktop SHELL over-the-air update.
 *
 * The Electron shell (main process, preloads, WhatsApp sender) updates
 * inbuilt from https://app.lazybilling.in/desktop-shell/ — no ZIP download.
 * Safety rules:
 *  - The manifest must carry a valid Ed25519 signature from the key below.
 *    Even a compromised website/GitHub cannot forge a shell update.
 *  - Every file is sha256-verified against the signed manifest, size-capped,
 *    name-whitelisted (no paths), and JS files must compile before applying.
 *  - New shell is staged, then swapped in as userData/shell/current with the
 *    old one kept as shell/previous. It only takes effect on next launch.
 *  - The tiny loader in app.asar boot-checks the OTA shell: if it crashes
 *    before signalling a good boot twice, the loader rolls back to
 *    previous/bundled automatically and marks that version declined.
 *  - Only JS/HTML shell files update this way. Electron itself and native
 *    node_modules (Baileys) still need a fresh ZIP if they ever change.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const LOADER_VERSION = 1;
const DEFAULT_MANIFEST_URL = 'https://app.lazybilling.in/desktop-shell/manifest.json';
const PUBLIC_KEY_PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA67UNwmCLy+MZgH5CL0c4U++PvnpEyK8AryBjneNonj0=\n-----END PUBLIC KEY-----\n';
const ALLOWED_FILES = new Set([
  'shell-main.js', 'shell-update.js', 'preload.js', 'wa-preload.js',
  'wa-sender.js', 'wa-ui.html', 'auth-utils.js',
]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const shellRoot = (userData) => path.join(userData, 'shell');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function declinedVersion(userData) {
  const d = readJson(path.join(shellRoot(userData), 'declined.json'), {});
  return Number.isInteger(d.version) ? d.version : null;
}
function setDeclined(userData, version) {
  try {
    fs.mkdirSync(shellRoot(userData), { recursive: true });
    fs.writeFileSync(path.join(shellRoot(userData), 'declined.json'),
      JSON.stringify({ version, at: new Date().toISOString() }));
  } catch { /* ignore */ }
}

function validateManifest(m) {
  if (!m || typeof m !== 'object') return 'manifest not an object';
  if (!Number.isInteger(m.shellVersion) || m.shellVersion < 1) return 'bad shellVersion';
  if (!Number.isInteger(m.minLoader) || m.minLoader > LOADER_VERSION) return 'needs newer loader (ZIP)';
  if (!m.files || typeof m.files !== 'object') return 'no files';
  const names = Object.keys(m.files);
  if (!names.includes('shell-main.js')) return 'shell-main.js missing';
  let total = 0;
  for (const name of names) {
    if (!ALLOWED_FILES.has(name)) return 'file not allowed: ' + name;
    const f = m.files[name];
    if (!f || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) return 'bad hash for ' + name;
    if (!Number.isInteger(f.size) || f.size < 1 || f.size > MAX_FILE_BYTES) return 'bad size for ' + name;
    total += f.size;
  }
  if (total > MAX_TOTAL_BYTES) return 'shell too large';
  return null;
}

/* Download + verify + stage + swap. Returns {status, detail, version}.
 * status: latest | declined | applied | error | invalid */
async function checkShellUpdate(opts) {
  const { manual, dialog, mainWindow, userData, currentVersion, app } = opts;
  const auto = process.env.LAZY_UPDATE_AUTO === '1';
  const manifestUrl = process.env.LAZY_SHELL_MANIFEST_URL || DEFAULT_MANIFEST_URL;
  let manifestBytes, sigBytes;
  try {
    const [mRes, sRes] = await Promise.all([
      fetch(manifestUrl, { cache: 'no-store', signal: AbortSignal.timeout(15000) }),
      fetch(manifestUrl.replace(/manifest\.json$/, 'manifest.sig'),
        { cache: 'no-store', signal: AbortSignal.timeout(15000) }),
    ]);
    if (!mRes.ok) throw new Error('manifest HTTP ' + mRes.status);
    if (!sRes.ok) throw new Error('signature HTTP ' + sRes.status);
    manifestBytes = Buffer.from(await mRes.arrayBuffer());
    sigBytes = Buffer.from((await sRes.text()).trim(), 'base64');
  } catch (e) {
    return { status: 'error', detail: String(e && e.message || e) };
  }
  let signatureOk = false;
  try {
    signatureOk = crypto.verify(null, manifestBytes, PUBLIC_KEY_PEM, sigBytes);
  } catch { signatureOk = false; }
  if (!signatureOk) return { status: 'invalid', detail: 'signature check failed' };

  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { return { status: 'invalid', detail: 'manifest is not JSON' }; }
  const invalid = validateManifest(manifest);
  if (invalid) return { status: 'invalid', detail: invalid };

  const version = manifest.shellVersion;
  if (version <= currentVersion) return { status: 'latest', version };
  if (!manual && !auto && declinedVersion(userData) === version) {
    return { status: 'declined', version };
  }

  if (!auto && mainWindow) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question', title: 'Lazy Billing update',
      message: 'A newer desktop version (v' + version + ') is available.',
      detail: 'Update inside the app now? No ZIP download needed. '
        + 'Your bills and data stay on this computer. The app will restart once to finish.',
      buttons: ['Update now', 'Later'], defaultId: 0, cancelId: 1,
    });
    if (response !== 0) { setDeclined(userData, version); return { status: 'declined', version }; }
  }

  // Stage into a fresh folder; nothing live is touched until all verified.
  const root = shellRoot(userData);
  const staging = path.join(root, 'staging-' + version);
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    const base = manifestUrl.replace(/manifest\.json$/, '');
    for (const [name, meta] of Object.entries(manifest.files)) {
      const res = await fetch(base + 'files/' + name,
        { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(name + ' HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== meta.size) throw new Error(name + ' size mismatch');
      if (sha256(buf) !== meta.sha256) throw new Error(name + ' hash mismatch');
      if (name.endsWith('.js')) new vm.Script(buf.toString('utf8'), { filename: name });
      fs.writeFileSync(path.join(staging, name), buf);
    }
    fs.writeFileSync(path.join(staging, 'shell.json'), JSON.stringify({
      version, appliedAt: new Date().toISOString(), source: 'ota',
      files: Object.fromEntries(Object.entries(manifest.files)
        .map(([n, f]) => [n, f.sha256])),
    }, null, 2));
  } catch (e) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
    return { status: 'error', version, detail: String(e && e.message || e) };
  }

  // Swap: current -> previous (rollback copy), staging -> current.
  const current = path.join(root, 'current');
  const previous = path.join(root, 'previous');
  try {
    fs.rmSync(previous, { recursive: true, force: true });
    if (fs.existsSync(current)) fs.renameSync(current, previous);
    fs.renameSync(staging, current);
    try { fs.rmSync(path.join(root, 'boot.json'), { force: true }); } catch { /* ignore */ }
  } catch (e) {
    // Best effort: put the old current back if the swap half-happened.
    try {
      if (!fs.existsSync(current) && fs.existsSync(previous)) fs.renameSync(previous, current);
    } catch { /* ignore */ }
    return { status: 'error', version, detail: 'apply failed: ' + (e && e.message || e) };
  }

  if (auto) return { status: 'applied', version };
  if (mainWindow) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: 'Lazy Billing update',
      message: 'Desktop v' + version + ' downloaded.',
      detail: 'Restart Lazy Billing now to finish the update?',
      buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
    });
    if (response === 0 && app) { app.relaunch(); app.exit(0); }
  }
  return { status: 'applied', version };
}

/* Manual escape hatch (Help menu): drop the OTA shell, boot bundled next. */
function rollbackToBundled(userData) {
  const root = shellRoot(userData);
  const current = path.join(root, 'current');
  try {
    const meta = readJson(path.join(current, 'shell.json'), {});
    if (Number.isInteger(meta.version)) setDeclined(userData, meta.version);
    if (fs.existsSync(current)) {
      const dest = path.join(root, 'rolled-back-' + Date.now());
      fs.renameSync(current, dest);
    }
    try { fs.rmSync(path.join(root, 'boot.json'), { force: true }); } catch { /* ignore */ }
    return true;
  } catch { return false; }
}

module.exports = { checkShellUpdate, rollbackToBundled, validateManifest, LOADER_VERSION };
