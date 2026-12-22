/* What this PC can give a model: GPUs, CPU threads (+AVX2 for the CPU expert tier), RAM and NVMe space.
   Shared by /dmx/1/status (so a controller can place work on Linux servers and node PCs), SERAVEX's
   system_status and the remote-load check. Cached briefly: nvidia-smi and disk calls are not free. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

let cache = null, cacheAt = 0, gpuCache = null, gpuAt = 0;

function gpus() {
  if (gpuCache && Date.now() - gpuAt < 60000) return gpuCache;
  gpuCache = [];
  try {
    const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (r.status === 0) gpuCache = r.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => {
      const [name, tot, used] = l.split(',').map((s) => s.trim());
      return { name, vram_gb: Math.round(Number(tot) / 102.4) / 10, vram_used_gb: Math.round(Number(used) / 102.4) / 10 };
    });
  } catch {}
  gpuAt = Date.now();
  return gpuCache;
}

function avx2() {
  if (process.arch !== 'x64') return false;
  if (process.platform === 'linux') {
    try { return /\bavx2\b/.test(fs.readFileSync('/proc/cpuinfo', 'utf8').slice(0, 20000)) && /\bfma\b/.test(fs.readFileSync('/proc/cpuinfo', 'utf8').slice(0, 20000)); } catch { return null; }
  }
  return null; // Windows: the engine checks the CPU itself when it loads (cpu_tier.py) and reports it
}

function diskFree(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Math.round((s.bavail * s.bsize) / 2 ** 30);
  } catch { return null; }
}

export function computeCaps(modelsDir) {
  if (cache && Date.now() - cacheAt < 10000) return cache;
  const cpus = os.cpus();
  const g = gpus();
  const ram = os.totalmem() / 2 ** 30, free = os.freemem() / 2 ** 30;
  const vram = g.reduce((a, x) => Math.max(a, x.vram_gb), 0);
  cache = {
    cpu: { model: cpus[0]?.model?.trim() || '', threads: cpus.length, avx2: avx2() },
    ram_gb: Math.round(ram), ram_free_gb: Math.round(free),
    gpus: g,
    disk_free_gb: modelsDir ? diskFree(modelsDir) : diskFree(os.homedir()),
    // biggest model this PC runs at speed: biggest card + most of the free RAM through the CPU expert tier
    fits_model_gb: Math.round(vram * 0.9 + free * 0.85),
    platform: process.platform
  };
  cacheAt = Date.now();
  return cache;
}

/* Where a model of `bytes` would live on this PC. */
export function fitModel(bytes, caps = computeCaps()) {
  const gb = bytes / 2 ** 30;
  const vram = caps.gpus.reduce((a, x) => Math.max(a, x.vram_gb), 0);
  if (gb <= vram * 0.85) return { gb: Math.round(gb * 10) / 10, where: 'vram', note: 'fits in VRAM' };
  if (gb <= vram * 0.85 + caps.ram_free_gb * 0.85) return { gb: Math.round(gb * 10) / 10, where: 'vram+ram', note: 'experts that do not fit in VRAM run on the CPU expert tier from RAM' };
  if (caps.cpu?.avx2 === false) return { gb: Math.round(gb * 10) / 10, where: 'too-big', note: `needs ${Math.round(gb)} GB; this PC has ${Math.round(vram)} GB VRAM + ${caps.ram_free_gb} GB free RAM and no AVX2 for the CPU/NVMe tiers` };
  return { gb: Math.round(gb * 10) / 10, where: 'vram+ram+nvme', note: 'bigger than VRAM + free RAM: the rest streams from the NVMe drive (NVMe tier); decode speed then follows the drive' };
}

/* Total bytes of a model file, all split shards included (name-00001-of-00003.gguf). */
export function modelBytes(file) {
  try {
    const m = path.basename(file).match(/^(.*)-(\d+)-of-(\d+)\.gguf$/i);
    if (!m) {
      const st = fs.statSync(file);
      if (st.isDirectory()) return fs.readdirSync(file).reduce((a, f) => a + (/\.(safetensors|gguf|bin)$/i.test(f) ? fs.statSync(path.join(file, f)).size : 0), 0);
      return st.size;
    }
    const dir = path.dirname(file), n = Number(m[3]);
    let tot = 0;
    for (let i = 1; i <= n; i++) {
      const f = path.join(dir, `${m[1]}-${String(i).padStart(m[2].length, '0')}-of-${m[3]}.gguf`);
      if (fs.existsSync(f)) tot += fs.statSync(f).size;
    }
    return tot;
  } catch { return 0; }
}
