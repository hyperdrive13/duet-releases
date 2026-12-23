/* Network guard: watches every way in from outside (phone bridge, friend site, partner links) and blocks addresses
   that attack them. A small model on the CPU (engine/duet/cpu_small.py) reviews the traffic every few minutes.

   - Evidence, not opinion, decides: each visitor address gets a score from what it did in the last 10 minutes
     (wrong pair codes, wrong passwords, invalid tokens, probing paths that do not exist, scanner paths like /.env or
     /wp-admin). From 15 points it is blocked for an hour on all three listeners (24 hours on a repeat).
   - The guard model reads a compact report of the busiest addresses and answers block / watch / ok with a reason.
     It can only block an address that already has evidence against it (6+ points), never a clean one, and never one
     that holds a valid session (your paired phone, a signed-in friend, a linked partner) or a local address.
   - It runs off the reply path at below-normal priority: answers from the main model are never slowed by it.
   - Everything it sees and does is kept in guard.json (latest 200 events summarised, reviews, blocks) and the audit. */
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { store, audit } from './core.js';


// 72B is not 2B, 35B-A3B is not 3B, MiniMax is not mini; and a folder may hold 5 GB of weights at most, like a file
const SMALL_MODEL_RE = /(?<!-a)(?<![\d.])(?:0\.5|1\.5|1\.7|2|3|4)b(?![a-z])|(?<![a-z])(?:guard|small|tiny|mini)(?![a-z])/i;
const light = (dir) => fs.readdirSync(dir).filter((f) => /\.(safetensors|bin|gguf)$/i.test(f)).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0) <= 5 * 1024 ** 3;
export function defaultGuardModel({ env = process.env, platform = process.platform, home = os.homedir(), dirs } = {}) {
  const fromEnv = String(env.DUET_GUARD_MODEL || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const roots = dirs || (platform === 'win32'
    ? ['D:\\DuetModels\\test\\Qwen2.5-0.5B-Instruct', 'D:\\DuetModels', path.join(home, 'Models')]
    : [path.join(home, 'Models'), path.join(home, '.local', 'share', 'duet-matrix', 'models'), path.join(home, 'DuetModels')]);
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    try {
      const st = fs.statSync(r);
      if (st.isFile() && r.toLowerCase().endsWith('.gguf') && !/mmproj/i.test(path.basename(r))) return r;
      if (!st.isDirectory()) continue;
      if (fs.existsSync(path.join(r, 'config.json'))) return r;
      const entries = fs.readdirSync(r, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(r, e.name);
        if (e.isDirectory() && SMALL_MODEL_RE.test(e.name) && fs.existsSync(path.join(full, 'config.json')) && light(full)) return full;
        if (e.isFile() && e.name.toLowerCase().endsWith('.gguf') && !/mmproj/i.test(e.name) && SMALL_MODEL_RE.test(e.name)) {
          try { if (fs.statSync(full).size <= 5 * 1024 ** 3) return full; } catch {}
        }
      }
    } catch {}
  }
  return '';
}

const GD = store('guard.json', {
  enabled: false,
  model: defaultGuardModel(),
  review_every_s: 120,
  helper: true,      // also take short background writing off the GPU (helperAsk)
  blocks: [],        // { ip, until, reason, by, at, strikes }
  reviews: [],       // { at, summary, verdicts: [{ ip, verdict, reason }], ms }
  stats: { events: 0, blocked: 0, reviews: 0 }
});
if (process.platform !== 'win32' && /^[A-Za-z]:\\/.test(String(GD.value.model || '')) && !fs.existsSync(GD.value.model)) GD.value.model = defaultGuardModel();
GD.save();

const WEIGHT = { pair_fail: 3, login_fail: 3, bad_token: 4, not_found: 1, scanner: 6, rate: 2, origin: 2 };
const SCANNER = /(\.env|wp-admin|wp-login|xmlrpc|phpmyadmin|\.git\/|\/admin\b|\/cgi-bin|\.php\b|\/actuator|\/server-status|\/\.aws|\/config\.json|\/vendor\/|\/boaform|\/shell|\/HNAP1)/i;
const WINDOW = 10 * 60e3;
const recent = new Map();   // ip -> [{ t, kind, src, path, ua }]
const trusted = new Map();  // ip -> last time it used a valid session
let dirty = false;
let python = 'python';
let appDir = '';

const isLocal = (ip) => !ip || /^(127\.|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fe80:|fc|fd)/i.test(ip);

/** Called by the listeners for every notable thing a visitor did. */
export function noteEvent(src, ip, kind, { path = '', ua = '' } = {}) {
  if (!GD.value.enabled || isLocal(ip)) return;
  if (kind === 'not_found' && SCANNER.test(path)) kind = 'scanner';
  const a = (recent.get(ip) || []).filter((e) => e.t > Date.now() - WINDOW);
  a.push({ t: Date.now(), kind, src, path: String(path).slice(0, 80), ua: String(ua).slice(0, 80) });
  recent.set(ip, a.slice(-60));
  GD.value.stats.events += 1;
  dirty = true;
  const s = score(ip);
  if (s >= 15 && !isBlocked(ip)) block(ip, `${s} points in 10 minutes (${kinds(a)})`, 'rules');
}
/** Called when a visitor proves who they are (valid session or token): never blocked. */
export function noteTrusted(ip) { if (ip && !isLocal(ip)) trusted.set(ip, Date.now()); }

function kinds(a) {
  const c = {};
  for (const e of a) c[e.kind] = (c[e.kind] || 0) + 1;
  return Object.entries(c).map(([k, n]) => `${n} ${k}`).join(', ');
}
function score(ip) {
  return (recent.get(ip) || []).filter((e) => e.t > Date.now() - WINDOW).reduce((n, e) => n + (WEIGHT[e.kind] || 1), 0);
}
const isTrusted = (ip) => (trusted.get(ip) || 0) > Date.now() - 24 * 3600e3;

export function isBlocked(ip) {
  if (!ip || isLocal(ip)) return false;
  const now = Date.now();
  return GD.value.blocks.some((b) => b.ip === ip && b.until > now);
}
function block(ip, reason, by) {
  if (isLocal(ip) || isTrusted(ip)) return false;
  const prev = GD.value.blocks.find((b) => b.ip === ip);
  const strikes = (prev?.strikes || 0) + 1;
  const until = Date.now() + (strikes > 1 ? 24 : 1) * 3600e3;
  GD.value.blocks = [...GD.value.blocks.filter((b) => b.ip !== ip && b.until > Date.now()), { ip, until, reason: String(reason).slice(0, 200), by, at: new Date().toISOString(), strikes }].slice(-500);
  GD.value.stats.blocked += 1;
  GD.save();
  audit('guard', 'blocked', `${ip} · ${by} · ${reason}`.slice(0, 240));
  return true;
}
export function unblock(ip) {
  GD.value.blocks = GD.value.blocks.filter((b) => b.ip !== ip);
  GD.save();
  audit('owner', 'guard unblocked', ip);
  return publicGuard();
}

/* ------------------------------------------------------------- the model */
let proc = null, ready = false, waiting = new Map(), seq = 0, starting = null, lastErr = '';
function startModel() {
  if (proc || starting) return starting;
  if (!GD.value.model || !fs.existsSync(GD.value.model)) { lastErr = GD.value.model ? `guard model not found: ${GD.value.model}` : 'no guard model configured'; return Promise.resolve(false); }
  starting = new Promise((resolve) => {
    const gguf = String(GD.value.model).toLowerCase().endsWith('.gguf');
    const script = `${appDir}/engine/duet/${gguf ? 'cpu_engine.py' : 'cpu_small.py'}`;
    // a few threads only: the main engine and the desktop keep the rest (the big CPU model is memory bound past 8)
    const threads = String(Math.max(2, Math.min(4, Math.floor(os.cpus().length / 4))));
    const big = String(Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2) - 1)));
    // big models run on Duet's Rust CPU engine when it is built (engine/duet/duet-cpu.exe); else the Python one
    const rust = `${appDir}/engine/duet/duet-cpu${process.platform === 'win32' ? '.exe' : ''}`;
    const useRust = gguf && process.env.DUET_CPU_RUST !== '0' && fs.existsSync(rust);
    const p = spawn(useRust ? rust : python, useRust ? [GD.value.model, '--serve'] : [script, GD.value.model, '--serve'], { windowsHide: true, env: { ...process.env, OPENBLAS_NUM_THREADS: threads, OMP_NUM_THREADS: threads, DUET_SMALL_CTX: '2048', DUET_CPU_THREADS: big, DUET_CPU_CTX: '16384' } });
    proc = p; let buf = '';      // its own: half a line of an ended model must not spoil the next one's first
    // a model that ended while it was written to: without this the write error ends all of Duet
    p.stdin.on('error', (e) => { if (proc === p) lastErr = `guard model stopped (${e.code || e.message})`; p.kill(); });
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed */ }
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.ready) { if (proc === p) { ready = true; starting = null; } resolve(proc === p); continue; }
        if (j.piece !== undefined) { pieces.get(j.id)?.(j.piece); continue; }
        const w = waiting.get(j.id); if (w) { waiting.delete(j.id); pieces.delete(j.id); w(j); }
      }
    });
    p.stderr.on('data', (d) => { lastErr = String(d).trim().split('\n').pop().slice(0, 200); });
    p.on('close', () => {
      if (proc !== p) return resolve(false);   // an older process (model switched): the new one's state stays
      proc = null; ready = false; starting = null; for (const w of waiting.values()) w({ error: 'guard model stopped' }); waiting.clear(); resolve(false);
    });
    p.on('error', (e) => { lastErr = e.message; });
  });
  return starting;
}
function stopModel() {
  try { proc?.kill(); } catch { /* gone */ }
  proc = null; ready = false; starting = null;
  for (const w of waiting.values()) w({ error: 'guard model stopped' });      // else they wait for up to ten minutes
  waiting.clear(); pieces.clear();
}
const pieces = new Map();
async function ask(messages, max_tokens = 300, onPiece = null, temperature = undefined, meta = {}) {
  if (!ready && !(await startModel())) throw new Error(lastErr || 'guard model did not start');
  const id = ++seq; meta.id = id;
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { waiting.delete(id); pieces.delete(id); reject(new Error('guard model timed out')); }, onPiece ? 600000 : 120000);
    waiting.set(id, (j) => { clearTimeout(to); j.error ? reject(new Error(j.error)) : resolve(j); });
    if (onPiece) pieces.set(id, onPiece);
    proc.stdin.write(JSON.stringify({ id, messages, max_tokens, ...(onPiece ? { stream: true } : {}), ...(temperature !== undefined ? { temperature } : {}) }) + '\n');
  });
}
/* The CPU model as a chat source: streamed pieces. The process answers one request at a time, in order. */
export function cpuInfo() { return { model: GD.value.model, ready, big: String(GD.value.model).toLowerCase().endsWith('.gguf') }; }
export async function* cpuStream({ messages, params = {}, signal } = {}) {
  const q = []; let done = false, err = null, wake = null, got = false; const meta = {};
  // a stopped reply stops the CPU model too (the Rust engine reads {cancel: id})
  signal?.addEventListener('abort', () => { try { if (meta.id) proc?.stdin.write(JSON.stringify({ cancel: meta.id }) + '\n'); } catch { /* gone */ } wake?.(); }, { once: true });
  const p = ask(messages, Math.min(Number(params.max_tokens) || 1024, 4096), (s) => { got = true; q.push(s); wake?.(); }, params.temperature, meta)
    .then((j) => { if (!got && j?.text) q.push(String(j.text)); done = true; wake?.(); }, (e) => { err = e; done = true; wake?.(); });
  while (true) {
    if (signal?.aborted) return;
    if (q.length) { yield q.shift(); continue; }
    if (done) break;
    await new Promise((r) => { wake = r; });
    wake = null;
  }
  await p;
  if (err) throw err;
}

const SYSTEM = 'You guard a private home server. You are told what one visitor address did in the last 10 minutes. Answer with exactly one word: block (clearly attacking: guessing codes or passwords, probing for hidden files, scanning), watch (suspicious but unclear) or ok (normal).';

let reviewing = false;
/* One short question per address (a 0.5B model answers one word reliably; a whole JSON report it does not). */
export async function review() {
  if (reviewing || !GD.value.enabled) return null;
  const now = Date.now();
  const rows = [...recent.entries()].map(([ip, a]) => [ip, a.filter((e) => e.t > now - WINDOW)]).filter(([, a]) => a.length)
    .map(([ip, a]) => ({ ip, score: score(ip), what: kinds(a), paths: [...new Set(a.map((e) => e.path).filter(Boolean))].slice(0, 4), src: [...new Set(a.map((e) => e.src))].join('+'), trusted: isTrusted(ip), blocked: isBlocked(ip) }))
    .filter((r) => !r.blocked && !r.trusted)
    .sort((a, b) => b.score - a.score).slice(0, 12);
  if (!rows.length) return null;
  reviewing = true;
  const t0 = Date.now();
  try {
    const verdicts = [];
    for (const row of rows) {
      const what = `Via the ${row.src}: ${row.what.replace(/_/g, ' ')}${row.paths.length ? `; paths asked for: ${row.paths.join(', ')}` : ''}.`;
      const r = await ask([{ role: 'system', content: SYSTEM }, { role: 'user', content: what }], 4);
      const word = (String(r.text).toLowerCase().match(/\b(block|watch|ok)\b/) || [])[1] || 'watch';
      verdicts.push({ ip: row.ip, verdict: word, reason: row.what });
      // the model may only speed up a block that the evidence already supports
      if (word === 'block' && row.score >= 6) block(row.ip, `guard model (${row.what})`, 'guard model');
    }
    const nb = verdicts.filter((v) => v.verdict === 'block').length, nw = verdicts.filter((v) => v.verdict === 'watch').length;
    const summary = `${rows.length} address${rows.length === 1 ? '' : 'es'} reviewed: ${nb} attacking, ${nw} to watch, ${rows.length - nb - nw} normal.`;
    GD.value.reviews = [{ at: new Date().toISOString(), summary, verdicts, ms: Date.now() - t0 }, ...GD.value.reviews].slice(0, 50);
    GD.value.stats.reviews += 1;
    GD.save();
    return GD.value.reviews[0];
  } finally { reviewing = false; }
}
/* The same small model as a helper for the big one: short background writing (a one-line session memory, a skill
   note) runs here on the CPU, so the GPU stays free for replies. null when it is not running (callers fall back). */
let helperBusy = false;
export async function helperAsk(messages, max_tokens = 80) {
  if (!GD.value.enabled || !GD.value.helper || helperBusy || reviewing) return null;
  if (!ready && !(await startModel())) return null;
  helperBusy = true;
  try { const r = await ask(messages, max_tokens); GD.value.stats.helped = (GD.value.stats.helped || 0) + 1; GD.save(); return String(r.text || ''); }
  catch { return null; } finally { helperBusy = false; }
}

/* Background work for the big CPU model (memory extraction, summaries): waits its turn instead of skipping. */
export async function helperRun(messages, max_tokens = 300, temperature = 0) {
  if (!GD.value.enabled || !GD.value.helper || !String(GD.value.model).toLowerCase().endsWith('.gguf')) return null;
  if (!ready && !(await startModel())) return null;
  try { const r = await ask(messages, max_tokens, null, temperature); GD.value.stats.helped = (GD.value.stats.helped || 0) + 1; return String(r.text || ''); }
  catch { return null; }
}

export function publicGuard() {
  const now = Date.now();
  return { enabled: GD.value.enabled, helper: GD.value.helper !== false, model: GD.value.model, running: Boolean(proc && ready), error: lastErr || null, review_every_s: GD.value.review_every_s,
    blocks: GD.value.blocks.filter((b) => b.until > now), reviews: GD.value.reviews.slice(0, 10), stats: GD.value.stats,
    watching: [...recent.entries()].filter(([, a]) => a.some((e) => e.t > now - WINDOW)).length };
}
export async function setGuard(b = {}) {
  if (b.model !== undefined) { GD.value.model = String(b.model).trim(); stopModel(); }
  if (b.review_every_s !== undefined) GD.value.review_every_s = Math.max(30, Math.min(3600, Number(b.review_every_s) || 120));
  if (b.helper !== undefined) GD.value.helper = Boolean(b.helper);
  if (b.enabled !== undefined) GD.value.enabled = Boolean(b.enabled);
  GD.save();
  audit('owner', 'guard', `${GD.value.enabled ? 'on' : 'off'} · ${GD.value.model}`);
  if (GD.value.enabled) startModel(); else stopModel();
  return publicGuard();
}

let timer = null;
export function initGuard({ pythonExe, root }) {
  python = pythonExe || 'python';
  appDir = String(root || '').replace(/\\/g, '/');
  if (GD.value.enabled) startModel();
  let last = 0;
  timer = setInterval(() => {
    if (!GD.value.enabled || !dirty || Date.now() - last < GD.value.review_every_s * 1000) return;
    dirty = false; last = Date.now();
    review().catch((e) => { lastErr = e.message; });
  }, 15000);
  timer.unref?.();
}
export function shutdownGuard() { clearInterval(timer); stopModel(); }
