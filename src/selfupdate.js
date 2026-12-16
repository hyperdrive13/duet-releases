// Self-update: the head model can change Duet's own source, build it, and apply the build to the installed app.
//   status   → source folder, uncommitted changes, recent commits, installed vs built, last update result
//   build    → syntax-check every file, commit the changes (git), copy to stage, pack app.asar into dist
//   apply    → Duet closes; a small updater swaps in the new app.asar (keeping the old one as app.asar.prev),
//              starts Duet again, and if Duet doesn't come up healthy within 150 s it puts the old one back
//   rollback → the same, with app.asar.prev
// Source layout (the user's build folder): <root>\app (git, the code), <root>\stage, <root>\dist\app.asar,
// <root>\node_modules\@electron\asar.
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vm = require('vm');
const { spawn } = require('child_process');

// Electron's fs treats .asar files as folders; the plain one reads and writes them as files.
let fs;
try { fs = require('original-fs'); } catch { fs = require('fs'); }

let quitApp = () => process.exit(0);
let pending = null; // an update is waiting for the current turn to finish before Duet closes
let idleCheck = null;
let isBusy = () => false; // an answer is being generated (main: running turns)
// The updater waits this long for Duet to close and then ends it by force (selfupdate UPDATER: Wait-Process 300 s).
// Duet always closes by itself before that, so its stores are written and the quit is clean.
const QUIT_BY_MS = 270e3;
/**
 * Duet closes for the update once the turn that asked for it has finished, or at once when no answer is running
 * (an update applied from duetctl or a button), and in any case within QUIT_BY_MS.
 */
function scheduleQuit(now = Date.now) {
  clearTimeout(pending); clearInterval(idleCheck);
  const t0 = now();
  pending = setTimeout(() => quitNow(), QUIT_BY_MS);
  // The first check waits a moment, so the reply to the call that applied the update is delivered first.
  idleCheck = setInterval(() => { if (!safeBusy() || now() - t0 >= QUIT_BY_MS) quitNow(); }, 2000);
  idleCheck.unref?.();
}
function safeBusy() { try { return !!isBusy(); } catch { return false; } }
function quitNow() { clearTimeout(pending); clearInterval(idleCheck); pending = null; idleCheck = null; quitApp(); }
function onTurnDone() {
  if (!pending) return;
  clearTimeout(pending); clearInterval(idleCheck); idleCheck = null;
  pending = setTimeout(() => quitNow(), 1500);
}
let userData = require('./appid').dataDir();
let getSettings = () => ({});
let onBuilt = null;    // (build info) → called after a successful build (the creation registry records it)
let beforeApply = null; // (build info) → called just before the updater starts (the evaluator notes its baseline)
let onLive = null;      // ({ commit, dir }) → main reloads the window from a live overlay once no answer is running
let reviewer = null;    // (messages) → the CPU helper's reply (throws when the helper isn't running)
let heldCommit = null;  // the build the check before installing held (apply again with reviewed=true to go ahead)

function setup({ quit, busy, dataDir, settings, onBeforeApply, onBuild, live, review }) {
  if (live) onLive = live;
  if (review) reviewer = review;
  if (onBuild) onBuilt = onBuild;
  if (quit) quitApp = quit;
  if (busy) isBusy = busy;
  if (dataDir) userData = dataDir;
  if (settings) getSettings = settings;
  if (onBeforeApply) beforeApply = onBeforeApply;
}

function root() {
  const s = getSettings();
  return s.duetSourceDir || path.join(os.homedir(), 'Documents', 'Duet-Matrix-build'); // never the original Duet's Documents\Duet-build
}
const appDir = () => path.join(root(), 'app');
const distAsar = () => path.join(root(), 'dist', 'app.asar');
const buildInfoFile = () => path.join(root(), 'dist', 'build.json');
const resultFile = () => path.join(userData, 'self-update.json');
const markerFile = () => path.join(userData, 'started-ok.json');
const installedAsar = () => path.join(process.resourcesPath || '', 'app.asar');

/** The commit of the installed app: from the package itself, else (older packages) the build whose package is installed. */
function installedCommit() {
  if (process.env.DUET_INSTALLED_COMMIT) return process.env.DUET_INSTALLED_COMMIT;
  try { const j = JSON.parse(require('fs').readFileSync(path.join(require('electron').app.getAppPath(), 'build.json'), 'utf8')); if (j.commit) return j.commit; } catch { /* older package */ }
  try { const b = readJson(buildInfoFile()); if (b && sha(installedAsar()) === b.hash) return b.commit; } catch { /* unknown */ }
  return null;
}

function available() { return fs.existsSync(path.join(appDir(), 'package.json')) && fs.existsSync(path.join(appDir(), 'src')) && require('./playground').isMatrixSource(appDir()); }
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return null; } };

/** Every .js under src must parse (CommonJS modules and renderer scripts alike). */
function syntaxCheck(base = appDir()) {
  const errors = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (d.name !== 'node_modules') walk(p); continue; }
      if (!/\.js$/i.test(d.name)) continue;
      const code = fs.readFileSync(p, 'utf8').replace(/^#!.*/, '');
      try { new vm.Script(`(function (exports, require, module, __filename, __dirname) {${code}\n})`, { filename: p }); } catch (e) {
        const where = (e.stack || '').split('\n')[0];
        errors.push(`${path.relative(base, p)}: ${e.message}${where && where.includes(':') ? ` (${where})` : ''}`);
      }
    }
  };
  walk(path.join(base, 'src'));
  try { JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8')); } catch (e) { errors.push(`package.json: ${e.message}`); }
  // Every <script src> in the window must exist.
  try {
    const html = fs.readFileSync(path.join(base, 'src', 'renderer', 'index.html'), 'utf8');
    for (const m of html.matchAll(/<script src="([^"]+)"/g)) if (!/^https?:/.test(m[1]) && !fs.existsSync(path.join(base, 'src', 'renderer', m[1]))) errors.push(`index.html loads ${m[1]}, which doesn't exist`);
  } catch { /* no index.html: caught by the app itself */ }
  return errors;
}

async function status() {
  if (!available()) return { output: `Duet's source isn't at ${appDir()}. Set duetSourceDir in settings to the build folder that holds app\\ (with git), stage\\ and dist\\.`, exitCode: -1 };
  const lines = [`Source: ${appDir()} (edit files under app\\src, then build).`];
  try { const st = await gitAsync(['status', '--short'], 60000); lines.push(st ? `Uncommitted changes:\n${st}` : 'No uncommitted changes.'); } catch (e) { lines.push(`git status failed: ${e.message}`); }
  try { lines.push(`Recent commits:\n${await gitAsync(['log', '-8', '--format=%h %ad %s', '--date=short'], 60000)}`); } catch { /* no history */ }
  const b = readJson(buildInfoFile());
  let installed = '';
  try { installed = sha(installedAsar()); } catch { /* dev run */ }
  if (b) lines.push(`Last build: ${b.commit} (${b.message || ''}) at ${new Date(b.at).toLocaleString()}; ${installed && installed === b.hash ? 'this is the installed version' : 'NOT installed yet'}.`);
  const r = readJson(resultFile());
  if (r) lines.push(`Last update: ${r.ok ? 'applied and Duet started fine' : `FAILED${r.rolledBack ? ', rolled back to the previous version' : ''}: ${r.reason || ''}`} (${r.commit || ''}, ${r.at || ''}).`);
  lines.push(`Previous version kept for rollback: ${fs.existsSync(installedAsar() + '.prev') ? 'yes' : 'no'}.`);
  const live = readJson(path.join(userData, 'live', 'current.json'));
  if (live) lines.push(`Window running live from ${live.commit} (on top of the installed ${live.base}).`);
  return { output: lines.join('\n') };
}

/**
 * The executable gate: every test/*.js in the source tree runs with Node (one at a time, each with a timeout).
 * A build is made only when all pass; apply refuses a build that has no passing test result.
 */
async function runTests(dir, { timeoutSec = 600 } = {}) {
  const tdir = path.join(dir, 'test');
  if (!fs.existsSync(tdir)) return { ok: true, skipped: 'no test folder', files: [] };
  const files = fs.readdirSync(tdir).filter((f) => f.endsWith('.js')).sort();
  const out = [];
  for (const file of files) {
    const t0 = Date.now();
    const r = await new Promise((resolve) => {
      let text = '', done = false;
      const child = spawn(process.execPath, [path.join(tdir, file)], { cwd: dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
      const add = (d) => { text = (text + d).slice(-4000); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      const timer = setTimeout(() => { if (done) return; done = true; try { child.kill(); } catch { /* gone */ } resolve({ code: -1, text: `${text}\ntimed out after ${timeoutSec} s` }); }, timeoutSec * 1000);
      child.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, text }); });
      child.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, text: e.message }); });
    });
    out.push({ file, ok: r.code === 0, ms: Date.now() - t0, tail: r.text.trim().split('\n').slice(-12).join('\n') });
  }
  return { ok: out.every((f) => f.ok), files: out, at: Date.now() };
}
/** Whether a build may be installed, from its recorded test result. */
function testsGate(info) {
  if (!info?.tests) return { allow: false, why: 'this build has no test result: build again (builds now run the test suites first)' };
  if (!info.tests.ok) return { allow: false, why: `its tests failed: ${(info.tests.files || []).filter((f) => !f.ok).map((f) => f.file).join(', ')}` };
  return { allow: true, why: info.tests.skipped || `${(info.tests.files || []).length} test suites passed` };
}

// One build at a time: two chats building at once would share the stage folder.
let building = null;
function build(opts) {
  if (building) return Promise.resolve({ output: 'Another self-update build is already running; wait for it to finish, then try again.', exitCode: 1 });
  building = buildOnce(opts).finally(() => { building = null; });
  return building;
}
async function buildOnce({ message } = {}) {
  if (!available()) return status();
  try { if ((await gitAsync(['rev-parse', '--abbrev-ref', 'HEAD'])) !== require('./playground').BRANCH) return { output: 'Build stopped: the source is not on the self-edit branch. Use duet_self_update prepare.', exitCode: 1 }; } catch (e) { return { output: 'git failed: ' + e.message, exitCode: 1 }; }
  const errors = syntaxCheck();
  if (errors.length) return { output: `Build stopped: fix these first.\n${errors.join('\n')}`, exitCode: 1 };
  // Executable gate: the test suites must pass before anything is committed or packed.
  const tests = await runTests(appDir());
  if (!tests.ok) return { output: `Build stopped: these test suites fail. Fix the code (not the tests), then build again.\n${tests.files.filter((f) => !f.ok).map((f) => `--- ${f.file}\n${f.tail}`).join('\n')}`, exitCode: 1 };
  let commit, impact = '';
  try {
    await gitAsync(['add', '-A']);
    // What this build changes, and what that reaches (the living blueprint).
    try {
      const files = (await gitAsync(['diff', '--cached', '--name-only'])).split('\n').map((s) => s.trim()).filter((f) => /^(src|test)\/.*\.js$/.test(f));
      if (files.length) {
        const { Blueprint } = require('./blueprint');
        const bp = new Blueprint({ root: appDir(), cacheFile: path.join(root(), 'blueprint.json') });
        bp.index();
        impact = bp.impactText(files);
      }
    } catch { /* report only */ }
    const changed = await gitAsync(['status', '--porcelain']);
    if (changed) await gitAsync(['-c', 'user.name=Duet head model', '-c', 'user.email=local@duet', 'commit', '-q', '-m', String(message || 'Update from the head model').slice(0, 300)]);
    commit = await gitAsync(['rev-parse', '--short', 'HEAD']);
  } catch (e) { return { output: `git failed: ${e.message}`, exitCode: 1 }; }
  const stage = path.join(root(), 'stage');
  // Asynchronous: the synchronous copy (node_modules included) froze Duet for the whole build.
  try {
    await fs.promises.rm(stage, { recursive: true, force: true });
    await fs.promises.cp(appDir(), stage, { recursive: true, filter: (src) => !/[\\/]\.git([\\/]|$)/.test(src) && !/^[\\/]?(android|\.github)([\\/]|$)/.test(src.slice(appDir().length)) }); // the phone app and CI are not part of Duet
  } catch (e) { return { output: `Copying the source to ${stage} failed: ${e.message}. Close anything using that folder (an Explorer window, a terminal) and build again.`, exitCode: 1 }; }
  // The package says which commit it is, so a running Duet knows exactly what is installed (live updates build on it).
  try { fs.writeFileSync(path.join(stage, 'build.json'), JSON.stringify({ commit, at: Date.now() })); } catch { /* optional */ }
  // @electron/asar 4 is an ES module.
  const asarJs = [root(), appDir()].map((d) => path.join(d, 'node_modules', '@electron', 'asar', 'lib', 'asar.js')).find((p) => fs.existsSync(p)) || path.join(root(), 'node_modules', '@electron', 'asar', 'lib', 'asar.js');
  const asar = await import(require('url').pathToFileURL(asarJs).href);
  fs.mkdirSync(path.dirname(distAsar()), { recursive: true });
  await asar.createPackageWithOptions(stage, distAsar(), { unpackDir: 'node_modules/node-pty' });
  const hash = sha(distAsar());
  const info = { commit, hash, at: Date.now(), message: String(message || ''), impact, tests: { ok: tests.ok, skipped: tests.skipped, files: tests.files.map(({ file, ok, ms }) => ({ file, ok, ms })) } };
  fs.writeFileSync(buildInfoFile(), JSON.stringify(info, null, 1));
  try { onBuilt?.(info); } catch (e) { console.error('on-build hook failed', e.message); }
  return { output: `Built ${commit} → ${distAsar()} (${Math.round(fs.statSync(distAsar()).size / 1024)} KB). All files passed the syntax check; ${testsGate(info).why}.${impact ? `\n${impact}\n` : ' '}Call duet_self_update with action "apply" to install it (the helper model reviews the change first; a change to the window only applies live, anything else restarts Duet).` };
}

// The updater runs outside Duet's process tree (started through WMI) so nothing that closes Duet can stop it halfway.
// It reads everything from a job file (no quoting problems), and logs every error from its first line.
const UPDATER = String.raw`param([string]$Job)
$ErrorActionPreference = 'Continue'
$j = Get-Content -LiteralPath $Job -Raw -Encoding UTF8 | ConvertFrom-Json
$Log = $j.log; $Result = $j.result; $Src = $j.src; $Dst = $j.dst; $Marker = $j.marker; $Exe = $j.exe; $Commit = $j.commit; $ProcId = [int]$j.procId
$DuetArgs = @($j.args | ForEach-Object { $_ })
$Health = 150; if ($j.healthSec) { $Health = [int]$j.healthSec }
try { Start-Transcript -LiteralPath "$Log.transcript.txt" -Force | Out-Null } catch {}
function Say($t) { try { [IO.File]::AppendAllText($Log, ("{0}  {1}" -f (Get-Date -Format s), $t) + [Environment]::NewLine) } catch {} }
trap { Say "error: $_"; continue }
function Done($ok, $rolled, $reason) { $o = [ordered]@{ ok = $ok; rolledBack = $rolled; reason = $reason; commit = $Commit; at = (Get-Date -Format s) }; [IO.File]::WriteAllText($Result, ($o | ConvertTo-Json)) }
function Put($from) {
  for ($i = 0; $i -lt 20; $i++) {
    try {
      Copy-Item -LiteralPath $from -Destination $Dst -Force -ErrorAction Stop
      if (Test-Path -LiteralPath "$from.unpacked") { New-Item -ItemType Directory -Force -Path "$Dst.unpacked" | Out-Null; Copy-Item -Path "$from.unpacked\*" -Destination "$Dst.unpacked" -Recurse -Force -ErrorAction Stop }
      return $true
    } catch { Say "copy attempt $($i + 1) failed: $_"; Start-Sleep -Milliseconds 750 }
  }
  return $false
}
function StartDuet {
  $q = @($DuetArgs | ForEach-Object { if ("$_" -match '[\s"]') { '"' + ("$_" -replace '"', '\"') + '"' } else { "$_" } })
  try { if ($q.Count) { Start-Process -FilePath $Exe -ArgumentList ($q -join ' ') -WorkingDirectory (Split-Path $Exe) } else { Start-Process -FilePath $Exe -WorkingDirectory (Split-Path $Exe) }; Say "started $Exe $($q -join ' ')" } catch { Say "could not start Duet: $_" }
}
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Say "update $($Commit): waiting for Duet ($ProcId) to close (updater pid $PID, admin $admin)"
try { Wait-Process -Id $ProcId -Timeout 300 -ErrorAction Stop } catch {}
Start-Sleep -Seconds 2
Get-Process -Name Duet -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
if ($Src -ne "$Dst.prev") {
  try { Copy-Item -LiteralPath $Dst -Destination "$Dst.prev" -Force -ErrorAction Stop } catch { Say "could not back up the current version: $_"; Done $false $false "could not back up the current version (admin rights: $admin)"; StartDuet; exit 1 }
  if (Test-Path -LiteralPath "$Dst.unpacked") { Remove-Item -LiteralPath "$Dst.prev.unpacked" -Recurse -Force -ErrorAction SilentlyContinue; Copy-Item -LiteralPath "$Dst.unpacked" -Destination "$Dst.prev.unpacked" -Recurse -Force }
}
if (-not (Put $Src)) { Say "could not replace app.asar"; Done $false $false "app.asar could not be replaced (admin rights: $admin)"; StartDuet; exit 1 }
Say "installed $Src"
Remove-Item -LiteralPath $Marker -Force -ErrorAction SilentlyContinue
$t0 = Get-Date
StartDuet
Say "waiting for the new version to report healthy"
for ($i = 0; $i -lt $Health; $i++) { Start-Sleep -Seconds 1; if ((Test-Path -LiteralPath $Marker) -and ((Get-Item -LiteralPath $Marker).LastWriteTime -gt $t0)) { Say "healthy"; Done $true $false ""; exit 0 } }
Say "no healthy start in $Health s: rolling back"
Get-Process -Name Duet -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
if ($Src -ne "$Dst.prev" -and (Test-Path -LiteralPath "$Dst.prev")) { [void](Put "$Dst.prev") }
StartDuet
Done $false $true "the new version did not start within $Health seconds"
`;

const logFile = () => path.join(userData, 'self-update.log');

/**
 * No console window, ever (Jay's rule). Rules this file follows, checked by test/nowindowtest.js:
 * - every spawn/execFile has windowsHide: true, and never detached: true (Node ignores windowsHide with detached);
 * - PowerShell runs with -NoProfile -NonInteractive and no -WindowStyle Hidden (that flag still flashes a window);
 * - WMI Win32_Process.Create gets a Win32_ProcessStartup with ShowWindow = 0 (SW_HIDE), or the console shows;
 * - no scheduled tasks and no "start" through cmd.exe: both always open a console.
 */
const updaterCommand = (file, job) => `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${file}" -Job "${job}"`;
/** PowerShell that starts commandLine through WMI with its window hidden and prints "<ReturnValue> <ProcessId>". */
const wmiCreateScript = (commandLine) =>
  `$si = New-CimInstance -Namespace root/cimv2 -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; ` +
  `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${String(commandLine).replace(/'/g, "''")}'; ProcessStartupInformation = $si }; ` +
  '"$($r.ReturnValue) $($r.ProcessId)"';

/** Writes the job and starts the updater outside Duet's process tree. Returns its process id (0 if it couldn't start). */
async function launchUpdater(src, commit) {
  const file = path.join(userData, 'duet-updater.ps1');
  const job = path.join(userData, 'duet-updater.json');
  fs.writeFileSync(file, UPDATER, 'utf8');
  fs.writeFileSync(job, JSON.stringify({
    procId: process.pid, src, dst: installedAsar(), marker: markerFile(), exe: process.execPath, commit,
    args: process.argv.slice(1).filter((a) => !/^--(inspect|squirrel)/.test(a)), log: logFile(), result: resultFile(),
  }, null, 1), 'utf8');
  try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(0, 19)}  Duet ${process.pid} is launching the updater for ${commit}\n`); } catch { /* log only */ }
  const cmd = updaterCommand(file, job);
  // WMI starts it as a child of the WMI service: outside the job object Duet runs in, so it outlives Duet.
  try {
    const out = (await new Promise((resolve, reject) => require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      wmiCreateScript(cmd)],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }, (err, so) => (err ? reject(err) : resolve(String(so)))))).trim().split(/\s+/);
    if (out[0] === '0' && Number(out[1]) > 0) return Number(out[1]);
  } catch { /* fall back below */ }
  // Fallback only. Not detached: Node ignores windowsHide for detached children and a console would open.
  // The cost: this child may be closed with Duet's process tree, so the WMI path above is the real one.
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Job', job], { stdio: 'ignore', windowsHide: true });
  child.unref();
  return child.pid || 0;
}

let updaterPid = 0;
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The updater must still be waiting for Duet to close; a script that fails to start would otherwise go unnoticed. */
async function updaterAlive(pid, ms = 3000) {
  await new Promise((r) => setTimeout(r, ms));
  return pid > 0 && pidAlive(pid);
}

async function apply({ reviewed } = {}) {
  const packaged = require('electron').app.isPackaged;
  if (!packaged && !process.env.DUET_INSTALLED_COMMIT) return { output: 'This Duet is running from source (not installed), so there is nothing to replace.', exitCode: -1 };
  const b = readJson(buildInfoFile());
  if (!b || !fs.existsSync(distAsar())) return { output: 'No build yet: call duet_self_update with action "build" first.', exitCode: -1 };
  if (sha(distAsar()) !== b.hash) return { output: 'dist\\app.asar changed since the last build: build again.', exitCode: -1 };
  const tg = testsGate(b);
  if (!tg.allow) return { output: `Not applied: ${tg.why}.`, exitCode: -1 };
  try { if ((await gitAsync(['rev-parse', '--short', 'HEAD'])) !== b.commit || (await gitAsync(['status', '--porcelain']))) return { output: 'The source has changed since the last build: build again so what you apply is what you changed.', exitCode: -1 }; } catch { /* git missing: the hash check is enough */ }
  // What changed since the installed version decides how it installs: the window alone applies live.
  const lu = require('./liveupdate');
  const base = installedCommit();
  let cls = { kind: 'restart', live: [], engine: [], ignored: [] };
  if (base) { try { cls = lu.classify((await gitAsync(['diff', '--name-only', base, b.commit])).split('\n')); } catch { /* base not in this history: full install */ } }
  if (cls.kind === 'none') return { output: `Nothing Duet runs has changed since the installed ${base} (only ${cls.ignored.length ? cls.ignored.slice(0, 6).join(', ') : 'history'}), so there is nothing to install.` };
  // Checks before installing. The build already compiled every file and ran the tests. The fixed scan (deleting user
  // data, a secret in the code) holds the update; the CPU helper also reads the change and its points come along as
  // notes for the main model (a 4B model guesses too often to block on its own).
  const s = getSettings();
  let diff = '';
  try { diff = await gitAsync(['diff', base || `${b.commit}~1`, b.commit, '--', 'src', 'package.json'], 60000); } catch { /* nothing to read */ }
  const stamp = () => new Date().toISOString().slice(0, 19);
  const danger = lu.scanDiff(diff);
  try { fs.appendFileSync(logFile(), `${stamp()}  check ${b.commit}: ${danger.length ? `${danger.length} problem(s)` : 'clean'}\n`); } catch { /* log only */ }
  if (danger.length && !(reviewed && heldCommit === b.commit)) {
    heldCommit = b.commit;
    return { output: `Held: the check before installing ${b.commit} found:\n${danger.join('\n')}\n\nFix these (edit, build, apply). Only if the user asked for exactly this, apply again with reviewed=true.`, exitCode: 1 };
  }
  heldCommit = null;
  let notes = '';
  if (s.updateHelperReview !== false && reviewer) {
    const rv = await lu.reviewChange({ diff, files: [...cls.live, ...cls.engine], ask: reviewer });
    try { fs.appendFileSync(logFile(), `${stamp()}  helper review ${b.commit}: ${rv.ok ? (rv.skipped || 'OK') : `${rv.points.length} note(s): ${rv.points.join(' | ').slice(0, 400)}`}\n`); } catch { /* log only */ }
    notes = rv.ok ? (rv.skipped ? `\nHelper review: skipped (${rv.skipped}).` : '\nHelper review: OK.') : `\nThe CPU helper's notes (check them; fix real ones with another build):\n${rv.points.join('\n')}`;
  }
  if (cls.kind === 'live' && s.updateLive !== false && onLive) {
    let dir;
    try { ({ dir } = lu.stageOverlay({ dataDir: userData, stageDir: path.join(root(), 'stage'), appPath: require('electron').app.getAppPath(), commit: b.commit, base })); } catch (e) { return { output: `The live update could not be prepared: ${e.message}. Nothing changed.`, exitCode: 1 }; }
    try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(0, 19)}  live ${b.commit} on ${base}: ${cls.live.join(', ')}\n`); } catch { /* log only */ }
    onLive({ commit: b.commit, dir });
    return { output: `Applying ${b.commit} live: only the window changed (${cls.live.join(', ')}). The window reloads from it as soon as no answer is running (after this reply); Duet does not restart and the models stay on. If the new window doesn't load, the previous one comes back by itself.${notes}` };
  }
  if (!packaged) return { output: 'This change needs a restart, and this Duet runs from source.', exitCode: -1 };
  // A second apply in the same answer replaces the first (one updater, the newest build).
  if (updaterPid && pidAlive(updaterPid)) { try { process.kill(updaterPid); } catch { /* gone */ } }
  try { beforeApply?.(b); } catch (e) { console.error('before-apply hook failed', e.message); }
  updaterPid = await launchUpdater(distAsar(), b.commit);
  if (!(await updaterAlive(updaterPid))) { updaterPid = 0; return { output: `The updater stopped straight away, so nothing will be installed. Duet keeps running; see ${logFile()} (and .transcript.txt next to it) and tell the user.`, exitCode: 1 }; }
  scheduleQuit();
  return { output: `Applying ${b.commit}: when you finish this reply Duet closes, the new version is installed and Duet starts again. If it doesn't come up healthy within 150 s the previous version is restored automatically. After the restart, call duet_self_update with action "status" to see the result.${notes}` };
}

async function rollback() {
  if (!require('electron').app.isPackaged) return { output: 'This Duet is running from source, so there is nothing to roll back.', exitCode: -1 };
  const prev = installedAsar() + '.prev';
  if (!fs.existsSync(prev)) return { output: 'There is no previous version to go back to.', exitCode: -1 };
  await launchUpdater(prev, 'rollback');
  scheduleQuit();
  return { output: 'Rolling back to the previous version: when you finish this reply Duet closes and starts again.' };
}

/** main reports how a live update went: { ok, commit, reason, rolledBack }. */
function liveResult({ ok, commit, reason = '', rolledBack = false }) {
  try { fs.writeFileSync(resultFile(), JSON.stringify({ ok: !!ok, live: true, rolledBack, reason, commit, at: new Date().toISOString().slice(0, 19) })); } catch { /* best effort */ }
  try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(0, 19)}  live ${commit}: ${ok ? 'window reloaded fine' : `failed (${reason})${rolledBack ? ', previous window restored' : ''}`}\n`); } catch { /* log only */ }
}

/** Duet calls this once its window has loaded: the updater waits for it before calling an update healthy. */
function markHealthy(version) {
  try { fs.writeFileSync(markerFile(), JSON.stringify({ at: new Date().toISOString(), version })); } catch { /* best-effort */ }
}

const TOOL_DEF = {
  name: 'duet_self_update',
  description: 'Change Duet itself, down to its source code (you are allowed to; the owner chose this). Every change goes through the playground first: ' +
    '"prepare" sets it up once (a git clone of Duet Matrix on branch self-edit plus a playground worktree; "status" shows both folders). Edit files only in the playground folder (edit_file), experiment there freely. ' +
    '"playground_test" runs the full test suite in the playground (fix the code, never the tests). "playground_live" starts the changed app hidden with throwaway data (never the user\'s) and checks that it starts, the chat works, engine switching works and no console window appears. ' +
    '"promote" is allowed only when both passed for exactly the current playground files: it commits, builds (runs the suite again) and installs the change (rolls back by itself if Duet does not start) and logs it. ' +
    '"undo" reverts the last promoted change (also one click in Matrix -> Self-update). "playground_reset" throws the playground changes away. "rollback" restores the previous installed version. "log" lists the change log.',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['status', 'prepare', 'playground_test', 'playground_live', 'playground_reset', 'promote', 'undo', 'log', 'rollback'] },
    message: { type: 'string', description: 'For promote: a one-line description of the change (the git commit message and change log entry)' },
  }, required: ['action'] },
};

async function run(args = {}) {
  const pg = require('./playground');
  try {
    switch (args.action) {
      case 'prepare': return await pg.prepare();
      case 'playground_test': return await pg.test();
      case 'playground_live': return await pg.live();
      case 'playground_reset': return await pg.reset();
      case 'promote': return await pg.promote({ message: args.message });
      case 'undo': return await pg.undo();
      case 'log': { const l = pg.changeLog(); return { output: l.entries.map((e) => e.commit.slice(0, 7) + ' ' + e.status + ' ' + e.at.slice(0, 16) + ' ' + e.message).join('\n') || 'No self-edits yet.' }; }
      case 'rollback': return await rollback();
      // build and apply run only inside promote/undo now (the playground gate comes first).
      case 'build': case 'apply': return { output: 'build and apply run only through the playground now: playground_test, playground_live, then promote.', exitCode: 1 };
      default: { const a = await status(); const b = await pg.status(); return { output: b.output + '\n\n' + a.output, exitCode: 0 }; }
    }
  } catch (e) {
    return { output: 'duet_self_update ' + (args.action || '') + ' failed: ' + e.message, exitCode: 1 };
  }
}

const SKILL = `---
name: updating-duet
description: How to change Duet itself (new features, fixes, settings, UI, down to its source code) safely: playground first, then promote.
---

# Updating Duet

You may change Duet itself, down to its source code; the owner chose this. Settings: duet_evolve tune (any of your own settings except secrets, permissions, network exposure and pushing). Code: duet_self_update, always through the playground.

1. **Set up once:** duet_self_update prepare, then status. It shows the playground folder (edit here) and the self-edit repo (built and installed; never edit it directly).
2. **Look first.** Read the files you will change in the playground. main.js is the main process, orchestrator.js runs turns and your prompts, local.js runs you and your tools, renderer\\ is the window, store.js holds settings defaults.
3. **Change only what the task needs** in the playground's src\\, with edit_file (write_file only for new files). Never PowerShell Set-Content/-replace on source. Experiment as much as you like there: it is a separate copy.
4. **Test:** duet_self_update playground_test (the full suite). Fix the code, never the tests, and test again.
5. **Live check:** duet_self_update playground_live. The changed app starts hidden with throwaway data and is checked (starts, chat, engine switch, no console window). Fix and repeat until it passes.
6. **Promote:** tell the user what will change, then duet_self_update promote with a one-line message. It commits, builds, installs (Duet restarts or the window reloads; it rolls back by itself if the new version won't start) and logs it.
7. **Undo:** duet_self_update undo (or the Undo button in Matrix -> Self-update). playground_reset throws away unpromoted changes.

Never touch secrets, keys, the user's data folders or other repos. Failures stay in the playground; they never reach the running Duet.
`;

function installSkill(brainDir) {
  try {
    const file = path.join(brainDir, 'skills', 'updating-duet', 'SKILL.md');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === SKILL) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SKILL, 'utf8');
  } catch { /* next start */ }
}

/** The last update's result from the updater: { ok, rolledBack, reason, commit, at }. */
const readResult = () => readJson(resultFile());

// ---- auto-push: healthy self-updates go to the user's GitHub fork ----
const gitAsync = (args, timeout = 120000) => new Promise((resolve, reject) => {
  require('child_process').execFile('git', ['-C', appDir(), ...args], { encoding: 'utf8', windowsHide: true, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().slice(0, 600))) : resolve(String(stdout).trim())));
});
const pushLog = (line) => { try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(0, 19)}  push: ${line}\n`); } catch { /* log only */ } };

/** Added lines in commits about to be pushed that look like a secret or something personal (the repo may be public). */
function leaks(diff) {
  const s = getSettings();
  const found = [];
  const pats = [/sk-[A-Za-z0-9_-]{20,}/, /\bhf_[A-Za-z0-9]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /\bxai-[A-Za-z0-9]{20,}/, /AIza[0-9A-Za-z_-]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
  const values = [s.hfToken].filter((v) => typeof v === 'string' && v.length >= 12);
  let user = ''; try { user = os.userInfo().username; } catch { /* unknown */ }
  for (const line of diff.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (pats.some((p) => p.test(line))) found.push('a key or token');
    if (values.some((v) => line.includes(v))) found.push('one of your saved tokens');
    if (user.length >= 3 && new RegExp(`[\\\\/]+Users[\\\\/]+${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(line)) found.push(`your Windows user folder (${user})`);
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i.test(line) && !/noreply|@local\b|@duet\b|example\.(com|org)/i.test(line)) found.push('an email address');
  }
  return [...new Set(found)];
}

/**
 * Pushes the last healthy self-update to the fork (settings: selfUpdatePush, selfUpdateRemote, selfUpdateBranch).
 * Only commits that were installed and came up healthy are pushed, and never ones that add a secret or personal data.
 * Returns { pushed, commit } | { skipped } | { blocked, leaks } | { error }.
 */
async function autoPush() {
  const s = getSettings();
  if (s.selfUpdatePush === false) return { skipped: 'auto-push is off' };
  if (!available()) return { skipped: 'no source folder' };
  const remote = s.selfUpdateRemote || 'origin';
  const branch = s.selfUpdateBranch || 'main';
  try { await gitAsync(['remote', 'get-url', remote]); } catch { return { skipped: `no "${remote}" remote` }; }
  const r = readResult();
  if (!r || !r.ok || !r.commit) return { skipped: 'no healthy self-update to push' };
  let commit;
  try { commit = await gitAsync(['rev-parse', '--verify', `${r.commit}^{commit}`]); } catch { return { skipped: `commit ${r.commit} not in the source` }; }
  try {
    await gitAsync(['fetch', '-q', remote, branch]);
    const ahead = Number(await gitAsync(['rev-list', '--count', `${remote}/${branch}..${commit}`]));
    if (!ahead) return { skipped: 'already pushed' };
    // Only fast-forwards: never rewrite what is on GitHub.
    try { await gitAsync(['merge-base', '--is-ancestor', `${remote}/${branch}`, commit]); } catch { pushLog(`${commit.slice(0, 7)} does not build on ${remote}/${branch}; not pushed`); return { error: `${remote}/${branch} has commits this source doesn't have` }; }
    const found = leaks(await gitAsync(['diff', `${remote}/${branch}`, commit, '--', '.', ':(exclude)node_modules']));
    if (found.length) { pushLog(`${commit.slice(0, 7)} blocked: adds ${found.join(', ')}`); return { blocked: true, commit: commit.slice(0, 7), leaks: found }; }
    await gitAsync(['push', '-q', remote, `${commit}:refs/heads/${branch}`], 300000);
    pushLog(`pushed ${commit.slice(0, 7)} (${ahead} commit${ahead > 1 ? 's' : ''}) to ${remote}/${branch}`);
    return { pushed: true, commit: commit.slice(0, 7), count: ahead };
  } catch (e) {
    pushLog(`failed: ${e.message}`);
    return { error: e.message };
  }
}

module.exports = { build, apply, rollback, installedCommit, liveResult, setup, run, onTurnDone, scheduleQuit, TOOL_DEF, markHealthy, installSkill, available, appDir, syntaxCheck, status, readResult, autoPush, leaks, runTests, testsGate,
  UPDATER, updaterCommand, wmiCreateScript };
