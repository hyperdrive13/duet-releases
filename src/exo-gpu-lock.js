'use strict';
/**
 * Respect EXO/SERAVEX's GPU lock (D:\Exo\data\locks\gpu.lock holds the pid of the EXO process using the GPU).
 * Duet's local engines check it before loading a model so the two apps never load big models onto the 3090 at once.
 * Setting exoGpuLock: a path, '' for the default, or 'off'. EXO_GPU_LOCK overrides the default path.
 */
const fs = require('fs');

const DEFAULT_LOCK = 'D:\\Exo\\data\\locks\\gpu.lock';
const lockPath = (setting) => (setting === 'off' ? null : String(setting || process.env.EXO_GPU_LOCK || DEFAULT_LOCK));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
/** pid of the live EXO process holding the lock, or null (no lock, stale lock, or checking is off). */
function exoGpuHolder(setting) {
  const f = lockPath(setting);
  if (!f) return null;
  let pid;
  try { pid = Number(fs.readFileSync(f, 'utf8').trim()); } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  return alive(pid) ? pid : null;
}
/** Throws (with .hint) when EXO holds the GPU. */
function assertGpuFree(setting) {
  const pid = exoGpuHolder(setting);
  if (pid == null) return;
  const e = new Error('EXO (SERAVEX) is using the graphics card right now (process ' + pid + ').');
  e.hint = 'Wait for it to finish or stop it (in D:\\Exo run: node src/cli.ts stop), then try again. Lock file: ' + lockPath(setting) + '. To ignore it, set exoGpuLock to "off".';
  e.code = 'EXO_GPU_BUSY';
  throw e;
}

module.exports = { exoGpuHolder, assertGpuFree, DEFAULT_LOCK };
