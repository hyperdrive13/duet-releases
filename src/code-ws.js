// Code workspace (main process): the file tree, file read/write, quick-open search and git for the Code panel.
// Everything is async so a big folder or a slow git never blocks the window.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'venv', 'dist', 'build', 'out', '.next', '.cache', 'target', 'bin', 'obj', '.idea', '.vs']);
const MAX_READ = 3 * 1024 * 1024;

const abs = (p) => { const r = path.resolve(String(p || '')); if (!path.isAbsolute(r)) throw new Error('Path must be absolute.'); return r; };

async function list(dir) {
  dir = abs(dir);
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  return ents
    .filter((e) => e.name !== '.DS_Store')
    .map((e) => ({ name: e.name, dir: e.isDirectory(), skip: e.isDirectory() && SKIP.has(e.name), hidden: e.name.startsWith('.') }))
    .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

async function read(file) {
  file = abs(file);
  const st = await fsp.stat(file);
  if (st.isDirectory()) throw new Error('That is a folder.');
  if (st.size > MAX_READ) return { file, size: st.size, mtime: st.mtimeMs, tooBig: true, text: '' };
  const buf = await fsp.readFile(file);
  const probe = buf.subarray(0, 8000);
  if (probe.includes(0)) return { file, size: st.size, mtime: st.mtimeMs, binary: true, text: '' };
  let text = buf.toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const crlf = /\r\n/.test(text.slice(0, 20000));
  return { file, size: st.size, mtime: st.mtimeMs, text: crlf ? text.replace(/\r\n/g, '\n') : text, crlf, bom };
}

/** Writes the editor's text back with the file's own line endings and BOM. Refuses when the file changed on disk since it was opened, unless force. */
async function write(file, text, { crlf = false, bom = false, mtime = null, force = false } = {}) {
  file = abs(file);
  if (mtime && !force) {
    try { const st = await fsp.stat(file); if (Math.abs(st.mtimeMs - mtime) > 1) return { conflict: true, mtime: st.mtimeMs }; } catch { /* new file */ }
  }
  let out = String(text);
  if (crlf) out = out.replace(/\r?\n/g, '\r\n');
  if (bom) out = '﻿' + out;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, out, 'utf8');
  return { ok: true, mtime: (await fsp.stat(file)).mtimeMs };
}

/** Quick open: files under root whose path matches every word of q (fuzzy enough, fast). */
async function find(root, q, limit = 60) {
  root = abs(root);
  const words = String(q || '').toLowerCase().split(/[\s/\\]+/).filter(Boolean);
  const out = [];
  let seen = 0;
  const walk = async (dir, depth) => {
    if (out.length >= limit * 4 || seen > 40000 || depth > 14) return;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      seen++;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) await walk(p, depth + 1); continue; }
      const rel = path.relative(root, p);
      const low = rel.toLowerCase();
      if (words.every((w) => low.includes(w))) out.push(rel);
    }
  };
  await walk(root, 0);
  const base = (r) => path.basename(r).toLowerCase();
  const last = words[words.length - 1] || '';
  return out
    .sort((a, b) => (base(b).startsWith(last) - base(a).startsWith(last)) || a.length - b.length)
    .slice(0, limit);
}

/** Search file contents (like grep): returns { rel, line, text } hits. */
async function grep(root, q, { limit = 200, regex = false } = {}) {
  root = abs(root);
  if (!q) return [];
  let re;
  try { re = regex ? new RegExp(q, 'i') : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); } catch (e) { throw new Error(`Bad pattern: ${e.message}`); }
  const hits = [];
  let files = 0;
  const walk = async (dir, depth) => {
    if (hits.length >= limit || files > 8000 || depth > 14) return;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (hits.length >= limit) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) await walk(p, depth + 1); continue; }
      files++;
      let buf;
      try { const st = await fsp.stat(p); if (st.size > 1024 * 1024) continue; buf = await fsp.readFile(p); } catch { continue; }
      if (buf.subarray(0, 4000).includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length && hits.length < limit; i++) if (re.test(lines[i])) hits.push({ rel: path.relative(root, p), line: i + 1, text: lines[i].trim().slice(0, 200) });
    }
  };
  await walk(root, 0);
  return hits;
}

const git = (root, args, timeout = 30000) => new Promise((res) => {
  execFile('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => res({ ok: !err, out: stdout || '', err: (stderr || (err && err.message) || '').trim() }));
});

async function gitStatus(root) {
  root = abs(root);
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { repo: false };
  const [st, br] = await Promise.all([git(root, ['status', '--porcelain=v1', '-uall']), git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])]);
  const topDir = path.resolve(top.out.trim());
  const files = st.out.split('\n').filter(Boolean).slice(0, 2000).map((l) => {
    let p = l.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ')[1];
    p = p.replace(/^"|"$/g, '');
    return { x: l[0], y: l[1], file: path.join(topDir, p), rel: p };
  });
  return { repo: true, top: topDir, branch: br.out.trim(), files };
}

async function gitDiff(root, file) {
  root = abs(root);
  const f = abs(file);
  const [unstaged, staged] = await Promise.all([git(root, ['diff', '--', f]), git(root, ['diff', '--cached', '--', f])]);
  let out = (staged.out ? staged.out + '\n' : '') + unstaged.out;
  if (!out.trim()) {
    // Untracked: show the whole file as added.
    try { const t = await fsp.readFile(f, 'utf8'); out = `new file ${path.basename(f)}\n` + t.split('\n').slice(0, 4000).map((l) => '+' + l).join('\n'); } catch { out = ''; }
  }
  return out;
}

async function gitCommit(root, message, { all = true } = {}) {
  root = abs(root);
  if (!String(message || '').trim()) throw new Error('Write a commit message.');
  if (all) { const a = await git(root, ['add', '-A']); if (!a.ok) throw new Error(a.err); }
  const c = await git(root, ['commit', '-m', String(message)]);
  if (!c.ok) throw new Error(c.err || c.out);
  return c.out.trim().split('\n')[0];
}

async function gitDiscard(root, file) {
  root = abs(root);
  const f = abs(file);
  const tracked = await git(root, ['ls-files', '--error-unmatch', '--', f]);
  if (tracked.ok) { const r = await git(root, ['checkout', 'HEAD', '--', f]); if (!r.ok) throw new Error(r.err); return 'restored'; }
  return 'untracked';
}

// Files open in the panel are watched so edits by a model (or anything else) show up at once.
const watchers = new Map();
function watch(file, onChange) {
  file = abs(file);
  if (watchers.has(file)) return;
  try {
    let t = null;
    const w = fs.watch(file, () => { clearTimeout(t); t = setTimeout(() => onChange(file), 150); });
    w.on('error', () => unwatch(file));
    watchers.set(file, w);
  } catch { /* can't watch */ }
}
function unwatch(file) { const w = watchers.get(file); if (w) { try { w.close(); } catch { /* closed */ } watchers.delete(file); } }
function unwatchAll() { for (const f of [...watchers.keys()]) unwatch(f); }

module.exports = { list, read, write, find, grep, gitStatus, gitDiff, gitCommit, gitDiscard, watch, unwatch, unwatchAll, SKIP };
