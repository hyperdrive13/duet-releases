'use strict';
// One way to turn a tool's path argument into a real path, shared by the tools that act on it (local.js) and the
// checks that guard it (governance.js protected/secret paths, modes.js "outside the project"). If the two resolved
// paths differently, a spelling the check didn't understand would slip past it ("~/…", "\\?\C:\…", "\\localhost\C$\…",
// an 8.3 short name, a junction, "file.json." or "file.json::$DATA").
const fs = require('fs');
const os = require('os');
const path = require('path');

const WIN = process.platform === 'win32';

/** What a tool acts on: "~" is the home folder; relative paths are inside the workspace. */
function resolveToolPath(workspace, p) {
  if (p == null || p === '') return path.resolve(workspace || '.');
  return path.resolve(workspace || '.', String(p).replace(/^~(?=$|[\\/])/, os.homedir()));
}

/**
 * The canonical form used for comparisons: absolute, Windows device and admin-share prefixes removed, alternate data
 * streams and trailing dots/spaces dropped (Windows ignores them), the deepest existing part resolved through
 * junctions/symlinks/short names, lowercased on Windows.
 */
function canonical(p, workspace) {
  let r = resolveToolPath(workspace, p);
  if (WIN) {
    r = r.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, '');
    // \\localhost\C$\x, \\127.0.0.1\C$\x and \\<this PC>\C$\x are C:\x
    const host = os.hostname().toLowerCase();
    r = r.replace(/^\\\\([^\\]+)\\([a-z])\$(?=\\|$)/i, (m, h, d) => (['localhost', '127.0.0.1', '::1', host].includes(h.toLowerCase()) ? `${d}:` : m));
    // drop alternate data streams (a ':' after the drive letter) and trailing dots/spaces of each part
    const drive = /^[a-z]:/i.test(r) ? r.slice(0, 2) : '';
    let rest = r.slice(drive.length).replace(/:[^\\]*$/, '');
    rest = rest.split('\\').map((seg) => (seg === '.' || seg === '..' ? seg : seg.replace(/[. ]+$/, ''))).join('\\');
    r = path.resolve(drive + rest);
  }
  // Resolve the deepest part that exists (a file being created doesn't exist yet), then add the rest back.
  let head = r, tail = '';
  for (let i = 0; i < 64; i++) {
    try { head = fs.realpathSync.native(head); break; } catch {
      const parent = path.dirname(head);
      if (parent === head) break;
      tail = path.join(path.basename(head), tail);
      head = parent;
    }
  }
  r = tail ? path.join(head, tail) : head;
  return WIN ? r.toLowerCase() : r;
}

/** Whether p is root or inside it (both canonical). */
const within = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

module.exports = { resolveToolPath, canonical, within };
