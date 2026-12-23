/* Shared plumbing for the server modules: paths, JSON storage, the
   hash-chained audit log, usage counters and a small event bus. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { dataDir } from './platform.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = dataDir(ROOT);
export const WORKSPACE = path.join(DATA, 'workspace');
export const ARTIFACTS_DIR = path.join(WORKSPACE, 'artifacts');
export const LAB = path.join(DATA, 'lab');        // the copy of the app that agents change (lab.js)
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

export const bus = new EventEmitter();
/* The Matrix settings, set by mind.js; read anywhere without an import cycle. */
export const knobs = { settings: {} };
bus.setMaxListeners(50);

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/* Temp file + rename, one write at a time per file: a crash or two overlapping
   saves can never leave half a JSON file behind. */
const chains = new Map();
export function writeJsonAtomic(file, value) {
  const data = JSON.stringify(value, null, 2);
  const prev = chains.get(file) || Promise.resolve();
  const next = prev.then(async () => {
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  }).catch((err) => console.error(`save ${path.basename(file)} failed:`, err.message));
  chains.set(file, next);
  return next;
}

/* A JSON document kept in memory and saved on change. */
export function store(name, fallback) {
  const file = path.join(DATA, name);
  let value = readJson(file, null);
  if (value === null && fs.existsSync(file)) {      // not readable: the next save would replace it, so a copy stays
    try { fs.copyFileSync(file, `${file}.unreadable`); console.warn(`${name} could not be read: a copy is in ${name}.unreadable`); } catch (err) { console.warn(`${name} could not be read: ${err.message}`); }
  }
  if (value === null || typeof value !== typeof fallback || Array.isArray(value) !== Array.isArray(fallback)) value = structuredClone(fallback);
  else if (!Array.isArray(fallback) && typeof fallback === 'object') value = { ...structuredClone(fallback), ...value };
  return {
    get value() { return value; },
    set value(v) { value = v; },
    save() { return writeJsonAtomic(file, value); },
    file
  };
}

/* ----------------------------------------------------------------- backups */
/* Memory and everything the models learned (rules, trials, identity, chats)
   do not belong to any model: they live here and survive every model change.
   One copy a day is kept for 14 days in data/backups as a second line of
   defence. */
const KEEP = ['memory.json', 'evolution.json', 'mind.json', 'chats.json', 'objectives.json', 'pods.json', 'state.json', 'audit.jsonl',
  'governance.json', 'overseer.json', 'sync.json', 'schedules.json', 'seravex.json', 'friends.json', 'sandbox.json', 'personality.json'];
// SQLite databases (memory.db) are copied by their owner in a consistent state: it listens for this event
const backupHooks = [];
export const onBackup = (fn) => backupHooks.push(fn);
export function backupNow() {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(DATA, 'backups', day);
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of KEEP) { const src = path.join(DATA, f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, f)); }
    for (const fn of backupHooks) { try { fn(dir); } catch (err) { console.error('backup hook failed:', err.message); } }
    const days = fs.readdirSync(path.join(DATA, 'backups')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    while (days.length > 14) fs.rmSync(path.join(DATA, 'backups', days.shift()), { recursive: true, force: true });
    return dir;
  } catch (err) { console.error('backup failed:', err.message); return null; }
}
setTimeout(backupNow, 15_000).unref();
setInterval(backupNow, 6 * 3_600_000).unref();

/* ------------------------------------------------------------- audit chain */
/* Every entry carries the hash of the previous one, so editing or deleting a
   line breaks every hash after it, and Verify chain finds it. */
const AUDIT_FILE = path.join(DATA, 'audit.jsonl');
/* A PC that lost power can leave half a line in a log. The readable entries still count: the half line stays in the file, and Verify reports it. */
export const logEntries = (lines) => lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
/* The entry a log goes on from. Half a line at the end is closed first, so that the next entry gets a line of its own. */
export function lastEntry(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (text && !text.endsWith('\n')) fs.appendFileSync(file, '\n');
  const lines = text.split('\n').filter(Boolean);
  while (lines.length) { const [e] = logEntries([lines.pop()]); if (e) return e; }
  return null;
}
let auditTail = { n: 0, h: '0'.repeat(64) };
(() => {
  try {
    const last = lastEntry(AUDIT_FILE);
    if (last) auditTail = { n: last.n, h: last.h };
  } catch { /* new chain */ }
})();

const hashEntry = (e) => createHash('sha256').update(JSON.stringify([e.n, e.prev, e.t, e.actor, e.action, e.detail])).digest('hex');

export function audit(actor, action, detail = '') {
  const e = { n: auditTail.n + 1, prev: auditTail.h, t: new Date().toISOString(), actor: String(actor), action: String(action), detail: String(detail).slice(0, 400) };
  e.h = hashEntry(e);
  auditTail = { n: e.n, h: e.h };
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify(e) + '\n'); } catch (err) { console.error('audit write failed', err.message); }
  bus.emit('audit', e);
  return e;
}

export function auditList(limit = 50) {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
    return { total: lines.length, items: logEntries(lines.slice(-limit).reverse()) };
  } catch { return { total: 0, items: [] }; }
}

export function auditVerify() {
  let lines = [];
  try { lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean); } catch { return { ok: true, entries: 0 }; }
  let prev = '0'.repeat(64);
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, entries: lines.length, brokenAt: i + 1, reason: 'unreadable line' }; }
    if (e.prev !== prev || hashEntry(e) !== e.h) return { ok: false, entries: lines.length, brokenAt: e.n || i + 1, reason: 'hash mismatch' };
    prev = e.h;
  }
  return { ok: true, entries: lines.length };
}

/* ------------------------------------------------------------------- usage */
const usageStore = store('usage.json', { days: {}, budgets: {} });
let usageDirty = false;
setInterval(() => { if (usageDirty) { usageDirty = false; usageStore.save(); } }, 3000).unref();

const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

export function recordUsage(source, usage) {
  if (!usage) return;
  const p = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const c = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  if (!p && !c) return;
  const day = (usageStore.value.days[dayKey()] ||= {});
  const row = (day[source] ||= { prompt: 0, completion: 0, msgs: 0, hours: Array(24).fill(0) });
  row.prompt += p;
  row.completion += c;
  row.msgs += 1;
  row.hours[new Date().getHours()] += p + c;
  // keep 30 days
  const keys = Object.keys(usageStore.value.days).sort();
  while (keys.length > 30) delete usageStore.value.days[keys.shift()];
  usageDirty = true;
  bus.emit('usage', { source, p, c });
}

export function usageToday() {
  return usageStore.value.days[dayKey()] || {};
}
export function usageBudgets() { return usageStore.value.budgets; }
export function setBudget(source, tokens) {
  usageStore.value.budgets[source] = Math.max(0, Number(tokens) || 0);
  usageStore.save();
}
export function usedToday(source) {
  const r = usageToday()[source];
  return r ? r.prompt + r.completion : 0;
}
export function usageHistory() { return usageStore.value.days; }

/* ------------------------------------------------------------- http helpers */
export function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw) ?? {}); } catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/* True while a benchmark or a training round has the models to itself (it keeps the file fresh): the others wait. */
export function holdModels(who) { const f = path.join(DATA, 'bench.lock'), put = () => { try { fs.writeFileSync(f, who); } catch { /* next time */ } }; put(); const t = setInterval(put, 60_000); t.unref(); return () => { clearInterval(t); fs.rmSync(f, { force: true }); }; }
export const MIN_VRAM_RESERVE = process.platform === 'win32' ? 2.5 : 1.5;   // Windows starts to swap card memory below 2.5; on Linux 1.5 measured faster (owner's yes, 2026-12-22)
export const reserved = () => { try { return Date.now() - fs.statSync(path.join(DATA, 'bench.lock')).mtimeMs < 180_000; } catch { return false; } };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false });      // made once: toLocaleTimeString makes one for every line of the log
export const nowClock = () => clock.format(new Date());
