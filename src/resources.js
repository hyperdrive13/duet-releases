'use strict';
/**
 * Resource economics (directive section 21): admission for background work.
 *
 *   const r = new Resources({ getSettings, isActive });
 *   const a = await r.admit(kind)   → { ok, reason, target }
 *   const end = r.track(kind); … ; end()   measures each background job (time, CPU time of Duet's process)
 *   r.duty() · r.status()
 *
 * Budget: background jobs may be busy for at most bgTargetActive % (default 10) of the last 10 minutes while a
 * creator is active, and bgTargetIdle % (default 100) when idle. These are workload targets, not exact utilisation.
 * Backpressure: free RAM below bgMinFreeRamGB (default 4), GPU at or above bgMaxGpuTempC (default 85, where a sensor
 * exists), or CPU above 95% while a creator is active refuse new background work. A failing sampler never blocks.
 */
const os = require('os');
const { execFile } = require('child_process');

const WINDOW = 10 * 60000;

let lastCpu = null;
function cpuNow() {
  const c = os.cpus();
  let idle = 0, total = 0;
  for (const x of c) { for (const v of Object.values(x.times)) total += v; idle += x.times.idle; }
  return { idle, total };
}
function gpu() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=temperature.gpu,memory.free', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true }, (err, out) => {
      if (err) return resolve({ gpuTempC: null, vramFreeMB: null });
      const rows = String(out).trim().split(/\r?\n/).map((l) => l.split(',').map((s) => Number(s.trim())));
      resolve({ gpuTempC: Math.max(...rows.map((r) => r[0]).filter(Number.isFinite)), vramFreeMB: rows.reduce((s, r) => s + (Number.isFinite(r[1]) ? r[1] : 0), 0) });
    });
  });
}
/** CPU use since the previous sample (0..1), free/total RAM in GB, hottest GPU and free VRAM where nvidia-smi exists. */
async function defaultSample() {
  const now = cpuNow();
  let cpu;
  if (lastCpu && now.total > lastCpu.total) cpu = 1 - (now.idle - lastCpu.idle) / (now.total - lastCpu.total);
  else { await new Promise((r) => setTimeout(r, 200)); const n2 = cpuNow(); cpu = n2.total > now.total ? 1 - (n2.idle - now.idle) / (n2.total - now.total) : 0; }
  lastCpu = cpuNow();
  const g = await gpu();
  return { cpu: Math.max(0, Math.min(1, cpu)), freeRamGB: os.freemem() / 2 ** 30, totalRamGB: os.totalmem() / 2 ** 30, ...g };
}

class Resources {
  constructor({ now = () => Date.now(), sample = defaultSample, getSettings = () => ({}), isActive = () => false, cacheMs = 20000 } = {}) {
    this.now = now; this.sampleFn = sample; this.getSettings = getSettings; this.isActive = isActive; this.cacheMs = cacheMs;
    this.intervals = []; this.open = new Map(); this.jobs = []; this.last = null; this.lastAt = 0; this.seq = 0;
  }
  async sample() {
    if (this.last && this.now() - this.lastAt < this.cacheMs) return this.last;
    try { this.last = await this.sampleFn(); } catch { this.last = null; }
    this.lastAt = this.now();
    return this.last;
  }
  target() {
    const s = this.getSettings() || {};
    const pct = this.isActive() ? (s.bgTargetActive ?? 10) : (s.bgTargetIdle ?? 100);
    return Math.max(0, Math.min(100, Number(pct))) / 100;
  }
  /** Fraction of the last 10 minutes in which any background job was running (overlaps counted once). */
  duty() {
    const now = this.now(), from = now - WINDOW;
    const spans = [...this.intervals, ...[...this.open.values()].map((o) => [o.start, now])]
      .map(([a, b]) => [Math.max(a, from), Math.min(b, now)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let busy = 0, cur = null;
    for (const [a, b] of spans) {
      if (!cur || a > cur[1]) { if (cur) busy += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b);
    }
    if (cur) busy += cur[1] - cur[0];
    this.intervals = this.intervals.filter(([, b]) => b > from);
    return busy / WINDOW;
  }
  async admit(kind = 'background') {
    const s = this.getSettings() || {};
    const target = this.target();
    const smp = await this.sample();
    if (smp) {
      const minRam = Number(s.bgMinFreeRamGB ?? 4);
      if (Number.isFinite(smp.freeRamGB) && smp.freeRamGB < minRam) return { ok: false, target, reason: `low memory (${smp.freeRamGB.toFixed(1)} GB free, below ${minRam} GB)` };
      const maxT = Number(s.bgMaxGpuTempC ?? 85);
      if (Number.isFinite(smp.gpuTempC) && smp.gpuTempC >= maxT) return { ok: false, target, reason: `GPU too hot (${smp.gpuTempC} °C, limit ${maxT} °C)` };
      if (this.isActive() && smp.cpu > 0.95) return { ok: false, target, reason: `CPU saturated (${Math.round(smp.cpu * 100)}%) while you are using Duet` };
    }
    const d = this.duty();
    if (d >= target) return { ok: false, target, reason: `background budget used (${Math.round(d * 100)}% of the last 10 minutes, target ${Math.round(target * 100)}%${this.isActive() ? ' while you are using Duet' : ''})` };
    return { ok: true, target, kind };
  }
  track(kind = 'background') {
    const id = ++this.seq;
    const o = { kind, start: this.now(), cpu: process.cpuUsage() };
    this.open.set(id, o);
    return () => {
      if (!this.open.has(id)) return;
      this.open.delete(id);
      const end = this.now();
      const c = process.cpuUsage(o.cpu);
      this.intervals.push([o.start, end]);
      this.jobs.push({ kind, at: o.start, ms: end - o.start, cpuMs: Math.round((c.user + c.system) / 1000) });
      if (this.jobs.length > 100) this.jobs.shift();
    };
  }
  status() {
    const byKind = {};
    for (const j of this.jobs) { const b = (byKind[j.kind] ||= { n: 0, ms: 0, cpuMs: 0 }); b.n++; b.ms += j.ms; b.cpuMs += j.cpuMs; }
    return { active: !!this.isActive(), target: this.target(), duty: this.duty(), sample: this.last, running: [...this.open.values()].map((o) => o.kind), jobs: this.jobs.slice(-20), byKind };
  }
}

module.exports = { Resources, defaultSample };
