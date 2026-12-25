'use strict';
/* Lazy Billing — Windows desktop shell (Electron main process).
 * Loaded by the tiny boot loader in app.asar (see ../main.js): either the
 * bundled copy in shell/ or a signed OTA copy in userData/shell/current, so
 * shell fixes update inside the app with no ZIP download.
 * Bundled HTML served over a privileged app://lazybilling/ origin so that
 * localStorage / IndexedDB persist in the Chromium profile under userData
 * (%APPDATA%\Lazy Billing on Windows), independent of install location.
 * HTML OTA: checks https://app.lazybilling.in/index.html on launch,
 * prompts, backs up, swaps userData/ota/index.html (same origin => data kept).
 * Shell OTA: see shell-update.js. Rollbacks live in the Help menu.
 */
const { app, BrowserWindow, Menu, shell, dialog, protocol, session, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const vm = require('vm');
const { createEngine, createBaileysTransport } = require('./wa-sender');
const { checkShellUpdate, rollbackToBundled } = require('./shell-update');
const { patchHtmlForDesktopAuth, rewriteAuthUrl, tokenReturnTarget } = require('./auth-utils');

const APP_ORIGIN = 'app://lazybilling';
const APP_URL = APP_ORIGIN + '/index.html';
const OTA_URL = 'https://app.lazybilling.in/index.html';
const SMOKE = process.env.LAZY_SMOKE === '1';
const DEV = !app.isPackaged || process.env.LAZY_DEVTOOLS === '1';

// Snapdragon / Windows ARM64 PCs run this x64 build under emulation; GPU
// hardware acceleration there can leave a blank dark window (renderer paint
// failure) even though the page loaded (2026-12-19 shop PC). This is a
// forms/billing UI — software rendering is plenty and far more compatible
// on every Windows PC. Must run before app ready; shell loads pre-ready.
try { app.disableHardwareAcceleration(); } catch { /* ignore */ }
try { app.commandLine.appendSwitch('disable-gpu-sandbox'); } catch { /* ignore */ }

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// Single-instance lock is taken by the boot loader before this shell loads.
const RESOURCE_ROOT = global.__lazyResourceRoot || path.join(__dirname, '..');
const SHELL_VERSION = Number(global.__lazyShellVersion) || 0;
const SHELL_SOURCE = global.__lazyShellSource || 'bundled';

const userData = () => app.getPath('userData');
const bundledHtml = () => path.join(RESOURCE_ROOT, 'app', 'index.html');
const otaDir = () => path.join(userData(), 'ota');
const otaHtml = () => path.join(otaDir(), 'index.html');
const otaMeta = () => path.join(otaDir(), 'meta.json');
let otaDisabledThisRun = false;
const effectiveHtml = () => (!otaDisabledThisRun && fs.existsSync(otaHtml())) ? otaHtml() : bundledHtml();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let mainWindow = null;
let zoomLock = 0; // v77: saved zoom level, pinch/Ctrl-scroll se nahi badlega

/* ---------- window state ---------- */
const stateFile = () => path.join(userData(), 'window-state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}
function saveState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const b = mainWindow.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({
      ...b, maximized: mainWindow.isMaximized(), zoom: mainWindow.webContents.getZoomLevel(),
    }));
  } catch { /* ignore */ }
}

/* ---------- auth / navigation policy ---------- */
// Hosts allowed to navigate inside the app window / popups (sign-in + payment).
const IN_APP_HOSTS = [
  /(^|\.)supabase\.co$/, /(^|\.)accounts\.google\.com$/, /(^|\.)google\.com$/,
  /(^|\.)razorpay\.com$/, /(^|\.)googleapis\.com$/, /(^|\.)gstatic\.com$/,
  // Our own sign-in return / website sign-in must stay inside the app:
  // opening it in Chrome strands the OAuth session there (Google consent
  // 400 malformed) and the token can never come back to the desktop copy.
  /^app\.lazybilling\.in$/, /^lazy-billing\.pages\.dev$/,
];
function authLog(msg, url) {
  try {
    let where = '';
    if (url) { const u = new URL(url); where = ' ' + u.protocol + '//' + u.hostname + u.pathname; }
    fs.appendFileSync(path.join(userData(), 'auth-debug.log'), new Date().toISOString() + ' ' + msg + where + '\n');
  } catch { /* ignore */ }
}
function driveCallbackParams(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'app.lazybilling.in' || !/^\/drive-callback(?:\.html)?$/.test(u.pathname)) return null;
    const p = {};
    const raw = (u.hash || '').replace(/^#/, '') || (u.search || '').replace(/^\?/, '');
    new URLSearchParams(raw).forEach((v, k) => { p[k] = v; });
    return (p.access_token || p.error) ? p : null;
  } catch { return null; }
}
function deliverDriveCallback(contents, popup, params) {
  // Callers pass a boolean. Accept a predicate too so a future caller
  // mismatch can never crash the main process on Drive return (v69 bug:
  // boolean was called as isPopup() -> TypeError on every Drive callback).
  const isPopupWindow = typeof popup === 'function' ? !!popup() : !!popup;
  authLog('drive-callback-intercepted', 'https://app.lazybilling.in/drive-callback.html');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.executeJavaScript(
      'window.__lazyDriveCallback && window.__lazyDriveCallback(' + JSON.stringify(params) + ')'
    ).then((ok) => {
      if (ok || !params.access_token) return;
      // Fallback: never lose a Drive token (e.g. pending request was cleared).
      const exp = Date.now() + (Number(params.expires_in) || 3600) * 1000;
      const rec = JSON.stringify({ t: params.access_token, e: exp, w: '' });
      return mainWindow.webContents.executeJavaScript(
        'try{localStorage.setItem("gdTok",' + JSON.stringify(rec) + ');' +
        'localStorage.setItem("lvTok",' + JSON.stringify(rec) + ');' +
        'localStorage.setItem("gdLinked","1");' +
        'if(window.lvSyncNow)window.lvSyncNow()}catch(e){} true'
      );
    }).catch(() => {});
    mainWindow.focus();
  }
  if (isPopupWindow) {
    const w = BrowserWindow.fromWebContents(contents);
    if (w && w !== mainWindow && !w.isDestroyed()) w.close();
  }
}
const guardedContents = new WeakSet();
function isAuthHost(hostname) {
  return /(^|\.)google\.[a-z.]+$/.test(hostname) || /(^|\.)supabase\.co$/.test(hostname)
    || /(^|\.)lazybilling\.in$/.test(hostname) || hostname === 'lazy-billing.pages.dev'
    || /(^|\.)gstatic\.com$/.test(hostname) || /(^|\.)razorpay\.com$/.test(hostname)
    || /(^|\.)googleapis\.com$/.test(hostname);
}
function guardNavigation(contents, _isPopupHint) {
  const isPopup = () => !(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === contents);
  if (guardedContents.has(contents)) return;
  guardedContents.add(contents);
  const onNav = (event, url) => {
    if (/supabase\.co|accounts\.google|app\.lazybilling/.test(url)) authLog('nav', url);
    const driveParams = driveCallbackParams(url);
    if (driveParams) { event.preventDefault(); deliverDriveCallback(contents, isPopup(), driveParams); return; }
    const rewritten = rewriteAuthUrl(url);
    if (rewritten && rewritten !== url) {
      event.preventDefault();
      contents.loadURL(rewritten);
      return;
    }
    const target = tokenReturnTarget(url);
    if (target) { authLog('token-return-intercepted', url);
      event.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(target);
        mainWindow.focus();
      }
      if (isPopup()) { const w = BrowserWindow.fromWebContents(contents); if (w) w.close(); }
      return;
    }
    let u; try { u = new URL(url); } catch { return; }
    if (u.protocol === 'app:' || u.protocol === 'about:' || u.protocol === 'blob:' || u.protocol === 'data:') return;
    if (isAuthHost(u.hostname) || IN_APP_HOSTS.some((re) => re.test(u.hostname))) return; // OAuth / payment stays in-app, never Chrome
    // Everything else (wa.me, terms, help links...) -> system browser
    event.preventDefault();
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' || u.protocol === 'tel:') {
      shell.openExternal(url);
    }
  };
  contents.on('will-navigate', onNav);
  contents.on('will-redirect', onNav);
  // Belt-and-braces: if a token return ever lands on the web domain in this
  // window, replay it into the local app instead of stranding the user there.
  contents.on('did-navigate', (_e, url) => {
    const driveParams = driveCallbackParams(url);
    if (driveParams) { deliverDriveCallback(contents, isPopup(), driveParams); return; }
    const target = tokenReturnTarget(url);
    if (target && !String(url).startsWith(APP_ORIGIN)) {
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.loadURL(target); mainWindow.focus(); }
      if (isPopup()) { const w = BrowserWindow.fromWebContents(contents); if (w) w.close(); }
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (!url || url === 'about:blank') return { action: 'allow' }; // print windows
    let u; try { u = new URL(url); } catch { return { action: 'deny' }; }
    if (u.protocol === 'app:') return { action: 'allow' };
    authLog('window-open', url);
    if (isAuthHost(u.hostname) || IN_APP_HOSTS.some((re) => re.test(u.hostname))) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520, height: 680, autoHideMenuBar: true, title: 'Lazy Billing',
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' || u.protocol === 'tel:') {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child) => guardNavigation(child.webContents, true));
}

/* ---------- OTA ---------- */
function readMeta() { try { return JSON.parse(fs.readFileSync(otaMeta(), 'utf8')); } catch { return {}; } }
function writeMeta(m) { fs.mkdirSync(otaDir(), { recursive: true }); fs.writeFileSync(otaMeta(), JSON.stringify(m, null, 2)); }


/* OTA validation: every inline script must compile. A stray closing script
   tag inside a JS string (v58 bug) truncates a block -> syntax error here,
   so a corrupt build is never offered/applied. */
function validateHtml(buf) {
  const html = buf.toString('utf8');
  if (buf.length < 300000) return 'too small';
  if (!/<title>\s*Lazy Billing/i.test(html.slice(0, 200000))) return 'not Lazy Billing';
  if (!/supabase/i.test(html)) return 'missing supabase';
  if (!/<\/html>\s*$/i.test(html.trim())) return 'truncated html';
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let m, n = 0;
  while ((m = re.exec(html))) {
    n++;
    try { new vm.Script(m[1]); } catch (e) { return 'script ' + n + ' syntax: ' + e.message; }
  }
  if (n < 50) return 'too few scripts (' + n + ')';
  return null;
}

async function checkHtmlUpdate(manual) {
  let buf;
  try {
    const res = await fetch(OTA_URL, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return { status: 'error', detail: String(e && e.message || e) };
  }
  // Sanity-validate (incl. every script compiles) before ever offering a swap.
  const invalid = validateHtml(buf);
  if (invalid) return { status: 'invalid', detail: invalid };
  const newHash = sha256(buf);
  let curHash = null;
  try { curHash = sha256(fs.readFileSync(effectiveHtml())); } catch { /* ignore */ }
  if (newHash === curHash) return { status: 'latest' };
  const meta = readMeta();
  if (!manual && meta.declinedHash === newHash) return { status: 'declined' }; // don't nag for the same build
  if (!mainWindow) return { status: 'error', detail: 'no window' };
  let response = 0;
  if (process.env.LAZY_UPDATE_AUTO !== '1') ({ response } = await dialog.showMessageBox(mainWindow, {
    type: 'question', title: 'Lazy Billing update',
    message: 'A newer version of Lazy Billing is available.',
    detail: 'Update now? Your bills and data stay on this computer and are not affected. You can roll back any time from Help > Restore bundled version.',
    buttons: ['Update now', 'Later'], defaultId: 0, cancelId: 1,
  }));
  if (response !== 0) { writeMeta({ ...meta, declinedHash: newHash }); return { status: 'declined' }; }
  try {
    fs.mkdirSync(otaDir(), { recursive: true });
    if (fs.existsSync(otaHtml())) fs.copyFileSync(otaHtml(), path.join(otaDir(), 'index.backup.html'));
    const tmp = otaHtml() + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, otaHtml());
    writeMeta({ hash: newHash, appliedAt: new Date().toISOString(), declinedHash: null });
    otaDisabledThisRun = false;
    mainWindow.loadURL(APP_URL);
    return { status: 'applied' };
  } catch (e) {
    dialog.showMessageBox(mainWindow, { type: 'error', title: 'Lazy Billing', message: 'Update failed; current version kept.', detail: String(e && e.message || e) });
    return { status: 'error', detail: String(e && e.message || e) };
  }
}

/* One Check-for-Update for everything: desktop shell first (signed OTA,
 * restart to finish), then the app HTML. No ZIP download for either. */
async function checkForUpdates(manual) {
  let shell = { status: 'error', detail: 'not checked' };
  try {
    shell = await checkShellUpdate({
      manual, dialog, mainWindow, userData: userData(),
      currentVersion: SHELL_VERSION, app,
    });
  } catch (e) { shell = { status: 'error', detail: String(e && e.message || e) }; }
  const html = await checkHtmlUpdate(manual);
  if (manual && mainWindow) {
    if (shell.status === 'latest' && html.status === 'latest') {
      dialog.showMessageBox(mainWindow, { type: 'info', title: 'Lazy Billing', message: 'You are on the latest version.' });
    } else if (shell.status === 'error' || shell.status === 'invalid'
        || html.status === 'error' || html.status === 'invalid') {
      const detail = [shell, html]
        .filter((r) => r.status === 'error' || r.status === 'invalid')
        .map((r) => r.detail).join('\n');
      dialog.showMessageBox(mainWindow, {
        type: 'warning', title: 'Lazy Billing',
        message: 'Could not check for updates fully. Nothing was changed.',
        detail,
      });
    }
  }
  return { shell, html };
}

function restoreBundled() {
  try {
    if (fs.existsSync(otaHtml())) {
      fs.mkdirSync(otaDir(), { recursive: true });
      fs.renameSync(otaHtml(), path.join(otaDir(), 'index.rolled-back.html'));
    }
    writeMeta({ ...readMeta(), hash: null, declinedHash: null });
  } catch { /* ignore */ }
  otaDisabledThisRun = false;
  if (mainWindow) mainWindow.loadURL(APP_URL);
}

/* ---------- menu ---------- */
function buildMenu() {
  const wc = () => mainWindow && mainWindow.webContents;
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: () => wc() && wc().executeJavaScript('window.print()').catch(() => {}) },
        {
          label: 'Export page as PDF…', accelerator: 'CmdOrCtrl+Shift+P',
          click: async () => {
            if (!mainWindow) return;
            const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
              title: 'Export PDF', defaultPath: path.join(app.getPath('documents'), 'lazy-billing.pdf'),
              filters: [{ name: 'PDF', extensions: ['pdf'] }],
            });
            if (canceled || !filePath) return;
            try { fs.writeFileSync(filePath, await wc().printToPDF({ printBackground: true })); }
            catch (e) { dialog.showErrorBox('Lazy Billing', 'PDF export failed: ' + (e && e.message || e)); }
          },
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Back', accelerator: 'Alt+Left', click: () => { const w = wc(); if (w && w.navigationHistory && w.navigationHistory.canGoBack()) w.navigationHistory.goBack(); else if (w) w.loadURL(APP_URL); } },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => wc() && wc().reload() },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => wc() && wc().reloadIgnoringCache() },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => { const w = wc(); if (w) { w.setZoomLevel(Math.min(3, w.getZoomLevel() + 0.5)); zoomLock = w.getZoomLevel(); } } },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => { const w = wc(); if (w) { w.setZoomLevel(Math.max(-3, w.getZoomLevel() - 0.5)); zoomLock = w.getZoomLevel(); } } },
        { label: 'Reset Zoom', accelerator: 'CmdOrCtrl+0', click: () => { const w = wc(); if (w) { w.setZoomLevel(0); zoomLock = 0; } } },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(DEV ? [{ type: 'separator' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom', label: 'Maximize / Restore' }, { role: 'close' }],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'WhatsApp Auto Sender…', click: () => openWaWindow() },
        { label: 'Check for Updates…', click: () => checkForUpdates(true) },
        { label: 'Restore Bundled Version (undo update)', click: restoreBundled },
        {
          label: 'Restore Bundled Desktop (undo shell update)',
          click: async () => {
            if (!mainWindow) return;
            const { response } = await dialog.showMessageBox(mainWindow, {
              type: 'question', title: 'Lazy Billing',
              message: 'Go back to the bundled desktop version?',
              detail: 'The downloaded desktop shell will be removed and the app will restart. Your bills and data are not affected.',
              buttons: ['Restore and restart', 'Cancel'], defaultId: 1, cancelId: 1,
            });
            if (response === 0 && rollbackToBundled(userData())) { app.relaunch(); app.exit(0); }
          },
        },
        { type: 'separator' },
        { label: 'Open Data Folder', click: () => shell.openPath(userData()) },
        { label: 'Lazy Billing Website', click: () => shell.openExternal('https://app.lazybilling.in/') },
        { type: 'separator' },
        {
          label: 'About Lazy Billing',
          click: () => mainWindow && dialog.showMessageBox(mainWindow, {
            type: 'info', title: 'About Lazy Billing',
            message: 'Lazy Billing desktop v' + SHELL_VERSION + ' (' + SHELL_SOURCE + ')',
            detail: 'Bill banao, relax karo.\nData is stored on this computer in:\n' + userData() +
              '\n\nRunning: ' + (fs.existsSync(otaHtml()) && !otaDisabledThisRun ? 'downloaded update' : 'bundled version'),
          }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- window ---------- */
function createWindow() {
  const s = loadState();
  mainWindow = new BrowserWindow({
    x: Number.isFinite(s.x) ? s.x : undefined,
    y: Number.isFinite(s.y) ? s.y : undefined,
    width: Number.isFinite(s.width) ? Math.max(900, s.width) : 1280,
    height: Number.isFinite(s.height) ? Math.max(600, s.height) : 820,
    minWidth: 900, minHeight: 600,
    show: false,
    title: 'Lazy Billing',
    icon: path.join(RESOURCE_ROOT, 'build', 'icon.png'),
    backgroundColor: '#0b1f3a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (s.maximized) mainWindow.maximize();
  guardNavigation(mainWindow.webContents, false);

  // v77 zoom lock: pinch / Ctrl+scroll visual zoom band, aur zoom level
  // apne aap badle toh saved level par wapas — poori screen ka
  // zoom/shrink pulse nahi hoga. View menu Zoom In/Out phir bhi chalega
  // (wo setZoomLevel hai, visual pinch nahi) aur saveState use yaad rakhega.
  try { mainWindow.webContents.setVisualZoomLevelLimits(1, 1); } catch { /* ignore */ }
  zoomLock = Number.isFinite(s.zoom) ? Math.max(-3, Math.min(3, s.zoom)) : 0;
  mainWindow.webContents.on('zoom-changed', () => {
    try {
      const z = mainWindow.webContents.getZoomLevel();
      if (Math.abs(z - zoomLock) > 0.01) mainWindow.webContents.setZoomLevel(zoomLock);
    } catch { /* ignore */ }
  });
  mainWindow.once('ready-to-show', () => {
    try { mainWindow.webContents.setZoomLevel(zoomLock); } catch { /* ignore */ }
    if (!SMOKE) mainWindow.show();
  });
  ['resize', 'move', 'maximize', 'unmaximize'].forEach((ev) => mainWindow.on(ev, saveState));
  mainWindow.on('close', saveState);
  mainWindow.on('closed', () => { mainWindow = null; });

  // If an OTA build fails to load, fall back to the bundled HTML.
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    if (!otaDisabledThisRun && fs.existsSync(otaHtml()) && String(url).startsWith(APP_ORIGIN)) {
      otaDisabledThisRun = true;
      mainWindow.loadURL(APP_URL);
      dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Lazy Billing', message: 'The downloaded update could not load, so the bundled version was restored.' });
    }
  });

  // Boot watchdog: if an OTA build renders raw JS / never boots / hangs on
  // the splash, roll back to the backup (or bundled) automatically.
  // IMPORTANT: executeJavaScript on a hung renderer never resolves, so the
  // check itself is raced against a timeout (2026-12-19 splash-stuck bug:
  // without the race the watchdog waited forever and never rolled back).
  let bootWatchdogTimer = null;
  let rendererReloads = 0;
  // Renderer crash (GPU/emulation) -> reload once; second crash -> bundled.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (details && details.reason === 'clean-exit') return;
    rendererReloads += 1;
    if (rendererReloads === 1) { mainWindow.loadURL(APP_URL); return; }
    otaDisabledThisRun = true;
    mainWindow.loadURL(APP_URL);
  });
  const armBootWatchdog = (delayMs) => {
    if (otaDisabledThisRun || !fs.existsSync(otaHtml())) return;
    if (bootWatchdogTimer) clearTimeout(bootWatchdogTimer);
    bootWatchdogTimer = setTimeout(async () => {
      if (!mainWindow || otaDisabledThisRun) return;
      // Slow devices (Snapdragon emulation) get two spaced checks before
      // any rollback — a slow-but-good boot must never be rolled back.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const ok = await Promise.race([
            mainWindow.webContents.executeJavaScript(
              "typeof vSettings==='function' && typeof render==='function' && !document.getElementById('sbSplash') && ((document.getElementById('v')||{}).textContent||'').trim().length>20 && !/function saleStatus/.test(document.body.innerText||'')"),
            new Promise((res) => setTimeout(() => res(false), 8000)),
          ]);
          if (ok) return;
        } catch { /* retry once, then rollback */ }
        if (attempt === 0) await new Promise((r) => setTimeout(r, 10000));
      }
      try {
        const backup = path.join(otaDir(), 'index.backup.html');
        if (fs.existsSync(backup) && !validateHtml(fs.readFileSync(backup))) {
          fs.renameSync(otaHtml(), path.join(otaDir(), 'index.rolled-back.html'));
          fs.renameSync(backup, otaHtml());
        } else {
          otaDisabledThisRun = true;
          try { fs.renameSync(otaHtml(), path.join(otaDir(), 'index.rolled-back.html')); } catch {}
        }
      } catch { otaDisabledThisRun = true; }
      if (mainWindow) {
        mainWindow.loadURL(APP_URL);
        dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Lazy Billing', message: 'The downloaded update was faulty, so the previous version was restored automatically.' });
      }
    }, delayMs);
  };
  mainWindow.webContents.on('did-finish-load', () => armBootWatchdog(25000));
  // Also arm from load start: a build that hangs before did-finish-load
  // (splash stuck) must still be rolled back. Generous delays so a slow PC
  // (Snapdragon x64 emulation can take a minute) booting a good build is
  // never rolled back by mistake.
  armBootWatchdog(60000);

  mainWindow.loadURL(APP_URL);

  if (SMOKE) runSmoke();
}

async function runSmoke() {
  const out = { ok: false };
  try {
    await new Promise((res) => mainWindow.webContents.once('did-finish-load', res));
    await new Promise((r) => setTimeout(r, 3500));
    out.result = await mainWindow.webContents.executeJavaScript(`(async () => {
      const prev = localStorage.getItem('__lazy_smoke');
      localStorage.setItem('__lazy_smoke', 'persisted-' + Date.now());
      let idb = 'n/a';
      try {
        idb = await new Promise((resolve) => {
          const req = indexedDB.open('__lazy_smoke_db', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('s');
          req.onsuccess = () => { req.result.close(); resolve('ok'); };
          req.onerror = () => resolve('error');
        });
      } catch (e) { idb = 'throw:' + e.message; }
      return {
        title: document.title, origin: location.origin,
        bodyChars: document.body ? document.body.innerText.length : 0,
        prevSmokeValue: prev, indexedDB: idb,
        desktopBridge: !!(window.lazyDesktop && window.lazyDesktop.isDesktop),
        printType: typeof window.print,
      };
    })()`);
    out.userData = userData();
    out.shellVersion = SHELL_VERSION;
    out.shellSource = SHELL_SOURCE;
    out.ok = out.result.title === 'Lazy Billing' && out.result.bodyChars > 50;
  } catch (e) { out.error = String(e && e.stack || e); }
  console.log('LAZY_SMOKE_RESULT ' + JSON.stringify(out));
  app.exit(out.ok ? 0 : 1);
}


/* ---------- WhatsApp desktop sender (opt-in, Pro, non-owner) ---------- */
let waEngine = null, waWindow = null, pollWaPlan = null;
function initWa() {
  const transport = createBaileysTransport(path.join(userData(), 'wa-auth'));
  waEngine = createEngine({
    dir: userData(), transport,
    onChange: (snap) => { if (waWindow && !waWindow.isDestroyed()) waWindow.webContents.send('wa:state-push', snap); },
  });
  if (!transport) waEngine.lastError = 'Baileys engine failed to load in this build.';
  ipcMain.handle('wa:state', () => waEngine.snapshot());
  ipcMain.handle('wa:connect', () => waEngine.connect());
  ipcMain.handle('wa:disconnect', (_e, logout) => waEngine.disconnect(!!logout));
  ipcMain.handle('wa:settings', (_e, patch) => { waEngine.updateSettings(patch || {}); return waEngine.snapshot(); });
  ipcMain.handle('wa:enqueue-test', (_e, phone, message) =>
    waEngine.enqueue({ phone, message, kind: 'msg', client_msg_id: 'test:' + Date.now() }));
  ipcMain.handle('wa:act', (_e, cid, action) => waEngine.act(cid, action));
  // Plan/owner gate: pass the exact signed-in email; wa-sender derives
  // owner by exact match only, so a similar non-owner ID gets the QR.
  pollWaPlan = async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const p = await mainWindow.webContents.executeJavaScript(
        `({email: String((window.__sbSess && window.__sbSess.user && window.__sbSess.user.email) || ''), pro: !!(window.PLAN && PLAN.pro()), signedIn: !!(window.__sbSess && window.__sbSess.user), accessToken: String((window.__sbSess && window.__sbSess.access_token) || ''), userId: String((window.__sbSess && window.__sbSess.user && window.__sbSess.user.id) || '')})`);
      waEngine.setPlan(p);
      // Same-ID cross-device queue: token stays in main-process memory only,
      // refreshed by this poll; never logged or written to disk.
      waEngine.setCloud({ accessToken: p.accessToken, userId: p.userId });
    } catch {
      /* Transient renderer/navigation error: keep last known plan/cloud.
         Real sign-out is seen by a successful poll returning no session;
         clearing here would kill the sender on every page reload. */
    }
  };
  setInterval(pollWaPlan, 3000); setTimeout(pollWaPlan, 1500);
  if (waEngine.maybeAutoStart) waEngine.maybeAutoStart(); // no-op until login restore poll sets the plan
}
function openWaWindow() {
  if (pollWaPlan) pollWaPlan(); // fresh exact-email check before showing QR/owner block
  if (waWindow && !waWindow.isDestroyed()) { waWindow.focus(); return; }
  waWindow = new BrowserWindow({
    width: 720, height: 860, title: 'WhatsApp Sender — Lazy Billing',
    icon: path.join(RESOURCE_ROOT, 'build', 'icon.png'), backgroundColor: '#0b1f3a',
    webPreferences: { preload: path.join(__dirname, 'wa-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  waWindow.setMenuBarVisibility(false);
  waWindow.loadFile(path.join(__dirname, 'wa-ui.html'));
  waWindow.on('closed', () => { waWindow = null; });
}

/* ---------- app lifecycle ---------- */
app.setAsDefaultProtocolClient('lazybilling'); // lazybilling://auth-callback#... (future-proof deep link)

function handleDeepLink(url) {
  const target = tokenReturnTarget(url) || (String(url).startsWith('lazybilling://') ? APP_URL + (new URL(url).hash || '') : null);
  if (target && mainWindow) { mainWindow.loadURL(target); mainWindow.focus(); }
}
app.on('open-url', (e, url) => { e.preventDefault(); handleDeepLink(url); });
app.on('second-instance', (_e, argv) => {
  const link = argv.find((a) => a.startsWith('lazybilling://'));
  if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  if (link) handleDeepLink(link);
});

app.on('web-contents-created', (_e, contents) => guardNavigation(contents, true));
app.whenReady().then(() => {
  // Serve bundled / OTA HTML on the stable app:// origin.
  protocol.handle('app', (request) => {
    const u = new URL(request.url);
    if (u.pathname === '/' || u.pathname === '/index.html') {
      try {
        const patched = patchHtmlForDesktopAuth(fs.readFileSync(effectiveHtml(), 'utf8'));
        authLog('serve-html patched=' + patched.patched);
        return new Response(patched.html, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      } catch { return new Response('Lazy Billing files missing', { status: 500 }); }
    }
    return new Response('Not found', { status: 404 });
  });

  // Present as plain Chrome (strip Electron tokens) so Google sign-in is not
  // rejected as an embedded browser.
  const ua = session.defaultSession.getUserAgent().replace(/\sElectron\/[\d.]+/, '').replace(/\sLazy Billing\/[\d.]+/, '');
  session.defaultSession.setUserAgent(ua);

  // Camera/mic (barcode + voice) and notifications for our origin only.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    let origin = '';
    try { origin = new URL(contents.getURL()).origin; } catch { /* ignore */ }
    callback(origin === APP_ORIGIN && ['media', 'notifications', 'clipboard-sanitized-write'].includes(permission));
  });

  // Downloads (backup JSON, PDFs) -> save dialog, default Downloads folder.
  session.defaultSession.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });

  initWa();
  buildMenu();
  createWindow();
  if (global.__lazyShellBootOk) global.__lazyShellBootOk();
  if (process.env.LAZY_SHELL_CHECK === '1') {
    checkForUpdates(true).then((r) => {
      console.log('LAZY_SHELL_CHECK_RESULT ' + JSON.stringify(r));
      app.exit(0);
    }).catch((e) => {
      console.log('LAZY_SHELL_CHECK_RESULT ' + JSON.stringify({ error: String(e && e.message || e) }));
      app.exit(1);
    });
  }

  if (!SMOKE) setTimeout(() => checkForUpdates(false), 6000); // non-blocking OTA check

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
ipcMain.handle('lazy:version', () => SHELL_VERSION);
ipcMain.handle('lazy:check-update', async () => { await checkForUpdates(true); return true; });
ipcMain.handle('lazy:open-wa', async () => { openWaWindow(); try { if (waEngine) await waEngine.connect(); } catch {} return true; });
ipcMain.handle('lazy:clear-auth-cookies', async () => {
  // Only auth-provider cookies; app localStorage (shop data) is untouched.
  const origins = ['https://accounts.google.com', 'https://www.google.com'];
  for (const origin of origins) {
    try { await session.defaultSession.clearStorageData({ origin, storages: ['cookies'] }); } catch { /* ignore */ }
  }
  try {
    const cookies = await session.defaultSession.cookies.get({});
    for (const c of cookies) {
      if (/supabase\.co$/.test(c.domain.replace(/^\./, ''))) {
        const url = 'https://' + c.domain.replace(/^\./, '') + (c.path || '/');
        try { await session.defaultSession.cookies.remove(url, c.name); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return true;
});
