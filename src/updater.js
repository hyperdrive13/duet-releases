// Automatic updates for the installed (Setup.exe) build. Checks GitHub Releases at start-up and every few hours,
// downloads a new version in the background, and installs it when Duet closes (or now, if you click Restart).
// Copies run from source (npm start / install.ps1) don't update themselves; they report "not available".
const { app } = require('electron');

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

function createUpdater({ emit, getSettings }) {
  const state = { status: 'idle', version: require('../package.json').version, available: null, percent: 0, error: null, checkedAt: null, supported: app.isPackaged };
  const push = () => emit({ type: 'update-status', update: { ...state } });
  if (!app.isPackaged) {
    state.status = 'unsupported';
    return { status: () => ({ ...state }), check: async () => ({ ...state }), install: () => false, start() {} };
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = null;

  autoUpdater.on('checking-for-update', () => { state.status = 'checking'; state.error = null; push(); });
  autoUpdater.on('update-not-available', () => { state.status = 'current'; state.checkedAt = Date.now(); push(); });
  autoUpdater.on('update-available', (info) => { state.status = 'downloading'; state.available = info.version; state.percent = 0; state.checkedAt = Date.now(); push(); });
  autoUpdater.on('download-progress', (p) => { state.percent = Math.round(p.percent || 0); push(); });
  autoUpdater.on('update-downloaded', (info) => { state.status = 'ready'; state.available = info.version; state.percent = 100; push(); });
  autoUpdater.on('error', (err) => {
    state.status = 'error';
    // No internet or GitHub unreachable is common and harmless: it tries again later.
    state.error = /ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|net::/i.test(String(err?.message)) ? 'Could not reach the update server. Trying again later.' : String(err?.message || err).split('\n')[0].slice(0, 200);
    state.checkedAt = Date.now();
    push();
  });

  const check = async () => {
    if (['checking', 'downloading', 'ready'].includes(state.status)) return { ...state };
    try { await autoUpdater.checkForUpdates(); } catch { /* reported by the error event */ }
    return { ...state };
  };

  return {
    status: () => ({ ...state }),
    check,
    /** Restarts into the downloaded version. */
    install() {
      if (state.status !== 'ready') return false;
      setImmediate(() => autoUpdater.quitAndInstall(true, true)); // silent install, then reopen Duet
      return true;
    },
    start() {
      const auto = () => getSettings().autoUpdate !== false && check();
      setTimeout(auto, 8000); // after start-up settles
      setInterval(auto, CHECK_EVERY_MS).unref?.();
    },
  };
}

module.exports = { createUpdater };
