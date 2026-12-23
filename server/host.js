/* Duet engine host manager: loads a model file into engine/host.py and keeps
   track of it. The loaded model is the "host" source (and the main engine
   when Models → Connection is set to the Duet engine host). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, DATA, audit, bus, store } from './core.js';
import { killTree } from './platform.js';

export const HOST_PORT = Number(process.env.DUET_HOST_PORT) || 8091;
const hostStore = store('host.json', { last: null, recent: [] });

let proc = null, crashes = [];
let status = { state: 'idle', model: null, kind: null, engine: null, why: '', port: HOST_PORT, startedAt: null };
const lines = [];
let detectPython = async () => ({ ok: false });
let getSettings = () => ({});

export function initHost(opts) {
  detectPython = opts.detectPython;
  getSettings = opts.getSettings;
}

export const hostStatus = () => ({ ...status, log: lines.slice(-30), recent: hostStore.value.recent });

function kill(p) {
  if (!p || p.exitCode !== null) return;
  killTree(p);
}

export async function loadModel({ model, kind = 'auto', device, dtype } = {}) {
  const m = String(model || '').trim();
  if (!m) throw new Error('choose a model file or folder');
  if (kind !== 'echo' && !/^[\w.-]+\/[\w.-]+$/.test(m) && !fs.existsSync(m)) throw new Error(`not found: ${m}`);
  const py = await detectPython();
  if (!py.ok) throw new Error(`Python 3.10+ is needed to host models · run ${process.platform === 'win32' ? 'scripts\\install-forge.ps1' : 'scripts/linux.sh setup'}`);
  await unloadModel(true);
  const s = getSettings();
  const args = [path.join(ROOT, 'engine', 'host.py'), '--model', m, '--kind', kind, '--port', String(HOST_PORT),
    '--gpu-layers', String(Number(s.gpu_layers ?? 99)), '--ctx', String(Number(s.ctx_size ?? 32768)),
    '--device', device || 'auto', '--dtype', dtype || 'bfloat16', ...(s.flash_attn ? ['--flash-attn'] : []),
    '--vram-reserve', String(Number(s.vram_reserve_gb ?? 2.5)),
    '--cpu-threads', String(Number(s.core_cpu_threads ?? -1)), '--promote', String(Number(s.core_promote ?? 4)),
    '--cpu-experts', ['auto', 'on', 'off'].includes(s.core_cpu_experts) ? s.core_cpu_experts : 'auto', '--cpu-share', String(Number(s.core_cpu_share ?? 1)), '--nvme', ['auto', 'on', 'off'].includes(s.core_nvme) ? s.core_nvme : 'auto',
    ...(s.core_kv8 === false ? ['--no-kv8'] : []), ...(s.core_lookup === false ? ['--no-lookup'] : []), ...(s.core_mmq === false ? ['--no-mmq'] : []), ...(s.core_prefetch ? ['--prefetch'] : []),
    '--gpu', String(s.core_gpu ?? 'auto'), '--stage-min', String(Number(s.core_stage_min ?? 64)), '--cpu-min-spill', String(Number(s.core_cpu_min_spill ?? 10)),
    '--kmap', String(Number(s.core_kmap ?? 1)), '--gpu-limit', String(Number(s.gpu_limit_pct ?? 100)), '--state-ram-gb', String(Number(s.core_state_ram_gb ?? 8)), '--state-ssd-gb', String(Number(s.core_state_ssd_gb ?? 40)),
    ...(String(s.core_state_dir || '').trim() ? ['--state-dir', String(s.core_state_dir).trim()] : ['--state-dir', path.join(DATA, 'state-cache')]), ...(s.core_batch === false ? ['--no-batch'] : []), ...(s.core_spec === false ? ['--no-spec'] : []), ...(s.core_graphs === false ? ['--no-graphs'] : []), ...(s.core_zero_copy === false ? ['--no-zero-copy'] : []), '--repeat-window', String(Number(s.repeat_window ?? 64)), ...(s.think ? ['--think'] : []),
    '--engine', String(s.core_engine || 'core2'), '--draft-vocab', String(Number(s.core_draft_vocab ?? 32768)), '--chunk', String(Number(s.core_chunk ?? 0)), '--slots', String(Number(s.core_slots ?? 1)), '--mtp-drafts', String(Number(s.core_mtp_drafts ?? 0)),
    '--attn-split', String(Number(s.core_attn_split ?? 2048)), '--adapt-every', String(Number(s.core_adapt_every ?? 64)),
    '--adapt-swaps', String(Number(s.core_adapt_swaps ?? 16)), '--adapt-decay', String(Number(s.core_adapt_decay ?? 0.9)),
    ...(s.core_expert_profile === false ? ['--no-expert-profile'] : []),
    ...(s.ablation_enabled && String(s.ablation_profile || '').trim() ? ['--ablate', String(s.ablation_profile).trim(),
      '--ablate-scale', String(Number(s.ablation_scale ?? 1)), '--ablate-from', String(Number(s.ablation_from ?? 0)),
      '--ablate-to', String(Number(s.ablation_to ?? -1)), '--ablate-apply', String(s.ablation_apply || 'both'),
      '--ablate-shape', String(s.ablation_shape || 'flat'), '--ablate-weights', String(s.ablation_weights || '')] : [])];
  lines.length = 0;
  status = { state: 'loading', model: m, kind, engine: null, why: '', port: HOST_PORT, startedAt: new Date().toISOString() };
  const p = spawn(py.exe, args, { cwd: ROOT, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', DUET_DAILY: s.daily_use === false ? '0' : '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  // daily-use mode: the engine yields the CPU to whatever the owner is doing (generation keeps the GPU)
  // (Linux: the engine sets its own, host.py: below normal costs a third of the speed while the PC is busy)
  if (s.daily_use !== false && process.platform !== 'linux') { try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} }
  proc = p;
  let buf = '';
  const consume = (d) => {
    buf += d.toString();
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const raw of parts) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      if (line.startsWith('HOST ')) {
        try {
          const ev = JSON.parse(line.slice(5));
          if (ev.state === 'ready') {
            status = { ...status, state: 'ready', kind: ev.kind, engine: ev.engine };
            hostStore.value.last = { model: m, kind };
            hostStore.value.recent = [{ model: m, kind: ev.kind, engine: ev.engine, at: new Date().toISOString() }, ...hostStore.value.recent.filter((r) => r.model !== m)].slice(0, 8);
            hostStore.save();
            audit('owner', 'engine loaded', `${ev.engine} · ${ev.kind}`);
            bus.emit('host', status);
          } else if (ev.state === 'failed') {
            status = { ...status, state: 'failed', why: ev.why };
          } else if (ev.state === 'crashed') { status = { ...status, why: ev.why };
          } else if (ev.state === 'loading') status = { ...status, kind: ev.kind };
          continue;
        } catch { /* plain line */ }
      }
      lines.push(line.slice(0, 400));
      if (lines.length > 200) lines.splice(0, lines.length - 200);
    }
  };
  p.stdout.on('data', consume);
  p.stderr.on('data', consume);
  p.on('error', (err) => { if (proc === p) { status = { ...status, state: 'failed', why: err.message }; proc = null; } });
  p.on('exit', (code) => {
    if (proc !== p) return;
    proc = null;
    // the card dropped the engine (exit 70): the same model comes back by itself, at most three times in half an hour
    crashes = crashes.filter((t) => Date.now() - t < 1_800_000);
    if (code === 70 && crashes.length < 3) {
      crashes.push(Date.now());
      audit('system', 'engine restarts', `${status.why || 'GPU error'} · ${path.basename(m)}`);
      status = { ...status, state: 'loading', why: `restarting after: ${status.why || 'a GPU error'}` };
      bus.emit('host', status);
      loadModel({ model: m, kind, device, dtype }).catch((err) => { status = { ...status, state: 'failed', why: err.message }; bus.emit('host', status); });
      return;
    }
    if (status.state !== 'failed') status = { ...status, state: code === 0 ? 'idle' : 'failed', why: status.why || (code ? `host exited (${code}) · ${lines.slice(-2).join(' ')}`.slice(0, 300) : '') };
    bus.emit('host', status);
  });
  return hostStatus();
}

/* Waits until the host is ready or failed (for tests and the first-run flow). */
export function waitReady(ms = 120_000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (status.state !== 'loading' || Date.now() - t0 > ms) return resolve(hostStatus());
      setTimeout(tick, 300);
    };
    tick();
  });
}

export async function unloadModel(quiet = false) {
  if (!proc) { if (!quiet && status.state !== 'idle') status = { ...status, state: 'idle' }; return hostStatus(); }
  const p = proc;
  proc = null;
  kill(p);
  status = { state: 'idle', model: null, kind: null, engine: null, why: '', port: HOST_PORT, startedAt: null };
  if (!quiet) audit('owner', 'engine unloaded', '');
  bus.emit('host', status);
  return hostStatus();
}

/* After a failed reply: true when the engine is coming back (or is back) from a crash. */
export async function cameBack() {
  const before = crashes.at(-1) || 0;
  for (let i = 0; i < 30 && status.state === 'ready' && (crashes.at(-1) || 0) === before; i++) await new Promise((r) => setTimeout(r, 100));
  if (!crashes.length || Date.now() - crashes.at(-1) > 240_000) return false;
  return status.state === 'ready' || (await waitReady(240_000)).state === 'ready';
}

export const hostReady = () => status.state === 'ready';
export const shutdownHost = () => { if (proc) kill(proc); proc = null; };

/* Live GPU usage limit for a loaded Duet Core engine (no reload needed). */
export async function liveGpuLimit(pct) {
  if (status.state !== 'ready') return false;
  try {
    const r = await fetch(`http://127.0.0.1:${HOST_PORT}/duet/gpu`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pct: Number(pct) || 100 }), signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}
