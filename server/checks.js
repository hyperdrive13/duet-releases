/* Two helpers that save the models work. They run on the processor, on this PC only, and need no model:
     checkCode     Semgrep with Duet's own rules (server/rules/duet.yaml): bugs and holes with file and line
     shrinkImages  smaller PNG and JPEG files, after the idea of Imgbot; the caller puts the results in place
   Both live in a Python folder of their own, <data>/check-tools: node tools/setup-checks.mjs */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA, ROOT } from './core.js';
import { killTree } from './platform.js';

export const TOOLS_DIR = process.env.DUET_CHECK_DIR || path.join(DATA, 'check-tools');
const bin = (n) => (process.platform === 'win32' ? path.join(TOOLS_DIR, 'Scripts', `${n}.exe`) : path.join(TOOLS_DIR, 'bin', n));
export const checksReady = () => fs.existsSync(bin('semgrep'));
export const HOW = 'the code and picture helpers are not installed: run "node tools/setup-checks.mjs" in the Duet folder once';
const CODE = /\.(m?js|cjs|jsx|m?ts|tsx|py|html?|vue|sh|json|ya?ml|env|toml)$/i, SKIP = new Set(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', '__pycache__', 'target']);

function start(cmd, args, { signal, seconds = 60 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', late = false;
    const p = spawn(cmd, args, { windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, SEMGREP_SEND_METRICS: 'off', SEMGREP_ENABLE_VERSION_CHECK: '0', PYTHONUTF8: '1' } });
    try { os.setPriority(p.pid, 10); } catch { /* goes at normal speed */ }
    const stop = () => { late = true; killTree(p); }, t = setTimeout(stop, seconds * 1000);
    signal?.addEventListener('abort', stop, { once: true });
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
    const end = (code) => { clearTimeout(t); signal?.removeEventListener('abort', stop); resolve({ code, out, err, late }); };
    p.on('error', (e) => { err += e.message; end(-1); }); p.on('close', end);
  });
}
/* Windows takes at most 32767 characters on one command line */
export function batches(files, max = 24000, most = 400) {
  const out = []; let size = Infinity;
  for (const f of files) { if (size + f.length + 3 > max || out.at(-1).length >= most) { out.push([]); size = 0; } out.at(-1).push(f); size += f.length + 3; }
  return out;
}
function filesIn(target, want, max) {
  if (fs.statSync(target).isFile()) return want.test(target) ? [target] : [];
  const out = [], walk = (d, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return;
      if (e.isDirectory()) { if (depth < 12 && !SKIP.has(e.name)) walk(path.join(d, e.name), depth + 1); } else if (e.isFile() && want.test(e.name)) out.push(path.join(d, e.name));
    }
  };
  walk(target, 0); return out;
}

/* targets: files or folders. { ok, findings: [{ file, line, end, rule, sure, problem, quote }], files, why } */
export async function checkCode(targets, { signal } = {}) {
  if (!checksReady()) return { ok: false, findings: [], files: 0, why: HOW };
  const files = [...new Set([].concat(targets).flatMap((t) => { try { return filesIn(t, CODE, 2000); } catch { return []; } }))];
  if (!files.length) return { ok: true, findings: [], files: 0 };
  const r = { out: [], errs: [], why: '' };
  for (const some of batches(files)) {
    if (r.why) break;
    const got = await start(bin('semgrep'), ['scan', '--config', path.join(ROOT, 'server', 'rules', 'duet.yaml'), '--json', '--quiet', '--metrics=off', '--disable-version-check', '--no-git-ignore', '--jobs', '4', '--timeout', '10', '--max-target-bytes', '1000000', ...some], { signal, seconds: 90 });
    try { if (got.code > 1 || got.late) throw 0; const doc = JSON.parse(got.out); r.out.push(...doc.results); if (Array.isArray(doc.errors)) r.errs.push(...doc.errors); } catch { r.why = got.late ? 'the check took too long and was stopped' : `the check did not run: ${String(got.err || got.out).slice(-400)} (exit ${got.code})`; }
  }
  // Semgrep exits 0 with "results": [] for a file it could not parse (or a rule that timed out) and says so only in "errors":
  // that file was not checked, so it must not count as clean. An error that names no file means the check itself failed.
  const unread = new Map();
  for (const e of r.errs) {
    const why = `${[].concat(e?.type)[0] || 'error'}: ${String(e?.message ?? '').split('\n')[0].trim().slice(0, 200)}`;
    if (typeof e?.path === 'string' && e.path) { const f = path.resolve(e.path); if (!unread.has(f)) unread.set(f, why); } else if (!r.why) r.why = `the check reported an error: ${why}`;
  }
  const findings = r.out.map((x) => {
    let quote = ''; try { quote = fs.readFileSync(x.path, 'utf8').split('\n').slice(x.start.line - 1, Math.min(x.end.line, x.start.line)).join('\n').trim().slice(0, 300); } catch { /* gone meanwhile */ }
    const rule = x.check_id.split('.').at(-1);
    if (rule === 'secret-in-code') quote = '(not shown)';                            // the key itself goes nowhere
    return { file: path.resolve(x.path), line: x.start.line, end: x.end.line, rule, sure: x.extra.severity === 'ERROR', problem: x.extra.message, quote };
  }).sort((a, b) => b.sure - a.sure || a.file.localeCompare(b.file) || a.line - b.line);
  return { ok: !r.why, findings, files: files.length, ...(unread.size ? { unread: [...unread].map(([file, why]) => ({ file, why })) } : {}), ...(r.why ? { why: r.why } : {}) };
}
export const findingsText = (r, max = 40) => {
  const un = r.unread?.length ? `${r.unread.length} of ${r.files} files could not be fully checked (Semgrep hit an error in them), so problems may be missed there:\n${r.unread.slice(0, 10).map((x) => `${x.file}: ${x.why}`).join('\n')}${r.unread.length > 10 ? `\n(${r.unread.length - 10} more)` : ''}` : '';
  const body = r.findings.length
    ? `${r.findings.length} found in ${r.files} files\n${r.findings.slice(0, max).map((x) => `${x.file}:${x.line} ${x.sure ? 'ERROR' : 'look'} ${x.rule}: ${x.problem}\n   ${x.quote}`).join('\n')}${r.findings.length > max ? `\n(${r.findings.length - max} more)` : ''}`
    : r.why ? '' : un ? `no known problems in the ${r.files - r.unread.length} files that could be read` : `nothing found in ${r.files} files. This covers known patterns only: it does not show that the code does what it should`;
  return [r.why, body, un].filter(Boolean).join('\n');
};

/* Makes the smaller files in a folder of their own; put(file, bytes) places one and answers null, or why not. */
export async function shrinkImages(target, { mode = 'same', signal, put }) {
  if (!checksReady()) return { ok: false, text: HOW };
  const files = filesIn(target, /\.(png|jpe?g)$/i, 500);
  if (!files.length) return { ok: true, text: 'no PNG or JPEG there' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-shrink-'));
  try {
    const list = path.join(dir, 'files.json'); fs.writeFileSync(list, JSON.stringify(files));      // as a file: too long for a Windows command line
    const r = await start(bin('python'), [path.join(ROOT, 'engine', 'shrink.py'), dir, mode === 'web' ? 'web' : 'same', `@${list}`], { signal, seconds: 240 });
    const rows = r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)), lines = []; let was = 0, now = 0;
    for (const x of rows) {
      const no = x.made ? await put(x.file, fs.readFileSync(x.made), x.was) : x.why;
      if (no) { if (x.made || x.why !== 'already small') lines.push(`${x.file}: left as it is, ${no}`); continue; }
      was += x.was; now += x.now; lines.push(`${x.file}: ${Math.round(x.was / 1024)} KB -> ${Math.round(x.now / 1024)} KB`);
    }
    const small = rows.filter((x) => x.why === 'already small').length;
    return { ok: rows.length === files.length, text: `${was ? `${Math.round((was - now) / 1024)} KB less (${Math.round(100 * (1 - now / was))} %)` : 'nothing to gain'}${small ? ` · ${small} already small` : ''}${rows.length < files.length ? ` · stopped after ${rows.length} of ${files.length}: ${r.err.slice(-300)}` : ''}\n${lines.slice(0, 60).join('\n')}` };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
