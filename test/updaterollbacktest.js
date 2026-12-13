'use strict';
// A13: the self-updater rolls back to the previous app.asar when the new version doesn't report healthy, and keeps
// the new one when it does. Runs the real UPDATER script with a short health wait and a stand-in for Duet.exe
// (wscript.exe running a JScript file: no console window).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const su = require('../src/selfupdate');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
ok(/\$Health = 150; if \(\$j\.healthSec\)/.test(su.UPDATER), 'health wait defaults to 150 s and can be set by the job');
ok(/rolling back/.test(su.UPDATER) && /\$Dst\.prev/.test(su.UPDATER), 'updater has the rollback path');
if (process.platform !== 'win32') { console.log('(Windows-only updater run skipped)'); console.log(pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0); }

const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
const gonePid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid; // a process that has already exited

function trial(name, healthy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suroll-' + name + '-'));
  const dst = path.join(dir, 'app.asar'), src = path.join(dir, 'new.asar'), marker = path.join(dir, 'healthy.txt');
  fs.writeFileSync(dst, 'OLD-VERSION');
  fs.writeFileSync(src, 'NEW-VERSION');
  const fake = path.join(dir, 'fake-duet.js');
  fs.writeFileSync(fake, healthy
    ? "var f = new ActiveXObject('Scripting.FileSystemObject').CreateTextFile('" + marker.replace(/\\/g, '\\\\') + "', true); f.Write('ok'); f.Close();"
    : 'WScript.Quit(0);');
  const ps1 = path.join(dir, 'updater.ps1'), job = path.join(dir, 'job.json'), result = path.join(dir, 'result.json');
  fs.writeFileSync(ps1, su.UPDATER, 'utf8');
  fs.writeFileSync(job, JSON.stringify({ procId: gonePid, src, dst, marker, exe: wscript, commit: 'test' + name, args: ['//B', '//Nologo', fake], log: path.join(dir, 'log.txt'), result, healthSec: 8 }));
  try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Job', job], { windowsHide: true, timeout: 90000, stdio: 'ignore' }); } catch { /* exit 1 on rollback */ }
  let r = {};
  try { r = JSON.parse(fs.readFileSync(result, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { r = { error: e.message, log: fs.existsSync(path.join(dir, 'log.txt')) ? fs.readFileSync(path.join(dir, 'log.txt'), 'utf8').slice(-400) : '' }; }
  const out = { r, dst: fs.readFileSync(dst, 'utf8'), prev: fs.existsSync(dst + '.prev') ? fs.readFileSync(dst + '.prev', 'utf8') : null };
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  return out;
}

const good = trial('healthy', true);
ok(good.r.ok === true && good.r.rolledBack === false, 'healthy start: update kept (' + JSON.stringify(good.r).slice(0, 160) + ')');
ok(good.dst === 'NEW-VERSION' && good.prev === 'OLD-VERSION', 'healthy start: new app.asar installed, previous kept as .prev');

const bad = trial('failing', false);
ok(bad.r.ok === false && bad.r.rolledBack === true, 'no healthy start: rolled back (' + JSON.stringify(bad.r).slice(0, 160) + ')');
ok(bad.dst === 'OLD-VERSION', 'no healthy start: the previous app.asar is restored');
ok(bad.prev === 'OLD-VERSION', 'no healthy start: the backup is still there');
ok(/within 8 seconds/.test(bad.r.reason || ''), 'the reason names the configured health wait');

console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
