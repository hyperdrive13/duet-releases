/* Duet Matrix desktop shell.
   Starts the local server on a free loopback port and shows the UI in a
   native window. Data lives in the OS app-data folder, never in Program Files. */
const { app, BrowserWindow, Menu, shell, nativeImage, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const isWin = process.platform === 'win32';

/* Duet Matrix Grid keeps its own identity and data folder, so it never
   touches the separately installed Duet Matrix (%APPDATA%\Duet Matrix).
   Data lives on the same drive as the app, in "<drive>:\Duet Matrix Grid Data",
   outside the install folder so an uninstall or update can never remove it. */
app.setName('Duet Matrix Grid');
if (isWin) app.setAppUserModelId('com.duet.matrix.grid');

function dataRoot() {
  if (process.env.DUET_GRID_DATA) return process.env.DUET_GRID_DATA;
  if (isWin && app.isPackaged) {
    const drive = path.parse(process.execPath).root; // e.g. D:\
    return path.join(drive, 'Duet Matrix Grid Data');
  }
  return path.join(app.getPath('appData'), 'Duet Matrix Grid');
}
try {
  const root = dataRoot();
  fs.mkdirSync(root, { recursive: true });
  app.setPath('userData', root);
} catch (err) { console.error('data folder:', err.message); }

/* First launch: copy (never move) what this build stored before under
   %APPDATA%\Duet Matrix\data, so earlier memory and settings come along. */
function importEarlierData(dataDir) {
  try {
    if (fs.readdirSync(dataDir).length) return;
    const old = path.join(app.getPath('appData'), 'Duet Matrix', 'data');
    if (fs.existsSync(path.join(old, 'state.json')) || fs.existsSync(path.join(old, 'memory.json'))) {
      fs.cpSync(old, dataDir, { recursive: true, errorOnExist: false, force: false });
      fs.writeFileSync(path.join(dataDir, 'imported-from.txt'), `Copied from ${old} on ${new Date().toISOString()}. The original was left in place.\n`);
    }
  } catch (err) { console.error('import:', err.message); }
}

let serverProc = null;
let win = null;
let shutting = false;

/* Asks the server to stop its Python children, then makes sure it is gone.
   Before, the app quit straight after sending the request, so the 900 ms kill
   timer never ran and the server could be left running in the background,
   holding port 4173 and any SERAVEX / Forge process. */
function stopServer() {
  if (shutting || !serverProc) return Promise.resolve();
  shutting = true;
  const proc = serverProc;
  return new Promise((resolve) => {
    const done = () => {
      try { if (proc.exitCode === null) proc.kill(); } catch {}
      serverProc = null;
      resolve();
    };
    const timer = setTimeout(done, 1500);
    proc.once('exit', () => { clearTimeout(timer); serverProc = null; resolve(); });
    try {
      const req = http.request({ host: '127.0.0.1', port: global.__duetPort, path: '/api/shutdown', method: 'POST', timeout: 900 }, (res) => res.resume());
      req.on('error', () => { clearTimeout(timer); done(); });
      req.end();
    } catch { clearTimeout(timer); done(); }
  });
}

const sameApp = (url) => {
  try { const u = new URL(url); return u.origin === `http://127.0.0.1:${global.__duetPort}`; } catch { return false; }
};
const openOutside = (url) => { if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url).catch(() => {}); };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function waitFor(url, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve();
        else retry();
      });
      req.on('error', retry);
      req.setTimeout(1200, () => req.destroy());
    };
    const retry = () => {
      if (Date.now() - started > timeout) return reject(new Error('local server did not start'));
      setTimeout(attempt, 180);
    };
    attempt();
  });
}

function startServer() {
  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  importEarlierData(dataDir);
  const env = { ...process.env, PORT: String(global.__duetPort), DUET_DATA: dataDir };
  if (isWin) delete env.ELECTRON_RUN_AS_NODE; // set for the child below only
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  serverProc.stdout.on('data', (d) => process.stdout.write(`[grid] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[grid] ${d}`));
  serverProc.on('exit', (code) => {
    // 75 = the server asked to be restarted (self-evolution applied a change to its own code)
    if (code === 75) { serverProc = null; setTimeout(() => { startServer(); setTimeout(() => { if (win && !win.isDestroyed()) win.reload(); }, 2500); }, 400); return; }
    if (win && !win.isDestroyed() && code && code !== 0) {
      win.webContents.executeJavaScript(`document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:auto 20px 20px 20px;padding:14px;background:#2a1620;border:1px solid #ff4d5e;border-radius:10px;font:12px monospace;color:#ffd7dc;z-index:99">local server stopped (${code}). Restart Duet Matrix.</div>')`).catch(() => {});
    }
  });
}

function createWindow() {
  const iconPath = path.join(ROOT, 'build', 'icon.png');
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1020,
    minHeight: 700,
    backgroundColor: '#131219',
    title: 'Duet Matrix Grid',
    icon,
    show: false,
    frame: false, // the app draws its own title bar (top bar + ✕ ▢ — buttons)
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, preload: path.join(__dirname, 'preload.cjs') }
  });
  win.loadURL(`http://127.0.0.1:${global.__duetPort}/`);
  win.once('ready-to-show', () => win.show());
  // DUET_SHOT=<folder>: dev aid, screenshots every view then quits
  if (process.env.DUET_SHOT) win.webContents.once('did-finish-load', async () => {
    const out = process.env.DUET_SHOT, views = (process.env.DUET_SHOT_VIEWS || 'chat,station,models,forge,skills,memory,galaxy,evolution,security,usage,matrix,artifacts,workbench,settings').split(',');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    win.webContents.on('console-message', (e, lvl, msg, line, src) => fs.appendFileSync(path.join(out, 'console.txt'), `${lvl} ${msg} ${src}:${line}\n`));
    await wait(2500);
    for (const v of views) {
      const js = v === 'quickload' ? 'window.__duetCtx.quickLoad()' : v === 'palette' ? "document.querySelector('#cmdBtn').click()" : `document.querySelector('#firstrun')?.remove(); document.querySelector('#modal').hidden = true; location.hash='${v}'`;
      await win.webContents.executeJavaScript(js).catch(() => {});
      await wait(1800);
      const dump = await win.webContents.executeJavaScript(`(()=>{const v=document.querySelector('#view');const s=v.firstElementChild;const r=s&&s.getBoundingClientRect();return v.innerHTML.length+' '+(r&&[r.x,r.y,r.width,r.height].join(','))+' '+(s&&getComputedStyle(s).opacity)+' '+(s&&getComputedStyle(s).visibility)+'\\n'+v.innerHTML.slice(0,1500)})()`).catch((e) => String(e));
      fs.writeFileSync(path.join(out, `${v}.txt`), dump);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(out, `${v}.png`), img.resize({ width: 1200 }).toPNG());
    }
    app.quit();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  // startsWith matched other ports too (4173 vs 41730), and any scheme
  // (file:, ms-settings:, ...) was handed to the OS; only web links leave now
  win.webContents.on('will-navigate', (event, url) => {
    if (!sameApp(url)) { event.preventDefault(); openOutside(url); }
  });
  win.on('closed', () => { win = null; });
}

ipcMain.on('duet-window', (event, action) => {
  const w = BrowserWindow.fromWebContents(event.sender);
  if (!w) return;
  if (action === 'minimize') w.minimize();
  else if (action === 'maximize') (w.isMaximized() ? w.unmaximize() : w.maximize());
  else if (action === 'close') w.close();
});

function menu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [{ label: 'New chat', accelerator: 'CmdOrCtrl+N', click: () => win?.webContents.executeJavaScript("window.__duetNewChat ? window.__duetNewChat() : (location.hash = 'chat')").catch(() => {}) }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'editMenu' },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    try {
      global.__duetPort = (await isFree(4173)) ? 4173 : await freePort();
      startServer();
      await waitFor(`http://127.0.0.1:${global.__duetPort}/api/state`);
      menu();
      createWindow();
      app.on('activate', () => { if (!win) createWindow(); });
    } catch (err) {
      console.error(err);
      const { dialog } = require('electron');
      dialog.showErrorBox('Duet Matrix', `Could not start the local grid.\n\n${err.message}`);
      app.quit();
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting || !serverProc) return;
    event.preventDefault(); // wait for the server and its children to stop
    quitting = true;
    stopServer().finally(() => app.quit());
  });
}
