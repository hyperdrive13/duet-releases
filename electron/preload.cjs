/* Window controls for the frameless desktop window (the ✕ ▢ — buttons in
   the top bar). Exposes only these three actions to the page. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('duetWindow', {
  minimize: () => ipcRenderer.send('duet-window', 'minimize'),
  toggleMaximize: () => ipcRenderer.send('duet-window', 'maximize'),
  close: () => ipcRenderer.send('duet-window', 'close')
});
