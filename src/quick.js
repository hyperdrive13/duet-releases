// Quick ask and the tray icon.
// - A global shortcut (default Ctrl+Alt+D, changeable in Settings) opens a small "Ask Duet" box from anywhere.
//   Enter asks and opens Duet at the new chat; Ctrl+Enter asks in the background (you get a notification when it's done).
// - The tray icon opens Duet or the quick box, releases the local model, or quits. With "keep running in the tray" on,
//   closing the window hides Duet instead of quitting, so the shortcut keeps working.
const { app, BrowserWindow, Tray, Menu, globalShortcut, screen, ipcMain, nativeImage, Notification } = require('electron');
const path = require('path');

const DEFAULT_KEY = 'Control+Alt+D';
const pretty = (acc) => String(acc || '').replace(/Control/g, 'Ctrl').replace(/\+/g, ' + ');

function setupQuick({ getWin, showMain, store, createChat, startTurn, emit, releaseModel, localConfigured, preload, icon, rendererDir }) {
  let tray = null, quickWin = null, registered = null, trayHintShown = false;

  // ---------- quick-ask window ----------
  function ensureQuick() {
    if (quickWin && !quickWin.isDestroyed()) return quickWin;
    quickWin = new BrowserWindow({
      width: 760, height: 196, show: false, frame: false, resizable: false, movable: true, alwaysOnTop: true,
      skipTaskbar: true, fullscreenable: false, minimizable: false, maximizable: false, backgroundColor: '#1a1d21', title: 'Ask Duet',
      icon, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
    });
    quickWin.removeMenu();
    quickWin.loadFile(path.join(rendererDir ? rendererDir() : path.join(__dirname, 'renderer'), 'quick.html'));
    quickWin.on('blur', () => { if (!quickWin.webContents.isDevToolsOpened()) quickWin.hide(); });
    return quickWin;
  }
  function openQuick() {
    const w = ensureQuick();
    const pt = screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(pt).workArea;
    const [qw, qh] = w.getSize();
    w.setPosition(Math.round(area.x + (area.width - qw) / 2), Math.round(area.y + area.height * 0.22));
    const send = () => w.webContents.send('quick:open', { mode: store.settings.quickMode || 'claude', localReady: localConfigured(), enabled: require('./providers').enabledModels(store.settings) });
    if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send); else send();
    w.show();
    w.focus();
  }
  ipcMain.handle('quick:ask', (_e, { prompt, mode, background }) => {
    const text = String(prompt || '').trim();
    if (!text) return { ok: false };
    store.saveSettings({ quickMode: mode });
    const on = require('./providers').enabledModels(store.settings).filter((m) => m !== 'local' || localConfigured());
    const all = on.length >= 2 ? on : ['claude', 'gemini'];
    const chat = createChat();
    chat.title = text.replace(/\s+/g, ' ').slice(0, 60); // named before the main window hears about it
    emit({ type: 'chat-added', chat });
    const res = startTurn({
      chatId: chat.id, prompt: text,
      mode: mode === 'all' ? 'collaborate' : mode,
      participants: mode === 'all' ? all : [mode],
      rounds: Number(store.settings.defaultRounds) || 2,
    });
    quickWin?.hide();
    if (!background) { showMain(); emit({ type: 'open-chat', chatId: chat.id, turnId: res.turnId }); }
    return { ok: true, chatId: chat.id };
  });
  ipcMain.handle('quick:close', () => { quickWin?.hide(); return true; });
  ipcMain.handle('quick:openMain', () => { quickWin?.hide(); showMain(); return true; });

  // ---------- global shortcut ----------
  function register(acc) {
    if (registered) { try { globalShortcut.unregister(registered); } catch { /* gone */ } registered = null; }
    if (store.settings.quickAsk === false || !acc) return { ok: true, key: acc, off: true };
    let ok = false;
    try { ok = globalShortcut.register(acc, openQuick); } catch { ok = false; }
    if (ok) registered = acc;
    return { ok, key: acc };
  }
  ipcMain.handle('quick:status', () => ({ key: store.settings.quickKey || DEFAULT_KEY, on: store.settings.quickAsk !== false, registered: !!registered, keepInTray: store.settings.keepInTray !== false }));
  ipcMain.handle('quick:setKey', (_e, { key, on }) => {
    const next = { quickKey: key || store.settings.quickKey || DEFAULT_KEY, quickAsk: on !== false };
    const before = store.settings.quickKey || DEFAULT_KEY;
    store.saveSettings(next);
    const r = register(next.quickKey);
    if (!r.ok && !r.off) { store.saveSettings({ quickKey: before }); register(before); return { ok: false, key: next.quickKey, reason: 'taken' }; }
    rebuildTray();
    return { ok: true, key: next.quickKey, on: next.quickAsk };
  });
  ipcMain.handle('quick:setTray', (_e, on) => { store.saveSettings({ keepInTray: !!on }); return !!on; });

  // ---------- tray ----------
  function rebuildTray() {
    if (!tray) return;
    const key = store.settings.quickAsk !== false ? (store.settings.quickKey || DEFAULT_KEY) : null;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Duet', click: showMain },
      { label: key ? `Quick ask (${pretty(key)})` : 'Quick ask', click: openQuick },
      { type: 'separator' },
      { label: 'Release the local model', click: () => releaseModel().catch(() => {}) },
      { type: 'separator' },
      { label: 'Quit Duet', click: () => app.quit() },
    ]));
  }
  function createTray() {
    tray = new Tray(nativeImage.createFromPath(icon));
    tray.setToolTip(require('./local').isElevated() ? require('./appid').NAME + ' (Administrator)' : require('./appid').NAME);
    tray.on('click', () => { const w = getWin(); if (w?.isVisible() && w.isFocused()) w.hide(); else showMain(); });
    rebuildTray();
  }

  /** Close button: hide to the tray (when that's on) instead of quitting. */
  function onWindowClose(e, quitting) {
    if (quitting || store.settings.keepInTray === false) return;
    e.preventDefault();
    getWin()?.hide();
    if (!trayHintShown && !store.settings.trayHintShown) {
      trayHintShown = true;
      store.saveSettings({ trayHintShown: true });
      try {
        const key = store.settings.quickAsk !== false ? ` Press ${pretty(store.settings.quickKey || DEFAULT_KEY)} to ask from anywhere.` : '';
        new Notification({ title: 'Duet is still running', body: `It's in the tray by the clock.${key} Right-click the tray icon to quit.`, icon }).show();
      } catch { /* notifications off */ }
    }
  }

  function start() {
    createTray();
    register(store.settings.quickKey || DEFAULT_KEY);
  }
  app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* fine */ } });
  // After a live window update the quick box is made again from the new files the next time it opens.
  function reset() { if (quickWin && !quickWin.isDestroyed()) quickWin.destroy(); quickWin = null; }
  return { start, openQuick, onWindowClose, reset };
}

module.exports = { setupQuick, DEFAULT_KEY };
