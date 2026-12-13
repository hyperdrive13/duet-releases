// Hardware detection (main process, Windows first): RAM, CPU threads, GPUs with VRAM, and the PC's tier.
//   detect({ refresh } = {}) → { ramGB, cpuCores, gpus: [{ name, vendor, vramGB, computeCap, source }], bestVramGB,
//                               vramGB, gpuVendor, tier: 'high'|'mid'|'low'|'cpu', detectedAt }      cached; never throws
//   getCached()              → the last result (or the one loaded from the cache file), else null
//   tierOf(ramGB, vramGB)    → the tier for those numbers (src/tiers.js turns a tier into defaults)
// gpus is sorted by VRAM, largest first (gpus[0] is the best GPU); vramGB/gpuVendor repeat bestVramGB/gpus[0].vendor.
// No visible windows: every child process gets windowsHide, no shell, never detached; PowerShell runs hidden,
// without a profile and non-interactive. Every probe has a timeout.
'use strict';
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');

const GB = 2 ** 30;
const round1 = (x) => Math.round(x * 10) / 10;
// Windows reports a little under the installed size (reserved memory): 64 GB shows as ~63.9 GB, a 24 GB card as 24.0.
const TIERS = { highVram: 22, highRam: 60, midVram: 8, lowVram: 4 };
function tierOf(ramGB, vramGB) {
  const v = Number(vramGB) || 0, r = Number(ramGB) || 0;
  if (v >= TIERS.highVram && r >= TIERS.highRam) return 'high';
  if (v >= TIERS.midVram) return 'mid';
  if (v >= TIERS.lowVram) return 'low';
  return 'cpu';
}

function vendorOf(name, company) {
  const s = (String(name || '') + ' ' + String(company || '')).toLowerCase();
  if (/nvidia|geforce|quadro|tesla|rtx|gtx/.test(s)) return 'nvidia';
  if (/\bamd\b|advanced micro devices|radeon|\bati\b/.test(s)) return 'amd';
  if (/intel|\barc\b|iris|uhd graphics/.test(s)) return 'intel';
  return 'other';
}
// Display adapters that are not real GPUs (remote sessions, basic driver, virtual displays).
const VIRTUAL = /basic display|basic render|remote display|virtual|mirror|parsec|spacedesk|citrix|vmware|hyper-v|displaylink|idd/i;

/** Default runner: execFile, hidden, no shell, not detached, with a timeout. Resolves { code, stdout, timedOut, error }. */
function runHidden(cmd, args, opts = {}, exec = execFile) {
  return new Promise((resolve) => {
    try {
      exec(cmd, args, { windowsHide: true, shell: false, timeout: opts.timeout || 5000, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout || '') });
        resolve({ code: typeof err.code === 'number' ? err.code : -1, stdout: String(stdout || ''), timedOut: !!err.killed || err.signal === 'SIGTERM', error: String(err.code || err.message || err) });
      });
    } catch (e) { resolve({ code: -1, stdout: '', error: String(e.message || e) }); }
  });
}

const NVSMI_ARGS = (cap) => ['--query-gpu=name,memory.total' + (cap ? ',compute_cap' : ''), '--format=csv,noheader,nounits'];
function parseNvidiaSmi(text, withCap) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(',').map((x) => x.trim());
    const mib = Number(parts[1]);
    if (!parts[0] || !Number.isFinite(mib)) continue;
    const cap = withCap && /^\d+\.\d+$/.test(parts[2] || '') ? parts[2] : null;
    out.push({ name: parts[0], vendor: 'nvidia', vramGB: round1(mib / 1024), computeCap: cap, source: 'nvidia-smi' });
  }
  return out;
}

// One hidden PowerShell call: the video controllers, plus the driver's 64-bit memory size from the registry
// (Win32_VideoController.AdapterRAM is 32-bit and stops at 4 GB).
const PS_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$v=@(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{ name=$_.Name; company=$_.AdapterCompatibility; ram=[double]$_.AdapterRAM } })",
  "$r=@(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' | Where-Object { $_.DriverDesc } | ForEach-Object { [pscustomobject]@{ name=$_.DriverDesc; mem=[double]($_.'HardwareInformation.qwMemorySize') } })",
  "[pscustomobject]@{ v=$v; r=$r } | ConvertTo-Json -Depth 4 -Compress",
].join('; ');
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PS_SCRIPT];
function parseWmi(text) {
  let j; try { j = JSON.parse(String(text || '').trim()); } catch { return []; }
  const list = [].concat(j?.v || []).filter(Boolean), reg = [].concat(j?.r || []).filter(Boolean);
  const out = [];
  for (const c of list) {
    const name = String(c.name || '').trim();
    if (!name || VIRTUAL.test(name)) continue;
    const big = reg.find((x) => String(x.name || '').trim() === name && Number(x.mem) > 0);
    const bytes = big ? Number(big.mem) : Number(c.ram) || 0;
    out.push({ name, vendor: vendorOf(name, c.company), vramGB: round1(bytes / GB), computeCap: null, source: 'wmi' });
  }
  return out;
}

function createDetector({ execFileImpl = execFile, run = (c, a, o) => runHidden(c, a, o, execFileImpl), totalmem = os.totalmem, cpus = () => os.cpus().length, platform = process.platform, now = () => Date.now(), timeoutMs = 5000 } = {}) {
  let cache = null, inflight = null, cacheFile = null;
  async function probe() {
    let gpus = [];
    // NVIDIA first (exact VRAM); an older driver that doesn't know compute_cap is asked again without it.
    let r = await run('nvidia-smi', NVSMI_ARGS(true), { timeout: timeoutMs });
    let nv = r.code === 0 ? parseNvidiaSmi(r.stdout, true) : [];
    if (r.code !== 0 && !r.timedOut && !/ENOENT/.test(r.error || '')) {
      const r2 = await run('nvidia-smi', NVSMI_ARGS(false), { timeout: timeoutMs });
      if (r2.code === 0) nv = parseNvidiaSmi(r2.stdout, false);
    }
    gpus = gpus.concat(nv);
    if (platform === 'win32') {
      const w = await run('powershell.exe', PS_ARGS, { timeout: timeoutMs * 2 });
      const wm = w.code === 0 ? parseWmi(w.stdout) : [];
      // nvidia-smi is exact for NVIDIA cards; WMI fills in the others (or NVIDIA too when nvidia-smi is missing).
      gpus = gpus.concat(wm.filter((g) => !(nv.length && g.vendor === 'nvidia')));
    }
    gpus.sort((a, b) => b.vramGB - a.vramGB);
    const ramGB = round1(Number(totalmem()) / GB) || 0;
    const best = gpus[0] || null;
    const bestVramGB = best ? best.vramGB : 0;
    return { ramGB, cpuCores: Math.max(1, Number(cpus()) || 1), gpus, bestVramGB, vramGB: bestVramGB, gpuVendor: best ? best.vendor : null, tier: tierOf(ramGB, bestVramGB), detectedAt: new Date(now()).toISOString() };
  }
  function fallback() {
    let ramGB = 0, cores = 1;
    try { ramGB = round1(Number(totalmem()) / GB) || 0; } catch { /* unknown */ }
    try { cores = Math.max(1, Number(cpus()) || 1); } catch { /* unknown */ }
    return { ramGB, cpuCores: cores, gpus: [], bestVramGB: 0, vramGB: 0, gpuVendor: null, tier: 'cpu', detectedAt: new Date(now()).toISOString() };
  }
  async function detect({ refresh = false } = {}) {
    if (cache && !refresh && !cache.fromFile) return clone(cache);
    if (!inflight) {
      inflight = (async () => {
        let res; try { res = await probe(); } catch { res = fallback(); }
        cache = res;
        if (cacheFile) { try { fs.writeFileSync(cacheFile, JSON.stringify(res)); } catch { /* cache only */ } }
        return res;
      })().finally(() => { inflight = null; });
    }
    return clone(await inflight);
  }
  function getCached() { return cache ? clone(cache) : null; }
  /** Optional: keep the last result in a file, so the next start knows the PC before the first probe ends. */
  function useCacheFile(file) {
    cacheFile = file;
    if (!cache) { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && Array.isArray(j.gpus) && typeof j.tier === 'string') cache = { ...j, fromFile: true }; } catch { /* none yet */ } }
    return getCached();
  }
  return { detect, getCached, useCacheFile };
}
const clone = (x) => { const { fromFile, ...rest } = x; return JSON.parse(JSON.stringify(rest)); };

const shared = createDetector();
/** Read-only IPC: hardware:get, optionally { refresh: true }. */
function registerIpc(ipcMain, det = shared) {
  ipcMain.handle('hardware:get', (_e, ...args) => {
    if (args.length > 1) throw new Error('hardware:get takes at most one options object');
    const o = args[0];
    if (o != null && (typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k) => k !== 'refresh') || (o.refresh != null && typeof o.refresh !== 'boolean'))) throw new Error('hardware:get options: { refresh?: boolean }');
    return det.detect({ refresh: !!o?.refresh });
  });
}

module.exports = {
  detect: shared.detect, getCached: shared.getCached, useCacheFile: shared.useCacheFile,
  createDetector, tierOf, vendorOf, parseNvidiaSmi, parseWmi, registerIpc, runHidden, TIERS, NVSMI_ARGS, PS_ARGS,
};
