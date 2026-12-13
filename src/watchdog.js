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

const SCRIPT = String.raw`param([string]$Job)
$j = Get-Content -LiteralPath $Job -Raw | ConvertFrom-Json
function Say($t) { Add-Content -LiteralPath $j.log -Value ((Get-Date -Format s) + "  " + $t) }
# Polling by id works even when Duet runs as Administrator and this watcher does not.
while (Get-Process -Id $j.procId -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 2 }
Start-Sleep -Seconds 3
if (Test-Path -LiteralPath $j.clean) { exit 0 }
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
if ($j.args -and $j.args.Count) { Start-Process -FilePath $j.exe -ArgumentList $j.args } else { Start-Process -FilePath $j.exe }
`;

class Watchdog {
  constructor({ dir, exe = process.execPath, args = [], pid = process.pid, launch = null, name = 'Duet' }) {
    this.name = name;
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
    const script = path.join(this.dir, 'duet-watchdog.ps1');
    const job = path.join(this.dir, `duet-watchdog-${this.pid}.json`);
    fs.writeFileSync(script, SCRIPT, 'utf8');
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

module.exports = { Watchdog, launchOutside, SCRIPT };
