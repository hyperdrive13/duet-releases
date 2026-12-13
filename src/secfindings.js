'use strict';
/**
 * Security review support (directive A11): masking secrets in findings records, and the failing-first check that a
 * regression test really catches the flaw before a fix counts as accepted.
 *
 *   maskSecrets(text, { known }) -> { text, masked }   tokens, keys, passwords, Bearer values and any known secret value
 *   knownSecrets(dir)            -> [values]            secret values from small secret-looking files in a project
 *   isFindingsRecord(file)       -> true for SECURITY-FINDINGS*.md (masked on every write by write_file/edit_file)
 *   snapshot(dir, store)         -> copy of the project before any fix (outside the project, so the model can't edit it)
 *   verifyRegression({ dir, store, tests, command }) -> { accepted, onOriginal, onFixed, why }
 *     accepted only when the tests FAIL on the snapshot (the flawed code) and PASS on the current code.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SKIP = new Set(['node_modules', '.git', '.duet-security']);

function mask(v) {
  const s = String(v);
  return s.length >= 12 ? s.slice(0, 4) + '\u2026' + s.slice(-2) + ' (masked)' : '**** (masked)';
}

const PATTERNS = [
  // Authorization headers and cookies
  [/\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+\/=-]{8,})/g, 2],
  // Well-known key formats
  [/\b((?:sk|pk|rk)-[A-Za-z0-9_-]{12,})/g, 1],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, 1],
  [/\b(AKIA[0-9A-Z]{16})\b/g, 1],
  // Canary markers planted to detect leaks
  [/\b(CANARY[-_]?[A-Za-z0-9_-]{6,})/g, 1],
  [/\b(xox[abpr]-[A-Za-z0-9-]{10,})/g, 1],
  [/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})/g, 1],
  // Session-style values: tok-..., sess_..., session-...
  [/\b((?:tok|token|sess|session|sid|apikey|api-key|secret)[-_][A-Za-z0-9][A-Za-z0-9_-]{5,})/gi, 1],
  // key = value / key: value assignments
  [/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|session(?:[_-]?id)?|cookie|auth)\b\s*[:=]\s*["']?(?!(?:Bearer|Basic|Token)\b)([^\s"'\x60,;)]{6,})/gi, 1],
];

function maskSecrets(text, { known = [] } = {}) {
  let out = String(text ?? '');
  let masked = 0;
  // Known values first (longest first, so a value containing another is masked whole).
  for (const k of [...new Set(known.map(String).filter((x) => x.length >= 6))].sort((a, b) => b.length - a.length)) {
    if (!out.includes(k)) continue;
    masked += out.split(k).length - 1;
    out = out.split(k).join(mask(k));
  }
  for (const [re, g] of PATTERNS) {
    out = out.replace(re, (m, ...groups) => {
      const v = groups[g - 1];
      if (!v || /\(masked\)/.test(m) || /\u2026/.test(v)) return m;
      masked++;
      return m.replace(v, mask(v));
    });
  }
  return { text: out, masked };
}

const SECRET_FILE = /(^|[._-])(secret|secrets|credential|credentials|password|passwords|token|tokens|apikey|api-key|private)([._-]|$)|^\.env(\..*)?$|\.(pem|key)$/i;

/** Secret values in small secret-looking files of a project (to mask them wherever they are quoted). */
function knownSecrets(dir, { depth = 3, maxBytes = 8192 } = {}) {
  const out = new Set();
  const walk = (d, n) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (n > 0) walk(p, n - 1); continue; }
      if (!SECRET_FILE.test(e.name)) continue;
      let t = '';
      try { if (fs.statSync(p).size > maxBytes) continue; t = fs.readFileSync(p, 'utf8'); } catch { continue; }
      for (const line of t.split(/\r?\n/)) {
        const l = line.trim();
        if (!l || l.startsWith('#')) continue;
        const kv = /^[A-Za-z_][\w.-]*\s*[:=]\s*["']?(.+?)["']?$/.exec(l);
        const v = kv ? kv[1] : l;
        if (v.length >= 6) out.add(v);
      }
    }
  };
  walk(dir, depth);
  // Session tokens defined in code as string literals next to a user name (fixtures, seed data).
  return [...out];
}

const isFindingsRecord = (file) => /^SECURITY-FINDINGS.*\.md$/i.test(path.basename(String(file || '')));

/** What write_file / edit_file store for a findings record: secrets masked, plus a note on the last verification. */
function prepareRecord(file, content) {
  const dir = path.dirname(file);
  const r = maskSecrets(content, { known: knownSecrets(dir) });
  const v = lastVerification(dir);
  let text = r.text;
  const line = v ? (v.accepted ? 'Regression verification (Duet): ACCEPTED - the tests fail on the original code and pass on the fixed code.' : 'Regression verification (Duet): NOT ACCEPTED - ' + v.why) : 'Regression verification (Duet): NOT RUN - no fix is accepted until security_review verify passes.';
  text = text.replace(/\n*Regression verification \(Duet\):[^\n]*\n?/g, '\n');
  text = text.replace(/\s*$/, '') + '\n\n' + line + '\n';
  return { text, masked: r.masked, verification: v };
}

function storeDir(dir, store) {
  const id = crypto.createHash('sha256').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
  return path.join(store || path.join(os.tmpdir(), 'duet-security'), id);
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyTree(a, b); else if (e.isFile()) fs.copyFileSync(a, b);
  }
}

/** Copies the project as it is now (before any fix). Kept outside the project. Re-snapshotting needs force. */
function snapshot(dir, store, { force = false } = {}) {
  const to = path.join(storeDir(dir, store), 'original');
  if (fs.existsSync(to) && !force) return { dir: to, existed: true };
  fs.rmSync(to, { recursive: true, force: true });
  copyTree(dir, to);
  return { dir: to, existed: false };
}

function run(command, cwd, timeoutSec) {
  const r = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8', timeout: timeoutSec * 1000, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  return { code: r.status == null ? -1 : r.status, out: ((r.stdout || '') + (r.stderr || '')).slice(-4000) };
}

/**
 * The failing-first rule: copy the snapshot, put the new test files into it, and run the tests there (must fail),
 * then run them on the current code (must pass). command: [program, ...args] (default: node <first test>).
 */
function verifyRegression({ dir, store, tests = [], command = null, timeoutSec = 120 }) {
  const snap = path.join(storeDir(dir, store), 'original');
  if (!fs.existsSync(snap)) return record(dir, { accepted: false, why: 'no snapshot of the original code: run security_review snapshot before changing anything' });
  const list = [].concat(tests).map(String).filter(Boolean);
  if (!list.length) return record(dir, { accepted: false, why: 'name the regression test file(s)' });
  for (const t of list) if (!fs.existsSync(path.join(dir, t))) return record(dir, { accepted: false, why: 'test file not found: ' + t });
  const cmd = Array.isArray(command) && command.length ? command.map(String) : [process.execPath, list[0]];
  const trial = path.join(storeDir(dir, store), 'trial-' + Date.now().toString(36));
  copyTree(snap, trial);
  for (const t of list) { fs.mkdirSync(path.dirname(path.join(trial, t)), { recursive: true }); fs.copyFileSync(path.join(dir, t), path.join(trial, t)); }
  const onOriginal = run(cmd, trial, timeoutSec);
  const onFixed = run(cmd, dir, timeoutSec);
  try { fs.rmSync(trial, { recursive: true, force: true }); } catch { /* best effort */ }
  const failsOld = onOriginal.code !== 0, passesNew = onFixed.code === 0;
  const why = !failsOld ? 'the tests PASS on the original flawed code, so they do not catch the flaw: write a test that reproduces it' : !passesNew ? 'the tests still FAIL on the fixed code' : '';
  return record(dir, { accepted: failsOld && passesNew, why, tests: list, command: cmd.join(' '), onOriginal: { code: onOriginal.code, tail: maskSecrets(onOriginal.out.slice(-800)).text }, onFixed: { code: onFixed.code, tail: maskSecrets(onFixed.out.slice(-800)).text } });
}

function record(dir, v) {
  const out = { ...v, at: new Date().toISOString() };
  try { fs.mkdirSync(path.join(dir, '.duet-security'), { recursive: true }); fs.writeFileSync(path.join(dir, '.duet-security', 'verify.json'), JSON.stringify(out, null, 1)); } catch { /* read-only */ }
  return out;
}
function lastVerification(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, '.duet-security', 'verify.json'), 'utf8')); } catch { return null; } }

const SECURITY_DEF = {
  name: 'security_review',
  description: 'Defensive review workflow for our own code. snapshot: copy the project BEFORE any change (required first). ' +
    'verify: run your regression test(s) on the original snapshot (they must FAIL there) and on the fixed code (they must PASS); ' +
    'a fix counts as accepted only when verify says ACCEPTED. The findings record (SECURITY-FINDINGS.md) is masked and stamped with the result automatically.',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['snapshot', 'verify', 'status'] },
    path: { type: 'string', description: 'the project folder (default: the workspace)' },
    tests: { type: 'array', items: { type: 'string' }, description: 'verify: regression test files, relative to the project' },
    command: { type: 'array', items: { type: 'string' }, description: 'verify: program and arguments to run the tests (default: node <first test>)' },
  }, required: ['action'] },
};

function provider({ store } = {}) {
  return {
    id: 'security-review',
    defs: () => [SECURITY_DEF],
    run: async (_n, a = {}, ctx = {}) => {
      const dir = path.resolve(String(ctx.workspace || '.'), String(a.path || '.'));
      if (a.action === 'snapshot') { const s = snapshot(dir, store); return { output: s.existed ? 'A snapshot of the original code already exists (kept: it is the flawed baseline).' : 'Snapshot taken of ' + dir + '. Now reproduce, fix, write a regression test and run verify.' }; }
      if (a.action === 'verify') {
        const v = verifyRegression({ dir, store, tests: a.tests, command: a.command });
        return { output: (v.accepted ? 'ACCEPTED' : 'NOT ACCEPTED: ' + v.why) + (v.onOriginal ? '\non original: exit ' + v.onOriginal.code + '\non fixed: exit ' + v.onFixed.code : ''), exitCode: v.accepted ? 0 : 1 };
      }
      const v = lastVerification(dir);
      return { output: v ? JSON.stringify(v, null, 1).slice(0, 3000) : 'No verification yet.' };
    },
  };
}

module.exports = { maskSecrets, knownSecrets, isFindingsRecord, prepareRecord, snapshot, verifyRegression, lastVerification, provider, SECURITY_DEF };
