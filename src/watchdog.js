'use strict';
// Crash restart and run state.
// A small PowerShell watcher, started outside Duet's process tree (WMI, like the self-updater, so it outlives Duet),
// waits for this Duet to exit. A clean quit leaves a marker and the watcher just ends; any other exit (a native
// crash such as 0xc0000374, a hang killed from Task Manager) starts Duet again: at most 3 times in 10 minutes,
// and never while another Duet is already running. Every decision is logged in watchdog.log.
// Run state: whether the model was switched on, and whether the last run ended cleanly, so a restart after a crash
// comes back with the model on (the creator had it on; nothing was switched off on purpose).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCRIPT = String.raw`param([string]$Job)
$j = Get-Content -LiteralPath $Job -Raw | ConvertFrom-Json
function Say($t) { Add-Content -LiteralPath $j.log -Value ((Get-Date -Format s) + "  " + $t) }
# Polling by id works even when Duet runs as Administrator and this watcher does not.
while (Get-Process -Id $j.procId -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 2 }
Start-Sleep -Seconds 3
if (Test-Path -LiteralPath $j.clean) { exit 0 }
# Being installed, updated or uninstalled (the installer leaves this marker next to the exe), or the app is gone:
# never start it again.
$appDir = Split-Path -Parent $j.exe
$stop = if ($appDir) { Join-Path $appDir 'uninstalling' } else { $null }
function Gone { ($stop -and (Test-Path -LiteralPath $stop)) -or -not (Get-Command -Name $j.exe -ErrorAction SilentlyContinue) }
if (Gone) { Say "Duet $($j.procId) ended while being installed or removed; not restarting"; exit 0 }
$running = Get-Process -Name $j.name -ErrorAction SilentlyContinue
if ($running) { Say "Duet $($j.procId) ended without a clean quit; another Duet is running, nothing to do"; exit 0 }
$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$hist = @()
# One restart time per line (Unix seconds).
if (Test-Path -LiteralPath $j.history) { $hist = @(Get-Content -LiteralPath $j.history | Where-Object { $_ -match '^[0-9]+$' } | ForEach-Object { [int64]$_ }) }
$hist = @($hist | Where-Object { $now - $_ -lt 600 })
if ($hist.Count -ge 3) { Say "Duet $($j.procId) ended without a clean quit; restarted 3 times in 10 minutes already, giving up"; exit 0 }
$hist += $now
Set-Content -LiteralPath $j.history -Value $hist
Say "Duet $($j.procId) ended without a clean quit; starting it again"
if (Gone) { exit 0 }
if ($j.args -and $j.args.Count) { Start-Process -FilePath $j.exe -ArgumentList $j.args } else { Start-Process -FilePath $j.exe }
`;

class Watchdog {
  constructor({ dir, exe = process.execPath, args = [], pid = process.pid, launch = null, name = null, script = null }) {
    this.name = name || path.parse(exe).name; // "Duet Matrix": another running copy of this app, never the original Duet
    this.script = script;
    this.dir = dir;
    this.exe = exe;
    this.args = args;
    this.pid = pid;
    this.launch = launch || launchOutside;
    // One marker per run: a Duet starting right after this one (an update restart) can never remove it before this
    // run's watcher has read it.
    this.clean = path.join(dir, `watchdog-clean-${pid}.json`);
    this.stateFile = path.join(dir, 'run-state.json');
    this.log = path.join(dir, 'watchdog.log');
  }

  /** Startup: reads how the last run ended, then marks this run as not (yet) ended cleanly. */
  begin() {
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { /* first run or damaged */ }
    try { fs.rmSync(this.clean, { force: true }); } catch { /* gone */ }
    // Job files and clean markers of earlier runs, once their watchers have had time to read them (a minute).
    try {
      for (const n of fs.readdirSync(this.dir)) {
        if (!/^(duet-watchdog-\d+|watchdog-clean(-\d+)?)\.json$/.test(n) || n.includes(`-${this.pid}.`)) continue;
        const f = path.join(this.dir, n);
        if (Date.now() - fs.statSync(f).mtimeMs > 60e3) fs.rmSync(f, { force: true });
      }
    } catch { /* best effort */ }
    this.state = { armed: false, clean: false, pid: this.pid, started: Date.now() };
    this.save();
    // The last run crashed (no clean quit) while the model was switched on.
    return { crashed: !!prev && prev.clean === false, armed: !!prev?.armed, prevPid: prev?.pid || null };
  }

  setArmed(armed) { if (!this.state) return; if (this.state.armed !== !!armed) { this.state.armed = !!armed; this.save(); } }
  save() { try { fs.writeFileSync(this.stateFile, JSON.stringify(this.state)); } catch { /* best effort */ } }

  /** A deliberate quit (Quit, closing, a self-update restart): the watcher must not start Duet again. */
  markClean() {
    if (this.state) { this.state.clean = true; this.save(); }
    try { fs.writeFileSync(this.clean, JSON.stringify({ pid: this.pid, at: Date.now() })); } catch { /* best effort */ }
  }

  /** Starts the watcher for this process. Returns its process id (0 if it couldn't start). */
  async watch() {
    // The data folder never holds code: the watcher script ships with the app (resources\duet-watchdog.ps1) and runs
    // only when its SHA-256 matches the copy built into this app (app.asar, integrity-checked by Electron's fuses).
    try { fs.rmSync(path.join(this.dir, 'duet-watchdog.ps1'), { force: true }); } catch { /* older Duet left one */ }
    const script = this.script || shippedScript();
    if (!scriptOk(script)) { console.error('crash watchdog: ' + script + ' is missing or changed; not starting it'); return 0; }
    const job = path.join(this.dir, `duet-watchdog-${this.pid}.json`);
    fs.writeFileSync(job, JSON.stringify({ procId: this.pid, name: this.name, exe: this.exe, args: this.args, clean: this.clean, history: path.join(this.dir, 'watchdog-restarts.txt'), log: this.log }, null, 1), 'utf8');
    return this.launch(`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}" -Job "${job}"`);
  }
}

/** Starts a command as a child of the WMI service: outside the job object Duet runs in, so it outlives Duet. */
async function launchOutside(cmd) {
  const { execFile } = require('child_process');
  try {
    const out = (await new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-Command',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd.replace(/'/g, "''")}'; ProcessStartupInformation = (New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }) }; "$($r.ReturnValue) $($r.ProcessId)"`],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }, (err, so) => (err ? reject(err) : resolve(String(so)))))).trim().split(/\s+/);
    if (out[0] === '0' && Number(out[1]) > 0) return Number(out[1]);
  } catch { /* not started */ }
  return 0;
}

const SCRIPT_SHA256 = crypto.createHash('sha256').update(SCRIPT, 'utf8').digest('hex');
/** resources\duet-watchdog.ps1 in the installed app; build/extra/duet-watchdog.ps1 when run from source. */
function shippedScript() {
  const packed = process.resourcesPath ? path.join(process.resourcesPath, 'duet-watchdog.ps1') : null;
  return packed && fs.existsSync(packed) ? packed : path.join(__dirname, '..', 'build', 'extra', 'duet-watchdog.ps1');
}
function scriptOk(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === SCRIPT_SHA256; } catch { return false; }
}

module.exports = { Watchdog, launchOutside, SCRIPT, SCRIPT_SHA256, shippedScript, scriptOk };
