'use strict';
// Duet honors EXO's GPU lock: a live EXO pid in the lock file blocks loading a local model; stale/missing locks don't.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { exoGpuHolder, assertGpuFree, DEFAULT_LOCK } = require('../src/exo-gpu-lock');

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log('ok   ' + name); } else { failed++; console.log('FAIL ' + name); } };
const throws = (f) => { try { f(); return null; } catch (e) { return e; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-exolock-'));
  const lock = path.join(dir, 'gpu.lock');
  ok(DEFAULT_LOCK === 'D:\\Exo\\data\\locks\\gpu.lock', 'default path is EXO\'s lock file');
  ok(exoGpuHolder(lock) === null && !throws(() => assertGpuFree(lock)), 'no lock file: free');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(lock, String(child.pid));
  ok(exoGpuHolder(lock) === child.pid, 'live EXO pid detected');
  const e = throws(() => assertGpuFree(lock));
  ok(e && e.code === 'EXO_GPU_BUSY' && /EXO/.test(e.message) && /cli\.ts stop/.test(e.hint), 'loading refused with a hint while EXO holds the GPU');
  ok(!throws(() => assertGpuFree('off')), '"off" disables the check');
  child.kill();
  await new Promise((r) => child.once('exit', r));
  await new Promise((r) => setTimeout(r, 300));
  ok(exoGpuHolder(lock) === null, 'stale lock (dead pid) ignored');
  fs.writeFileSync(lock, 'garbage');
  ok(exoGpuHolder(lock) === null, 'unreadable lock ignored');
  fs.writeFileSync(lock, String(process.pid));
  ok(exoGpuHolder(lock) === null, 'own pid never blocks');
  // both engines call the check before spawning
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
  const lc = src('llamacpp.js'), ps = src('polystrata.js');
  ok(/async start\(model, sig\) \{\s*this\.stopRequested = false;\s*try \{ require\('\.\/exo-gpu-lock'\)\.assertGpuFree/.test(lc), 'llama.cpp start checks the lock before anything else');
  ok(ps.indexOf("assertGpuFree(this.s().exoGpuLock)") > 0 && ps.indexOf("assertGpuFree(this.s().exoGpuLock)") < ps.indexOf('this.proc = spawn('), 'PolyStrata checks the lock before spawning');
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); console.log(passed + ' passed, ' + (failed + 1) + ' failed'); process.exit(1); });
