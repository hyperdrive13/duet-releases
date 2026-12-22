/* Workbench and Artifacts: a real terminal in the workspace, the file tree
   the agents write into, and the artifact gallery. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { WORKSPACE, ARTIFACTS_DIR, DATA, audit } from './core.js';
import { runShell } from './tools.js';

/* ---------------------------------------------------------------- terminal */
const sessions = new Map(); // id -> { cwd, running: AbortController|null }
export function termSession(id) {
  const key = String(id || 'default');
  let s = sessions.get(key);
  if (!s) { s = { cwd: WORKSPACE, running: null }; sessions.set(key, s); }
  return s;
}

/* Runs one command line for the owner's terminal and streams output.
   `cd` is handled here so the folder sticks between commands. */
export async function termExec(sessionId, line, onData) {
  const s = termSession(sessionId);
  const cmd = String(line || '').trim();
  if (!cmd) return { cwd: s.cwd, code: 0 };
  const cd = cmd.match(/^(?:cd|chdir|set-location|sl)\s*(.*)$/i);
  if (cd) {
    const target = cd[1].trim().replace(/^["']|["']$/g, '') || WORKSPACE;
    const next = target === '~' ? WORKSPACE : path.resolve(s.cwd, target);
    try {
      if (!(await fsp.stat(next)).isDirectory()) throw new Error('not a folder');
      s.cwd = next;
      return { cwd: s.cwd, code: 0 };
    } catch (err) { onData(`cd: ${target}: ${err.code === 'ENOENT' ? 'no such folder' : err.message}\n`); return { cwd: s.cwd, code: 1 }; }
  }
  audit('owner', 'terminal', cmd.slice(0, 200));
  const ac = new AbortController();
  s.running = ac;
  try {
    const r = await runShell(cmd, { cwd: s.cwd, timeoutMs: 10 * 60_000, signal: ac.signal, onData });
    return { cwd: s.cwd, code: r.code };
  } finally { s.running = null; }
}
export function termStop(sessionId) { sessions.get(sessionId)?.running?.abort(); }

/* --------------------------------------------------------------- file tree */
export async function tree(root = WORKSPACE, maxEntries = 400) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 4 || out.length >= maxEntries) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= maxEntries) return;
      if (e.name.startsWith('.') || ['node_modules', '__pycache__', '.git', '.venv'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (e.isDirectory()) { out.push({ path: rel, dir: true, depth }); await walk(p, depth + 1); }
      else {
        let size = 0;
        try { size = (await fsp.stat(p)).size; } catch {}
        out.push({ path: rel, dir: false, depth, size });
      }
    }
  };
  await walk(root, 0);
  return { root, items: out };
}

export async function readWorkspaceFile(rel) {
  const p = path.resolve(WORKSPACE, String(rel || ''));
  if (p !== WORKSPACE && !p.startsWith(WORKSPACE + path.sep)) throw new Error('outside the workspace');
  const st = await fsp.stat(p);
  if (st.size > 1_500_000) return { path: rel, size: st.size, text: `(file is ${st.size} bytes · too large to preview)` };
  const buf = await fsp.readFile(p);
  const binary = buf.subarray(0, 8000).includes(0);
  return { path: rel, size: st.size, text: binary ? '(binary file)' : buf.toString('utf8') };
}

/* --------------------------------------------------------------- artifacts */
const GLYPH = { '.html': '◈', '.htm': '◈', '.js': '>_', '.mjs': '>_', '.ts': '>_', '.py': 'λ', '.json': '{}', '.md': '¶', '.txt': '¶', '.csv': '▤', '.css': '#', '.sh': '$', '.ps1': '$', '.svg': '◇' };
const COLOR = { '.html': 'var(--magenta)', '.js': 'var(--cyan)', '.py': 'var(--green)', '.json': 'var(--yellow)', '.md': 'var(--violet)' };
const TYPE = { '.html': 'html page', '.htm': 'html page', '.js': 'node script', '.mjs': 'node script', '.py': 'python', '.json': 'json', '.md': 'document', '.txt': 'text', '.csv': 'table', '.ps1': 'powershell', '.sh': 'shell', '.svg': 'image' };

export async function artifacts(getBuilds, getRuns) {
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(ARTIFACTS_DIR, '.meta.json'), 'utf8')); } catch {}
  const items = [];
  let bytes = 0;
  try {
    for (const name of await fsp.readdir(ARTIFACTS_DIR)) {
      if (name.startsWith('.')) continue;
      const p = path.join(ARTIFACTS_DIR, name);
      const st = await fsp.stat(p);
      if (!st.isFile()) continue;
      bytes += st.size;
      const ext = path.extname(name).toLowerCase();
      let preview = '';
      try { preview = (await fsp.readFile(p, 'utf8')).slice(0, 400); } catch {}
      items.push({
        id: 'f:' + name, kind: 'file', name, file: `artifacts/${name}`, type: TYPE[ext] || ext.slice(1) || 'file',
        detail: meta[name]?.detail || `${st.size} bytes`, at: (meta[name]?.at || st.mtime.toISOString()), origin: meta[name]?.origin || 'workspace',
        tools: meta[name]?.tools || 0, glyph: GLYPH[ext] || '▢', color: COLOR[ext] || 'var(--cyan)', preview, size: st.size
      });
    }
  } catch {}
  for (const b of getBuilds()) {
    items.push({ id: 'b:' + b.id, kind: 'build', name: b.label, type: 'report', detail: `refusals ${pct(b.refusal_before)} → ${pct(b.refusal_after)}${b.simulated ? ' · sim' : ''}`, at: b.createdAt, origin: b.id, glyph: '%', color: 'var(--pink)', preview: JSON.stringify(b, null, 2).slice(0, 400), path: b.reportPath });
  }
  for (const r of getRuns().slice(0, 10)) {
    items.push({ id: 'r:' + r.id, kind: 'run', name: r.name, type: 'matrix run', detail: `${r.summary?.cells || 0} cells · ${Math.round((r.summary?.refusalRate || 0) * 100)}% refusals`, at: r.createdAt, origin: r.id, glyph: '▦', color: 'var(--yellow)', preview: (r.prompts || []).join('\n').slice(0, 400) });
  }
  items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { items, bytes, dir: ARTIFACTS_DIR };
}
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);

export async function dataSize() {
  let total = 0;
  const walk = async (d, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else { try { total += (await fsp.stat(p)).size; } catch {} }
    }
  };
  await walk(DATA, 0);
  let free = null, size = null;
  try {
    const s = await fsp.statfs(DATA);
    free = s.bavail * s.bsize; size = s.blocks * s.bsize;
  } catch {}
  return { bytes: total, free, size };
}
