/* check_code must not say "nothing found" for files Semgrep could not read, and must show errors Semgrep reports.
   Semgrep (1.190) exits 0 with results [] and an errors entry for a file it could not parse; the first version only read "results". */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { pathToFileURL } from 'node:url';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-checkerr-')); process.env.DUET_DATA ||= path.join(dir, 'data'); fs.mkdirSync(process.env.DUET_DATA, { recursive: true });
let pass = 0, fail = 0; const ok = (n, v, x = '') => { v ? pass++ : fail++; console.log(`${v ? 'ok' : 'FAIL'} ${n}${v ? '' : ` · ${x}`}`); };
const NL = String.fromCharCode(10);
// The stand-in is Node itself under Semgrep's name (Windows starts no scripts): the preload answers before Node looks at the arguments
const win = process.platform === 'win32', fake = path.join(dir, 'fake-tools'), exe = path.join(fake, win ? 'Scripts' : 'bin', win ? 'semgrep.exe' : 'semgrep'), pre = path.join(dir, 'answer.cjs');
fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.copyFileSync(process.execPath, exe); fs.chmodSync(exe, 0o755);
fs.writeFileSync(pre, "if (process.env.FAKE_SEMGREP_OUT) { const fs = require('node:fs'); fs.writeSync(1, fs.readFileSync(process.env.FAKE_SEMGREP_OUT)); process.exit(Number(process.env.FAKE_SEMGREP_EXIT || 0)); }");
process.env.NODE_OPTIONS = `--require "${pre.replaceAll(path.sep, '/')}"`;
process.env.DUET_CHECK_DIR = fake;
const K = await import('../server/checks.js');
const work = path.join(dir, 'work'); fs.mkdirSync(work); const file = path.join(work, 'jsx.js'); fs.writeFileSync(file, ['const x = <div>;', 'eval(text);', ''].join(NL));
const say = async (doc, exit = 0) => { const f = path.join(dir, 'out.json'); fs.writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc)); process.env.FAKE_SEMGREP_OUT = f; process.env.FAKE_SEMGREP_EXIT = String(exit); const r = await K.checkCode(work); return { r, text: K.findingsText(r) }; };
ok('the fake helper counts as installed', K.checksReady());
const clean = await say({ results: [], errors: [] });
ok('clean: nothing found is still said plainly', clean.r.ok && /^nothing found in 1 files/.test(clean.text), clean.text);
const parse = await say({ results: [], errors: [{ code: 3, level: 'warn', type: 'PartialParsing', path: file, message: 'Syntax error at line jsx.js:1: was unexpected' }] });
ok('a file Semgrep could not read is not "nothing found"', !/^nothing found/.test(parse.text), parse.text);
ok('...and the text names the file', parse.text.includes(file), parse.text);
ok('...and the result lists it as unread', parse.r.unread?.length === 1 && parse.r.unread[0].file === file, JSON.stringify(parse.r.unread));
const both = await say({ results: [{ check_id: 'x.js-eval', path: file, start: { line: 2 }, end: { line: 2 }, extra: { severity: 'ERROR', message: 'eval' } }], errors: [{ level: 'warn', type: 'PartialParsing', path: file, message: 'bad' }] });
ok('findings and unread files are both shown', both.r.findings.length === 1 && /1 found/.test(both.text) && both.text.includes(file) && both.r.unread?.length === 1, both.text);
const same = await say({ results: [], errors: [{ level: 'warn', type: 'Timeout', path: file, message: 'a' }, { level: 'warn', type: 'PartialParsing', path: file, message: 'b' }] });
ok('one file with two errors is listed once', same.r.unread?.length === 1, JSON.stringify(same.r.unread));
const rule = await say({ results: [], errors: [{ code: 7, level: 'error', type: 'Rule parse error', message: 'Invalid pattern for JavaScript in rule broken-pattern' }] });
ok('an error with no file (a rule that failed) means the check did not run', !rule.r.ok && /Invalid pattern/.test(rule.r.why || '') && !/^nothing found/.test(rule.text), rule.text);
const odd = await say({ results: [], errors: 'oops' });
ok('an odd errors field does not crash the check', typeof odd.text === 'string' && odd.r.files === 1, odd.text);
const bad = await say('not json at all', 0);
ok('output that is not JSON is "did not run"', !bad.r.ok && /did not run/.test(bad.r.why || ''), bad.text);
const crash = await say({ results: [], errors: [] }, 2);
ok('exit 2 is "did not run", never clean', !crash.r.ok && !/^nothing found/.test(crash.text), crash.text);
// with the real Semgrep, if the helpers are installed (DUET_REAL_CHECK_DIR=<check-tools folder>)
const real = process.env.DUET_REAL_CHECK_DIR;
if (real && fs.existsSync(path.join(real, 'bin', 'semgrep'))) {
  const w2 = path.join(dir, 'real'); fs.mkdirSync(w2); const bad2 = path.join(w2, 'jsx.js'); fs.writeFileSync(bad2, ['const x = <div>;', 'const y = eval(text);', 'function ( {', ''].join(NL));
  const script = path.join(dir, 'real.mjs'); fs.writeFileSync(script, `const K = await import(${JSON.stringify(pathToFileURL(path.resolve('server/checks.js')).href)}); const r = await K.checkCode(${JSON.stringify(bad2)}); console.log(JSON.stringify({ ok: r.ok, n: r.findings.length, text: K.findingsText(r) }));`);
  const o = spawnSync('node', [script], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', DUET_CHECK_DIR: real } }), got = JSON.parse(o.stdout || '{}');
  ok('real Semgrep: a file it cannot parse is not "nothing found"', got.text && !/^nothing found/.test(got.text), o.stdout + o.stderr);
} else console.log('(real Semgrep case skipped: set DUET_REAL_CHECK_DIR)');
try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); } catch { /* still open: the system clears it */ } console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
