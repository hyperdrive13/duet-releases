'use strict';
// "No console windows, ever": every process Duet starts from these files must be hidden. Checks the spawn options
// statically (all platforms) and, on Windows, that the hidden WMI launch the updater uses really works.
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const FILES = ['src/sandbox.js', 'src/selfupdate.js', 'src/experiments.js', 'src/evaluator.js', 'src/build-skill.js', 'src/governance.js', 'src/secfindings.js'];
// src/local.js (the Ollama server start, detached) belongs to Engine Dev and is reported, not changed, here.
const CALL = /\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/g;

/** The text of a call from its opening parenthesis to the matching close (strings and templates skipped). */
function callText(src, open) {
  let depth = 0, q = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '\x60') { q = c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/** Problems in one source text. Exported shape kept tiny so the scanner can be tested on bad snippets. */
function problems(src, name) {
  const out = [];
  const code = src.replace(/^[ \t]*(\/\/|\*).*$/gm, ''); // comments may describe the rules
  for (const m of code.matchAll(CALL)) {
    const before = code.slice(Math.max(0, m.index - 1), m.index);
    if (/[.\w]/.test(before) && !/child_process'\)\.$/.test(code.slice(Math.max(0, m.index - 30), m.index)) && before === '.') {
      // obj.exec( of a RegExp, cp.spawn( etc.: only child_process calls matter
      const pre = code.slice(Math.max(0, m.index - 40), m.index);
      if (!/(child_process'\)|cp|childProcess)\.$/.test(pre)) continue;
    }
    const t = callText(code, m.index + m[0].length - 1);
    if (m[1] === 'exec' && /^\(\s*[a-z_]\w*\s*\)$/i.test(t)) continue; // regex.exec(str) without a receiver match
    const line = code.slice(0, m.index).split('\n').length;
    if (!/windowsHide\s*:\s*true/.test(t)) out.push(name + ':' + line + ' ' + m[1] + ' without windowsHide: true');
    if (/detached\s*:\s*true/.test(t)) out.push(name + ':' + line + ' detached: true (Node ignores windowsHide for detached children)');
    if (/shell\s*:\s*true/.test(t)) out.push(name + ':' + line + ' shell: true');
  }
  if (/detached\s*:\s*true/.test(code)) out.push(name + ': detached: true');
  if (/\bcmd(\.exe)?['",\s\[\]\/]+c['",\s]+start\b/i.test(code)) out.push(name + ': cmd /c start always opens a console');
  if (/schtasks|Register-ScheduledTask|New-ScheduledTask/i.test(code)) out.push(name + ': a scheduled task always opens a console');
  if (/-WindowStyle/i.test(code)) out.push(name + ': -WindowStyle Hidden still flashes a window');
  if (/Win32_Process/.test(code) && !/Win32_ProcessStartup[\s\S]{0,200}ShowWindow\s*=\s*\[uint16\]0/.test(code)) out.push(name + ': Win32_Process.Create without Win32_ProcessStartup ShowWindow=0');
  for (const m of code.matchAll(/'powershell(\.exe)?'\s*,\s*\[([^\]]*)\]/gi)) if (!/-NoProfile/.test(m[2]) || !/-NonInteractive/.test(m[2])) out.push(name + ': powershell without -NoProfile -NonInteractive');
  return out;
}

// The scanner catches each gotcha on a bad snippet.
const bad = {
  hide: "require('child_process').spawn('x.exe', [], { stdio: 'ignore' });",
  detached: "require('child_process').spawn('x.exe', [], { detached: true, windowsHide: true });",
  shell: "require('child_process').execFile('x', [], { shell: true, windowsHide: true });",
  start: "require('child_process').spawn('cmd.exe', ['/c', 'start', 'x'], { windowsHide: true });",
  task: "require('child_process').execFile('schtasks', ['/create'], { windowsHide: true });",
  style: "require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden'], { windowsHide: true });",
  wmi: "const s = 'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = x }';",
  ps: "require('child_process').spawn('powershell.exe', ['-Command', 'x'], { windowsHide: true });",
};
for (const [k, v] of Object.entries(bad)) ok(problems(v, k).length > 0, 'scanner flags the ' + k + ' gotcha');
ok(problems("require('child_process').spawn('x.exe', ['a'], { windowsHide: true, stdio: 'ignore' });", 'good').length === 0, 'scanner passes a hidden spawn');
ok(problems("const m = /a/.exec(s);", 're').length === 0, 'scanner ignores RegExp exec');

for (const f of FILES) {
  const p = path.join(root, f);
  if (!fs.existsSync(p)) { ok(false, f + ' exists'); continue; }
  const list = problems(fs.readFileSync(p, 'utf8'), f);
  ok(list.length === 0, f + ': ' + list.join('; '));
}

const cs = fs.readFileSync(path.join(root, 'src', 'sandbox-run.cs'), 'utf8');
ok(/CREATE_NO_WINDOW/.test(cs) && /CreateProcessAsUser\([^;]*CREATE_NO_WINDOW/.test(cs), 'sandbox runner creates the child with CREATE_NO_WINDOW');
ok(!/CREATE_NEW_CONSOLE|DETACHED_PROCESS/.test(cs.replace(/\/\/.*$/gm, '')), 'sandbox runner never asks for a new console');

const su = require('../src/selfupdate');
const cmd = su.updaterCommand('C:\\x\\u.ps1', 'C:\\x\\j.json');
ok(/-NoProfile -NonInteractive/.test(cmd) && !/-WindowStyle/.test(cmd), 'updater command: -NoProfile -NonInteractive, no -WindowStyle');
const wmi = su.wmiCreateScript(cmd);
ok(/Win32_ProcessStartup/.test(wmi) && /ShowWindow = \[uint16\]0/.test(wmi) && /ProcessStartupInformation = \$si/.test(wmi), 'WMI create passes Win32_ProcessStartup with ShowWindow=0');

if (process.platform !== 'win32') { console.log('(Windows-only live WMI check skipped)'); done(); }
else {
  // The hidden WMI launch really starts a process (the window state itself can't be read back from a test).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nowin-'));
  const flag = path.join(dir, 'ran.txt');
  const { execFileSync } = require('child_process');
  let r = '';
  try { r = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', su.wmiCreateScript('cmd.exe /d /c echo hidden> "' + flag + '"')], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim(); } catch (e) { r = 'error ' + e.message; }
  const [code, pid] = r.split(/\s+/);
  ok(code === '0' && Number(pid) > 0, 'WMI Win32_Process.Create with hidden startup info returns 0 and a pid (' + r.slice(0, 80) + ')');
  const t0 = Date.now();
  (function wait() {
    if (fs.existsSync(flag) || Date.now() - t0 > 10000) {
      ok(fs.existsSync(flag), 'the hidden WMI process ran');
      fs.rmSync(dir, { recursive: true, force: true });
      done();
    } else setTimeout(wait, 200);
  })();
}
function done() { console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0; }
