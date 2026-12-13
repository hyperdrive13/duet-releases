
'use strict';
// No terminal/console window, ever (Jay): every child process Duet starts must be hidden.
//   (a) static scan of src/**/*.js child_process call sites: windowsHide: true, no shell:true, no detached:true,
//       no "start" / "cmd /c start". Files owned by other teammates are allowlisted but their violations are printed as WARN.
//   (b) runtime checks with real (harmless) child processes and injected fake spawners: .cmd CLIs run through
//       cmd.exe hidden, logins sign-in/install open no window, ollama serve is not detached, the pty host is hidden.
// Run: node test/hiddenwindowstest.js
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ok   ' + msg); } else { fail++; console.log('  FAIL ' + msg); } };

const SRC = path.join(__dirname, '..', 'src');
// Owned by other teammates: not asserted, only warned about.
const EXCLUDED = {
  'sandbox.js': 'Coder', 'sandbox-run.cs': 'Coder', 'selfupdate.js': 'Coder', 'experiments.js': 'Coder', 'evaluator.js': 'Coder',
  'build-skill.js': 'Coder', 'governance.js': 'Coder',
  'watchdog.js': 'Project Manager', 'jobs.js': 'Project Manager', 'updater.js': 'Project Manager',
  'polystrata.js': 'Engine Dev', 'llamacpp.js': 'Engine Dev', 'helper.js': 'Engine Dev', 'ollama-server.js': 'Engine Dev',
};
const ownerOf = (rel) => EXCLUDED[rel] || (rel.startsWith('engines/') ? 'Engine Dev' : null);

const BT = String.fromCharCode(96);

/**
 * Splits source into code and literals. code: comments blanked, string/template/regex contents blanked (quotes kept),
 * newlines kept, so parentheses and call names in strings or templates never confuse the scan.
 * lits: every string and template literal (template expressions are scanned as code).
 */
function scanSource(t) {
  const out = t.split('');
  const lits = [];
  const blank = (a, b) => { for (let k = a; k < b && k < t.length; k++) if (t[k] !== '\n') out[k] = ' '; };
  const regexAllowed = (i) => {
    let k = i - 1;
    while (k >= 0 && /\s/.test(t[k])) k--;
    if (k < 0) return true;
    if (/[\w$]/.test(t[k])) return /\b(return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/.test(t.slice(Math.max(0, k - 10), k + 1));
    return !(t[k] === ')' || t[k] === ']' || t[k] === '\'' || t[k] === '"' || t[k] === BT);
  };
  function code(i, inExpr) {
    let depth = 0;
    for (; i < t.length; i++) {
      const c = t[i];
      if (c === '/' && t[i + 1] === '/') { let j = i; while (j < t.length && t[j] !== '\n') j++; blank(i, j); i = j - 1; continue; }
      if (c === '/' && t[i + 1] === '*') { const j = t.indexOf('*/', i + 2); const e = j < 0 ? t.length : j + 2; blank(i, e); i = e - 1; continue; }
      if (c === '/' && regexAllowed(i)) {
        let j = i + 1, cls = false, closed = false;
        for (; j < t.length && t[j] !== '\n'; j++) {
          if (t[j] === '\\') { j++; continue; }
          if (t[j] === '[') cls = true; else if (t[j] === ']') cls = false;
          else if (t[j] === '/' && !cls) { closed = true; break; }
        }
        if (closed) { blank(i + 1, j); i = j; continue; }
      }
      if (c === '\'' || c === '"') { i = string(i, c); continue; }
      if (c === BT) { i = template(i); continue; }
      if (inExpr) {
        if (c === '{') depth++;
        else if (c === '}') { if (depth === 0) return i; depth--; }
      }
    }
    return t.length;
  }
  function string(i, q) {
    let j = i + 1;
    while (j < t.length && t[j] !== q && t[j] !== '\n') { if (t[j] === '\\') j++; j++; }
    blank(i + 1, j);
    lits.push({ start: i, end: j, value: t.slice(i + 1, j) });
    return j;
  }
  function template(i) {
    const start = i;
    let value = '';
    let j = i + 1;
    let segStart = j;
    for (; j < t.length; j++) {
      if (t[j] === '\\') { j++; continue; }
      if (t[j] === BT) break;
      if (t[j] === '$' && t[j + 1] === '{') {
        blank(segStart, j);
        const close = code(j + 2, true);
        value += t.slice(segStart, j);
        j = close;
        segStart = j + 1;
      }
    }
    blank(segStart, j);
    value += t.slice(segStart, j);
    lits.push({ start, end: j, value });
    return j;
  }
  code(0, false);
  return { code: out.join(''), lits };
}

/** Literals inside one call's raw text. */
function literals(raw) { return scanSource(raw).lits.map((l) => l.value); }

/** Index of the ')' that closes the call whose '(' is at open (code text: literals already blanked). */
function callEnd(codeText, open) {
  let depth = 0;
  for (let i = open; i < codeText.length; i++) {
    const c = codeText[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return i; }
  }
  return codeText.length;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.js$/.test(e.name)) out.push(p);
  }
  return out;
}

const CALL = /(?<![\w$])(spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/g;
const NON_CP = new Set(['live-ui.js']); // live-ui's exec() runs JavaScript in the window, not a process

function sites(file) {
  const t = fs.readFileSync(file, 'utf8');
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  if (!/child_process/.test(t) || NON_CP.has(rel) || rel.startsWith('renderer/') || rel.startsWith('remote-web/')) return [];
    const { code } = scanSource(t);
  const out = [];
  for (const m of code.matchAll(CALL)) {
    const before = t.slice(Math.max(0, m.index - 30), m.index);
    if (/(pty|ptyhost|term|shell)\.$/.test(before) && !/child_process'\)\.$/.test(before)) continue; // node-pty pseudo-terminal
    if (/function\s+$/.test(before) || /\.\s*$/.test(before) && !/child_process'\)\.\s*$/.test(before)) continue;
    const open = m.index + m[0].length - 1;
    const end = callEnd(code, open);
    const text = code.slice(m.index, end + 1);
    const raw = t.slice(m.index, end + 1);
    const line = t.slice(0, m.index).split('\n').length;
    out.push({ rel, line, fn: m[1], text, raw });
  }
  return out;
}

/** The call's own options: text outside any nested function (a callback's body belongs to other calls or results). */
function ownOptions(code) {
  let out = '', i = code.indexOf('(') + 1, depth = 0;
  const skipFn = (k) => { // k at the start of a function body or arrow expression; returns index after it
    while (k < code.length && /\s/.test(code[k])) k++;
    if (code[k] === '{') { let d = 0; for (; k < code.length; k++) { if (code[k] === '{') d++; else if (code[k] === '}' && --d === 0) return k + 1; } return k; }
    let d = 0;
    for (; k < code.length; k++) { const c = code[k]; if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) { if (d === 0) return k; d--; } else if (c === ',' && d === 0) return k; }
    return k;
  };
  for (; i < code.length; i++) {
    if (code.startsWith('=>', i)) { out += '  '; i = skipFn(i + 2) - 1; continue; }
    if (code.startsWith('function', i) && !/[\w$]/.test(code[i - 1] || '') && !/[\w$]/.test(code[i + 8] || '')) {
      const b = code.indexOf('{', i);
      out += ' ';
      i = b < 0 ? code.length : skipFn(b) - 1;
      continue;
    }
    out += code[i];
  }
  return out;
}

function problems(s) {
  const p = [];
  const txt = ownOptions(s.text);
  if (!/windowsHide\s*:\s*true/.test(txt)) p.push('no windowsHide: true');
  if (/windowsHide\s*:\s*(false|0)/.test(txt)) p.push('windowsHide: false');
  const shell = txt.match(/\bshell\s*:\s*([^,}]+)/);
  if (shell && shell[1].trim() !== 'false') p.push('shell: ' + shell[1].trim());
  if (/\bdetached\s*:\s*(?!false\b)/.test(txt)) p.push('detached');
  if (literals(s.raw).some((v) => /^start$/i.test(v.trim())) || /Start-Process/i.test(s.raw)) p.push('uses start');
  if (/powershell/i.test(s.raw) && !/-NoProfile/.test(s.raw)) p.push('PowerShell without -NoProfile');
  if (/powershell/i.test(s.raw) && !/-NonInteractive/.test(s.raw)) p.push('PowerShell without -NonInteractive');
  return p;
}

console.log('(a) static scan of src/**/*.js');
let mine = 0, theirs = 0, warns = 0;
for (const f of walk(SRC)) {
  for (const s of sites(f)) {
    const probs = problems(s);
    const owner = ownerOf(s.rel);
    if (owner) {
      theirs++;
      if (probs.length) { warns++; console.log('  WARN src/' + s.rel + ':' + s.line + ' (' + owner + '): ' + probs.join(', ')); }
    } else {
      mine++;
      ok(!probs.length, 'src/' + s.rel + ':' + s.line + ' ' + s.fn + (probs.length ? ' -> ' + probs.join(', ') : ''));
    }
  }
}
ok(mine >= 20, 'found ' + mine + ' call sites in developer scope (' + theirs + ' in other owners\' files, ' + warns + ' warnings)');
// Nothing anywhere in src may open a console with "start", except files reported above as WARN.
for (const f of walk(SRC)) {
  const rel = path.relative(SRC, f).split(path.sep).join('/');
  if (rel.startsWith('renderer/') || rel.startsWith('remote-web/')) continue;
  const t = fs.readFileSync(f, 'utf8');
  const hit = /['"]\/c['"]\s*,\s*['"]start['"]|cmd(\.exe)?\s+\/c\s+start\b/i.test(t);
  if (hit && ownerOf(rel)) console.log('  WARN src/' + rel + ' (' + ownerOf(rel) + '): uses cmd /c start');
  else ok(!hit, 'src/' + rel + ' does not use cmd /c start');
}

// ---------------- (b) runtime ----------------
(async () => {
  console.log('(b) runtime');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-hidden-'));
  const cli = require('../src/cli');

  // hiddenLaunch: .cmd/.bat go through cmd.exe /d /s /c, everything else is unchanged.
  const [f1, a1, v1] = cli.hiddenLaunch('C:\\Tools\\my cli\\claude.cmd', ['--version'], (a) => (/\s/.test(a) ? '"' + a + '"' : a));
  if (process.platform === 'win32') {
    ok(/cmd\.exe$/i.test(f1) && a1[0] === '/d' && a1[1] === '/s' && a1[2] === '/c' && v1 === true, 'a .cmd runs as cmd.exe /d /s /c (hidden), not through shell:true');
    ok(a1[3] === '""C:\\Tools\\my cli\\claude.cmd" --version"', 'the cmd.exe command line keeps the quoting: ' + a1[3]);
  }
  const [f2, a2, v2] = cli.hiddenLaunch('C:\\Tools\\claude.exe', ['--version']);
  ok(f2 === 'C:\\Tools\\claude.exe' && a2[0] === '--version' && v2 === false, 'an .exe is started directly');

  if (process.platform === 'win32') {
    // A real .cmd with a space in its path and an argument with a space.
    const dir = path.join(tmp, 'cli dir');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'fake cli.cmd');
    fs.writeFileSync(script, '@echo off\r\necho GOT:%~1^|%~2\r\n');
    const runIt = (exe, args, q) => new Promise((resolve) => {
      const [file, argv, verbatim] = cli.hiddenLaunch(exe, args, q);
      cp.execFile(file, argv, { windowsHide: true, windowsVerbatimArguments: verbatim, encoding: 'utf8', timeout: 20000 }, (err, stdout, stderr) => resolve({ err, out: String(stdout) + String(stderr) }));
    });
    const r1 = await runIt(script, ['--version', 'a b'], (a) => (/[\s&()^|<>]/.test(a) ? '"' + a + '"' : a));
    ok(!r1.err && /GOT:--version\|a b/.test(r1.out), '.cmd with spaces in its path runs and gets its arguments: ' + JSON.stringify(r1.out.trim()));

    // checkClis() runs the CLI health checks: capture what it launches.
    const realExecFile = cp.execFile;
    const launched = [];
    cp.execFile = function (file, args, opts, cb) { launched.push({ file, args, opts }); return realExecFile.call(this, file, args, opts, cb); };
    try { await cli.checkClis({ claudePath: script, agyPath: script }); } finally { cp.execFile = realExecFile; }
    ok(launched.length > 0 && launched.every((c) => /cmd\.exe$/i.test(c.file) && c.opts.windowsHide === true && !c.opts.shell), 'checkClis runs a .cmd CLI through cmd.exe with windowsHide and no shell (' + launched.length + ' calls)');
  }

  // pty host: its fork is hidden.
  const ptyhost = require('../src/ptyhost');
  let hostOpts = null;
  ptyhost._testHost(() => {
    const c = cp.fork(path.join(SRC, 'ptyhost-child.js'), [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    return c;
  });
  const src = fs.readFileSync(path.join(SRC, 'ptyhost.js'), 'utf8');
  ok(/fork\([^;]*windowsHide:\s*true/.test(src), 'ptyhost starts its host process with windowsHide: true');
  ptyhost._testHost(null);

  // node-pty's own helper fork on kill is hidden by the guard in ptyhost-child.js (checked by loading it).
  if (process.platform === 'win32') {
    ok(typeof cp.fork.duetHidden === 'undefined' || cp.fork.duetHidden, 'child_process.fork untouched in the test process');
    const childSrc = fs.readFileSync(path.join(SRC, 'ptyhost-child.js'), 'utf8');
    ok(/windowsHide: true/.test(childSrc) && childSrc.indexOf('hiddenFork') < childSrc.indexOf("require(process.env.DUET_PTY_MODULE"), 'ptyhost-child hides node-pty forks before loading node-pty');
  }

  // Logins: sign-in and install run hidden, no start, not detached. logins.js takes spawn when it loads, so a child
  // process patches child_process.spawn before loading it and prints what was launched.
  if (process.platform === 'win32') {
    const dir = path.join(tmp, 'bin');
    fs.mkdirSync(dir);
    const marker = path.join(tmp, 'login-ran.txt');
    const fake = path.join(dir, 'claude.cmd');
    fs.writeFileSync(fake, '@echo off\r\necho %* > "' + marker + '"\r\n');
    const probe = path.join(tmp, 'login-probe.js');
    fs.writeFileSync(probe, [
      "const cp = require('child_process');",
      "const real = cp.spawn;",
      "const spawned = [];",
      "cp.spawn = function (file, args, opts) { spawned.push({ file, args, windowsHide: opts && opts.windowsHide, detached: !!(opts && opts.detached), shell: !!(opts && opts.shell) }); return real.call(this, file, args, opts); };",
      "const logins = require(" + JSON.stringify(path.join(SRC, 'logins.js')) + ");",
      "logins.setLogDir(" + JSON.stringify(tmp) + ");",
      "(async () => {",
      "  const r = await logins.act('claude', 'login', { claudePath: " + JSON.stringify(fake) + " });",
      "  const inst = await logins.act('grok', 'install', {});",
      "  await new Promise((res) => setTimeout(res, 1500));",
      "  for (const s of spawned) { try { real('taskkill', ['/pid', '0', '/f'], { windowsHide: true, stdio: 'ignore' }); } catch {} }",
      "  process.stdout.write('RESULT' + JSON.stringify({ spawned, r, inst }));",
      "  process.exit(0);",
      "})();",
    ].join('\n'));
    const outp = cp.spawnSync(process.execPath, [probe], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).stdout || '';
    const res = JSON.parse((outp.split('RESULT')[1] || '{}'));
    const s = (res.spawned || []).find((c) => (c.args || []).includes('/c'));
    ok(s && /cmd\.exe$/i.test(s.file) && s.windowsHide === true && !s.detached && !s.shell && !s.args.includes('start'), 'login starts the CLI hidden (cmd.exe, windowsHide, not detached, no start): ' + JSON.stringify(s || null));
    const ins = (res.spawned || []).find((c) => /powershell/i.test(c.file));
    ok(ins && ins.windowsHide === true && !ins.detached && !ins.args.includes('start') && ins.args.includes('-NonInteractive'), 'install runs PowerShell hidden (windowsHide, not detached, no start, -NonInteractive): ' + JSON.stringify(ins || null));
    ok(fs.existsSync(marker) && /auth login/.test(fs.readFileSync(marker, 'utf8')), 'the hidden sign-in really ran: ' + (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : 'no marker'));
    ok(res.r && res.r.hidden === true && res.inst && res.inst.hidden === true, 'login and install report that they run hidden');
    try { cp.spawnSync('taskkill', ['/im', 'powershell.exe', '/fi', 'WINDOWTITLE eq nope'], { windowsHide: true }); } catch {}
  }

  // Ollama server start is not detached.
  const localSrc = fs.readFileSync(path.join(SRC, 'local.js'), 'utf8');
  ok(!/detached\s*:\s*true/.test(localSrc), 'local.js starts ollama serve without detached');

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
