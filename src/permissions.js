/* Electron hardening for permissions and for opening files (security review, Dec 2026).
 * - Web permissions: Electron grants every permission request by default, including camera, microphone and
 *   geolocation. That covers model-made artifact pages running in the sandboxed iframe. Duet's renderer only needs
 *   clipboard writes and fullscreen, and only for its own top-level file:// page.
 * - shell.openPath launches programs and scripts as well as opening documents. A path that comes from the renderer
 *   must never start an executable. */
const path = require('path');

const ALLOWED = new Set(['clipboard-sanitized-write', 'fullscreen']);
function allowPermission(permission, details = {}) {
  if (!ALLOWED.has(permission)) return false;
  const url = String(details.requestingUrl || details.embeddingOrigin || '');
  return url.startsWith('file:') && details.isMainFrame !== false;
}

const RUNNABLE = /\.(exe|com|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|msi|msp|mst|scr|hta|cpl|lnk|url|reg|jar|appref-ms|application|appx|appxbundle|msix|pif|scf|inf|chm|msc|sys|dll|ocx|settingcontent-ms|library-ms|search-ms|diagcab|xll|website)$/i;
function safeToOpen(file) {
  if (typeof file !== 'string' || !file.trim()) return { ok: false, reason: 'No file given.' };
  if (/[\0\r\n]/.test(file)) return { ok: false, reason: 'Invalid file path.' };
  if (!path.win32.isAbsolute(file) && !path.posix.isAbsolute(file)) return { ok: false, reason: 'The path must be absolute.' };
  if (/^(\\\\|\/\/)/.test(file)) return { ok: false, reason: 'Network (UNC) paths are not opened from Duet.' };
  const base = file.split(/[\\/]/).pop().replace(/[. ]+$/, ''); // Windows ignores trailing dots and spaces
  if (RUNNABLE.test(base)) return { ok: false, reason: 'Duet does not launch programs or scripts: ' + base };
  return { ok: true };
}

/* IPC: only Duet's own top-level file:// pages may call the main process. Sandboxed subframes (artifacts) and any
 * page that navigated away are refused, as defense in depth on top of contextIsolation and the preload bridge. */
function trustedSender(e) {
  let f = null;
  try { f = e && e.senderFrame; } catch { return false; }
  if (!f || f.parent) return false;
  return String(f.url || '').startsWith('file:');
}
function guardIpc(ipcMain) {
  if (ipcMain.__duetGuarded) return ipcMain;
  const handle = ipcMain.handle.bind(ipcMain), on = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (channel, fn) => handle(channel, (e, ...args) => { if (!trustedSender(e)) throw new Error('Blocked IPC from an untrusted frame: ' + channel); return fn(e, ...args); });
  ipcMain.on = (channel, fn) => on(channel, (e, ...args) => { if (trustedSender(e)) return fn(e, ...args); });
  ipcMain.__duetGuarded = true;
  return ipcMain;
}

function install(session) {
  session.setPermissionRequestHandler((_wc, permission, callback, details) => callback(allowPermission(permission, details || {})));
  session.setPermissionCheckHandler((_wc, permission, origin, details) =>
    allowPermission(permission, { requestingUrl: (details && details.requestingUrl) || origin, isMainFrame: details ? details.isMainFrame : undefined }));
}

module.exports = { allowPermission, safeToOpen, install, trustedSender, guardIpc };
