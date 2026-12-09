'use strict';
// The CPU helper: a small model of the same family (Matrix → Resources → helperModel) that runs on the processor
// next to the main model and takes light background work (chat titles, summaries, reflection, memory passes), so
// the main model's slots stay free for the creator. It starts when the main model is switched on and stops when it
// is switched off; it never starts the main model and never touches the graphics card (-ngl 0, --device none).
//
// Interface: new Helper({ llama, getSettings, logFile, busy })
//   usable()            → true when it is on, loaded and healthy
//   start() / stop()    → follow the main model's power switch (start is idempotent; failures just leave it off)
//   fits(messages, max) → whether a request fits its context (longer ones go to the main model)
//   run(fn, {signal})   → waits while an interactive answer is being generated (busy() > 0, at most helperYieldSec),
//                         then fn(cfg) with cfg a chat config for local.chatRequest. Throws when it is not usable.
// Robustness: a helper that exits on its own while it is wanted is started again (at most 3 times in 10 minutes);
// one left running by a Duet that crashed is stopped at the next start (helper.pid); a missing program or model
// leaves it off with the reason in status().lastError; nothing here can throw into Duet.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Helper {
  constructor({ llama, getSettings, logFile, busy = () => 0, spawnFn = spawn, fetchFn = (...a) => fetch(...a), portFn = (p) => require('./llamacpp').freePort(p), restartDelayMs = 5000 }) {
    this.llama = llama;
    this.getSettings = getSettings;
    this.logFile = logFile;
    this.pidFile = path.join(path.dirname(logFile), 'llama-helper.pid');
    this.busy = busy;
    this.spawnFn = spawnFn;
    this.fetchFn = fetchFn;
    this.portFn = portFn;
    this.restartDelayMs = restartDelayMs;
    this.proc = null;
    this.port = null;
    this.ready = false;
    this.starting = null;
    this.wanted = false;   // the main model is on: keep the helper running
    this.restarts = [];    // times of automatic restarts after an unexpected exit
    this.failures = 0;
    this.lastError = '';
  }

  s() { return this.getSettings() || {}; }
  enabled() { return this.s().helperEnabled !== false && !!String(this.s().helperModel || '').trim(); }
  usable() { return this.enabled() && this.ready && !!this.proc && this.proc.exitCode == null && !this.proc.spawnError; }
  url() { return `http://127.0.0.1:${this.port}`; }
  ctx() { return Math.max(2048, Number(this.s().helperCtx) || 16384); }

  args(modelPath, port) {
    const threads = String(Math.max(1, Number(this.s().helperThreads) || 4));
    // Reading a prompt is compute-bound and can use more threads than writing (bandwidth-bound) without slowing the main model much.
    const batch = String(Math.max(Number(threads), Number(this.s().helperThreadsBatch) || 4));
    return ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-ngl', '0', '--device', 'none',
      '-t', threads, '-tb', batch, '-c', String(this.ctx()), '-np', '1',
      '--prio', '-1', '--poll', '0', '--jinja', '--no-webui'];
  }

  /** A request fits when its text (about 3 characters a token) and its answer stay within 80% of the context. */
  fits(messages, maxTokens = 0) {
    let chars = 0;
    for (const m of messages || []) chars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
    return chars / 3 + (Number(maxTokens) || 1024) <= this.ctx() * 0.8;
  }

  start() {
    if (!this.enabled()) return Promise.resolve(false);
    this.wanted = true;
    if (this.usable()) return Promise.resolve(true);
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.kill();
      await this.killOrphan();
      const exe = this.llama.exe();
      if (!exe || !fs.existsSync(exe)) throw new Error('llama.cpp is not installed (Models → llama.cpp), so the helper cannot run.');
      const m = this.llama.resolve(String(this.s().helperModel).trim());
      if (!m) throw new Error(`Helper model "${this.s().helperModel}" wasn't found in Models.`);
      // The first free port from helperPort up: never answers health checks for some other server on that port.
      const port = await this.portFn(Number(this.s().helperPort) || 8091);
      if (!this.wanted) throw new Error('The helper was stopped while loading.');
      let log = 'ignore';
      try { log = fs.openSync(this.logFile, 'a'); } catch { /* no log */ }
      let proc;
      try { proc = this.spawnFn(exe, this.args(m.path, port), { stdio: ['ignore', log, log], windowsHide: true }); } finally {
        if (typeof log === 'number') try { fs.closeSync(log); } catch { /* closed */ }
      }
      // A program that cannot start reports it as an event: without a listener that would end Duet.
      proc.on?.('error', (e) => { proc.spawnError = e.message; });
      proc.on?.('exit', () => this.exited(proc));
      this.proc = proc; this.port = port; this.ready = false;
      if (proc.pid) try { fs.writeFileSync(this.pidFile, JSON.stringify({ pid: proc.pid, exe })); } catch { /* best effort */ }
      for (let i = 0; i < 360; i++) {
        await sleep(500);
        if (this.proc !== proc) throw new Error('The helper was stopped while loading.');
        if (proc.spawnError) throw new Error(`The helper could not start: ${proc.spawnError}`);
        if (proc.exitCode != null) throw new Error(`The helper stopped while loading (see ${path.basename(this.logFile)}).`);
        try { if ((await this.fetchFn(`${this.url()}/health`)).ok) { this.ready = true; this.failures = 0; this.lastError = ''; return true; } } catch { /* loading */ }
      }
      throw new Error('The helper took too long to load.');
    })().catch((e) => { this.lastError = e.message; this.kill(); return false; }).finally(() => { this.starting = null; });
    return this.starting;
  }

  /** It exited by itself (crash, killed from outside) while wanted: start it again, a few times at most. */
  exited(proc) {
    if (this.proc !== proc) return; // stopped on purpose
    this.proc = null; this.ready = false;
    if (!this.wanted || !this.enabled()) return;
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 10 * 60e3);
    if (this.restarts.length >= 3) { this.lastError = 'The helper stopped 3 times in 10 minutes; it stays off until the model is switched on again.'; this.wanted = false; return; }
    this.restarts.push(now);
    const t = setTimeout(() => { if (this.wanted && !this.proc) this.start(); }, this.restartDelayMs);
    t.unref?.();
  }

  /** The main model was switched off (or Duet is quitting): stop and stay off. */
  stop() { this.wanted = false; this.kill(); }

  kill() {
    const p = this.proc;
    this.proc = null; this.ready = false;
    if (p && p.exitCode == null && !p.spawnError) {
      try {
        if (process.platform === 'win32' && p.pid) require('child_process').execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else p.kill();
      } catch { /* gone */ }
    }
    try { const n = JSON.parse(fs.readFileSync(this.pidFile, 'utf8')); if (!p || n.pid === p.pid) fs.rmSync(this.pidFile, { force: true }); } catch { /* none */ }
  }

  /** A helper left running by a Duet that crashed: stopped, but only if that process is still this program. */
  async killOrphan() {
    let note = null;
    try { note = JSON.parse(fs.readFileSync(this.pidFile, 'utf8')); } catch { return; }
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* gone */ }
    if (!note?.pid || process.platform !== 'win32') return;
    const exe = await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(note.pid)} -ErrorAction SilentlyContinue).Path`], { windowsHide: true, timeout: 15000 }, (err, out) => resolve(err ? '' : String(out).trim())));
    if (exe && note.exe && path.resolve(exe).toLowerCase() === path.resolve(note.exe).toLowerCase()) {
      await new Promise((resolve) => execFile('taskkill', ['/PID', String(note.pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
    }
  }

  /** Steps aside while the creator is getting an answer (the helper shares memory bandwidth with the main model). */
  async yieldToInteractive(signal) {
    const until = Date.now() + Math.max(0, Number(this.s().helperYieldSec ?? 120)) * 1000;
    while (this.busy() > 0 && Date.now() < until) {
      if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { hint: 'aborted' });
      await sleep(250);
    }
  }

  async run(fn, { signal } = {}) {
    if (!this.usable()) throw new Error('helper not usable');
    await this.yieldToInteractive(signal);
    if (!this.usable()) throw new Error('helper not usable');
    try {
      const r = await fn({ kind: 'helper', url: this.url(), model: 'helper', think: false, params: {}, stop: [] });
      this.failures = 0;
      return r;
    } catch (e) {
      // A request the helper refuses (4xx: too long, bad request) is not the helper failing: the main model takes it.
      // Three real failures in a row (crashed, hung): stop using it until the model is switched on again.
      const refused = /\((4\d\d)\)/.test(e.message || '');
      if (!signal?.aborted && !refused && ++this.failures >= 3) { this.lastError = e.message; this.stop(); }
      throw e;
    }
  }

  status() {
    return { enabled: this.enabled(), ready: this.usable(), wanted: this.wanted, model: this.s().helperModel || '', port: this.port, pid: this.proc?.pid || null, failures: this.failures, restarts: this.restarts.length, lastError: this.lastError };
  }
}

module.exports = { Helper };
