'use strict';
/**
 * Background jobs: long commands (builds, flashing, downloads, servers) that run while the model keeps working and
 * outlive the answer that started them (not a Duet restart: a job still running then is reported as ended). Each job is a PowerShell process whose output goes to jobs\<id>.log in Duet's
 * data folder; jobs\<id>.json holds its command, pid, start and end. A Toolbox provider (tool "job").
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

class Jobs {
  constructor({ dir }) { this.dir = dir; fs.mkdirSync(dir, { recursive: true }); this.live = new Map(); }
  file(id, ext) { return path.join(this.dir, `${id}.${ext}`); }
  read(id) { try { return JSON.parse(fs.readFileSync(this.file(id, 'json'), 'utf8')); } catch { return null; } }
  save(j) { fs.writeFileSync(this.file(j.id, 'json'), JSON.stringify(j, null, 1)); }
  alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

  start({ command, cwd, name }) {
    if (!String(command || '').trim()) throw new Error('command is required');
    const id = `job-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const log = fs.openSync(this.file(id, 'log'), 'a');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], { cwd: cwd || undefined, windowsHide: true, stdio: ['ignore', log, log] });
    fs.closeSync(log);
    const j = { id, name: String(name || command).slice(0, 80), command: String(command), cwd: cwd || null, pid: child.pid, started: new Date().toISOString(), ended: null, exitCode: null };
    this.save(j);
    this.live.set(id, child);
    child.on('exit', (code) => { const k = this.read(id) || j; k.ended = new Date().toISOString(); k.exitCode = code; this.save(k); this.live.delete(id); });
    child.on('error', (e) => { const k = this.read(id) || j; k.ended = new Date().toISOString(); k.exitCode = -1; k.error = e.message; this.save(k); this.live.delete(id); });
    child.unref();
    return j;
  }

  /** A job's state; a job from before a restart whose process is gone counts as ended (exit code unknown). */
  status(id) {
    const j = this.read(id);
    if (!j) return null;
    if (!j.ended && !this.live.has(id) && !this.alive(j.pid)) { j.ended = new Date().toISOString(); j.exitCode = j.exitCode ?? null; j.lost = true; this.save(j); }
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
        if (act === 'start') { const j = this.start({ command: a.command, cwd: a.cwd || ctx.workspace, name: a.name }); return { output: `Started ${j.id} (pid ${j.pid}). Output: ${this.file(j.id, 'log')}\nCheck it with job status/output/wait.` }; }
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
    'start returns at once with a job id; the job keeps running while you work and after this answer ends. ' +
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
