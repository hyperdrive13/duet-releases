'use strict';
/**
 * Background jobs: long commands (builds, flashing, downloads, servers) that run while the model keeps working and
 * outlive the answer that started them, and Duet itself: each job is a PowerShell script (jobs\<id>.ps1) started
 * through WMI, outside the Windows job object Duet runs in, so a Duet restart does not kill it. The script appends
 * its output to jobs\<id>.log and writes its exit code to jobs\<id>.exit when it ends, so a job that finished
 * while Duet was closed still reports its real exit code. jobs\<id>.json holds its command, pid, start and end.
 * A Toolbox provider (tool "job").
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const nl = '\r\n';

const psq = (x) => `'${String(x).replace(/'/g, "''")}'`;

/** Starts a command line outside Duet's job object (WMI); falls back to a plain detached process. Resolves to its pid.
 * ShowWindow = 0 (SW_HIDE): WMI gives the new PowerShell a visible console otherwise, and -WindowStyle Hidden only
 * hides it after it has flashed on screen. */
function launchDetached(cmdLine, fallbackArgs) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command',
      `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psq(cmdLine)}; ProcessStartupInformation = $si }; "$($r.ReturnValue) $($r.ProcessId)"`],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }, (err, so) => {
      const out = String(so || '').trim().split(/\s+/);
      if (!err && out[0] === '0' && Number(out[1]) > 0) return resolve({ pid: Number(out[1]), detached: true });
      // Not detached: Windows ignores windowsHide for a detached process and would show a console. (WMI above is the
      // normal path and outlives Duet; this fallback ends with Duet.)
      const child = spawn('powershell.exe', fallbackArgs, { stdio: 'ignore', windowsHide: true });
      child.on('error', () => {});
      child.unref();
      resolve({ pid: child.pid || 0, detached: false });
    });
  });
}

class Jobs {
  constructor({ dir, launch = launchDetached }) { this.dir = dir; this.launch = launch; fs.mkdirSync(dir, { recursive: true }); this.live = new Map(); }
  file(id, ext) { return path.join(this.dir, `${id}.${ext}`); }
  read(id) { try { return JSON.parse(fs.readFileSync(this.file(id, 'json'), 'utf8')); } catch { return null; } }
  save(j) { fs.writeFileSync(this.file(j.id, 'json'), JSON.stringify(j, null, 1)); }
  alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

  /** The script a job runs: its command, output appended to the log as it comes, the exit code written at the end. */
  script(id, cwd, sha256 = null) {
    return [
      "$ErrorActionPreference = 'Continue'",
      // Runs the command only if it is still exactly what Duet wrote (the jobs folder is data, not trusted code).
      sha256 ? `if ((Get-FileHash -LiteralPath ${psq(this.file(id, 'cmd.ps1'))} -Algorithm SHA256).Hash -ne '${sha256}') { [IO.File]::WriteAllText(${psq(this.file(id, 'log'))}, 'The job command changed after Duet wrote it; not running it.'); [IO.File]::WriteAllText(${psq(this.file(id, 'exit'))}, '1'); exit 1 }` : '',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      cwd ? `Set-Location -LiteralPath ${psq(cwd)}` : '',
      '$code = 0',
      'try {',
      // The command is its own script, so an exit in it ends only that script and sets $LASTEXITCODE.
      `  & ${psq(this.file(id, 'cmd.ps1'))} *>&1 | ForEach-Object { [IO.File]::AppendAllText(${psq(this.file(id, 'log'))}, ($_ | Out-String)) }`,
      '  if ($LASTEXITCODE) { $code = $LASTEXITCODE } elseif (-not $?) { $code = 1 }',
      `} catch { [IO.File]::AppendAllText(${psq(this.file(id, 'log'))}, ($_ | Out-String)); $code = 1 }`,
      `[IO.File]::WriteAllText(${psq(this.file(id, 'exit'))}, [string]$code)`,
      'exit $code',
    ].filter(Boolean).join(nl);
  }

  async start({ command, cwd, name }) {
    if (!String(command || '').trim()) throw new Error('command is required');
    const id = `job-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    fs.writeFileSync(this.file(id, 'log'), '');
    // A BOM so Windows PowerShell reads the script as UTF-8 (commands may hold non-ASCII paths).
    fs.writeFileSync(this.file(id, 'cmd.ps1'), '\uFEFF' + String(command), 'utf8');
    const sha = require('crypto').createHash('sha256').update(fs.readFileSync(this.file(id, 'cmd.ps1'))).digest('hex').toUpperCase();
    fs.writeFileSync(this.file(id, 'ps1'), '\uFEFF' + this.script(id, cwd, sha), 'utf8');
    const ps1 = this.file(id, 'ps1');
    const { pid, detached } = await this.launch(
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${ps1}"`,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps1]);
    const j = { id, name: String(name || command).slice(0, 80), command: String(command), cwd: cwd || null, pid, detached, started: new Date().toISOString(), ended: null, exitCode: null };
    if (!pid) { j.ended = j.started; j.exitCode = -1; j.error = 'could not start PowerShell'; }
    this.save(j);
    return j;
  }

  /** The exit code the job's script recorded, or null while it has none. */
  exitOf(id) {
    try { const t = fs.readFileSync(this.file(id, 'exit'), 'utf8').replace(/^\uFEFF/, '').trim(); return t === '' ? null : Number(t); } catch { return null; }
  }

  /** A job's state, also across Duet restarts: its recorded exit code, else running while its process lives, else lost. */
  status(id) {
    const j = this.read(id);
    if (!j) return null;
    if (!j.ended) {
      const code = this.exitOf(id);
      if (code != null) { j.ended = new Date().toISOString(); j.exitCode = code; this.save(j); }
      else if (!this.alive(j.pid)) {
        // Gone without an exit file: killed, or it ended in the instant before writing it (check once more).
        const again = this.exitOf(id);
        j.ended = new Date().toISOString(); j.exitCode = again; if (again == null) j.lost = true; this.save(j);
      }
    }
    return { ...j, running: !j.ended };
  }
  list() {
    let ids = [];
    try { ids = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch { /* none */ }
    return ids.map((id) => this.status(id)).filter(Boolean).sort((a, b) => b.started.localeCompare(a.started)).slice(0, 30);
  }
  output(id, lines = 80) {
    let t = '';
    try { t = fs.readFileSync(this.file(id, 'log'), 'utf8'); } catch { return ''; }
    const all = t.split(/\r?\n/);
    return all.slice(-Math.max(1, Math.min(2000, Number(lines) || 80))).join('\n');
  }
  stop(id) {
    const j = this.status(id);
    if (!j) return null;
    if (j.running) spawnSync('taskkill', ['/PID', String(j.pid), '/T', '/F'], { windowsHide: true });
    const k = this.read(id);
    if (!k) return { ...j, running: false, ended: j.ended || new Date().toISOString(), stopped: true, gone: true }; // record deleted meanwhile
    k.ended = k.ended || new Date().toISOString(); k.stopped = true; this.save(k);
    return this.status(id);
  }
  async wait(id, timeoutSec = 600, signal) {
    const until = Date.now() + Math.max(1, Number(timeoutSec) || 600) * 1000;
    for (;;) {
      const j = this.status(id);
      if (!j || !j.running || Date.now() > until || signal?.aborted) return j;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  provider() {
    const line = (j) => `${j.id} · ${j.running ? 'running' : j.stopped ? 'stopped' : j.lost ? 'ended (exit unknown)' : `exit ${j.exitCode}`} · ${j.name} · started ${j.started.slice(11, 19)}${j.ended ? `, ended ${j.ended.slice(11, 19)}` : ''}`;
    return {
      id: 'jobs',
      defs: () => [JOB_DEF],
      run: async (_n, a, ctx = {}) => {
        const act = a.action || 'list';
        if (act === 'start') { const j = await this.start({ command: a.command, cwd: a.cwd || ctx.workspace, name: a.name }); return { output: `Started ${j.id} (pid ${j.pid}${j.detached ? ', keeps running if Duet restarts' : ''}). Output: ${this.file(j.id, 'log')}\nCheck it with job status/output/wait.` }; }
        if (act === 'list') { const l = this.list(); return { output: l.length ? l.map(line).join('\n') : 'No jobs.' }; }
        const j = this.status(a.id);
        if (!j) return { output: `No job ${a.id}. Use job list.`, exitCode: -1 };
        if (act === 'status') return { output: line(j) };
        if (act === 'output') return { output: `${line(j)}\n--- last ${a.lines || 80} lines ---\n${this.output(a.id, a.lines)}` };
        if (act === 'stop') return { output: line(this.stop(a.id)) };
        if (act === 'wait') {
          const k = await this.wait(a.id, a.timeout_sec, ctx.signal);
          if (!k) return { output: `Job ${a.id} is gone: its record was removed while waiting. Use job list.`, exitCode: -1 };
          return { output: `${line(k)}\n--- last ${a.lines || 60} lines ---\n${this.output(a.id, a.lines || 60)}`, exitCode: k.running ? undefined : k.exitCode ?? undefined }; }
        return { output: `Unknown action ${act}: use start, list, status, output, wait or stop.`, exitCode: -1 };
      },
    };
  }
}

const JOB_DEF = {
  name: 'job',
  description: 'Run long things in the background: builds, compiles, flashing firmware, installs, downloads, servers, watchers. ' +
    'start returns at once with a job id; the job keeps running while you work, after this answer ends and across a Duet restart (its exit code is kept). ' +
    'status / output (last lines of its log) / wait (until it ends or timeout_sec, default 600) / stop / list.',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['start', 'list', 'status', 'output', 'wait', 'stop'] },
    command: { type: 'string', description: 'start: the PowerShell command or script' },
    cwd: { type: 'string', description: 'start: working directory (default: the workspace)' },
    name: { type: 'string', description: 'start: a short label' },
    id: { type: 'string', description: 'the job id (status, output, wait, stop)' },
    lines: { type: 'number', description: 'output/wait: how many log lines (default 80)' },
    timeout_sec: { type: 'number', description: 'wait: longest to wait (default 600)' },
  }, required: ['action'] },
};

module.exports = { Jobs, JOB_DEF };
