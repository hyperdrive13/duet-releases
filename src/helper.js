'use strict';
// The CPU helper: a small model of the same family (Matrix → Resources → helperModel) that runs on the processor
// next to the main model and takes light background work (chat titles, summaries, reflection, memory passes), so
// the main model's slots stay free for the creator. It starts when the main model is switched on and stops when it
// is switched off; it never starts the main model and never touches the graphics card (-ngl 0, --device none).
//
// Interface: new Helper({ llama, getSettings, logFile, busy })
//   usable()            → true when it is on, loaded and healthy
//   start() / stop()    → follow the main model's power switch (start is idempotent; failures just leave it off)
//   run(fn, {signal})   → waits while an interactive answer is being generated (busy() > 0, at most helperYieldSec),
//                         then fn(cfg) with cfg a chat config for local.chatRequest. Throws when it is not usable.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Helper {
  constructor({ llama, getSettings, logFile, busy = () => 0, spawnFn = spawn, fetchFn = (...a) => fetch(...a), portFn = (p) => require('./llamacpp').freePort(p) }) {
    this.llama = llama;
    this.getSettings = getSettings;
    this.logFile = logFile;
    this.busy = busy;
    this.spawnFn = spawnFn;
    this.fetchFn = fetchFn;
    this.portFn = portFn;
    this.proc = null;
    this.port = null;
    this.ready = false;
    this.starting = null;
    this.failures = 0;
    this.lastError = '';
  }

  s() { return this.getSettings() || {}; }
  enabled() { return this.s().helperEnabled !== false && !!String(this.s().helperModel || '').trim(); }
  usable() { return this.enabled() && this.ready && !!this.proc && this.proc.exitCode == null; }
  url() { return `http://127.0.0.1:${this.port}`; }

  args(modelPath, port) {
    const s = this.s();
    const threads = String(Math.max(1, Number(s.helperThreads) || 4));
    return ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-ngl', '0', '--device', 'none',
      '-t', threads, '-tb', threads, '-c', String(Math.max(2048, Number(s.helperCtx) || 16384)), '-np', '1',
      '--prio', '-1', '--poll', '0', '--jinja', '--no-webui'];
  }

  start() {
    if (!this.enabled()) return Promise.resolve(false);
    if (this.usable()) return Promise.resolve(true);
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.stop();
      const m = this.llama.resolve(String(this.s().helperModel).trim());
      if (!m) throw new Error(`Helper model "${this.s().helperModel}" wasn't found in Models.`);
      // The first free port from helperPort up: never answers health checks for some other server on that port.
      const port = await this.portFn(Number(this.s().helperPort) || 8091);
      let log = 'ignore';
      try { log = fs.openSync(this.logFile, 'a'); } catch { /* no log */ }
      const proc = this.spawnFn(this.llama.exe(), this.args(m.path, port), { stdio: ['ignore', log, log], windowsHide: true });
      if (typeof log === 'number') try { fs.closeSync(log); } catch { /* closed */ }
      this.proc = proc; this.port = port; this.ready = false;
      for (let i = 0; i < 360; i++) {
        await sleep(500);
        if (this.proc !== proc) throw new Error('The helper was stopped while loading.');
        if (proc.exitCode != null) throw new Error(`The helper stopped while loading (see ${path.basename(this.logFile)}).`);
        try { if ((await this.fetchFn(`${this.url()}/health`)).ok) { this.ready = true; this.failures = 0; this.lastError = ''; return true; } } catch { /* loading */ }
      }
      throw new Error('The helper took too long to load.');
    })().catch((e) => { this.lastError = e.message; this.stop(); return false; }).finally(() => { this.starting = null; });
    return this.starting;
  }

  stop() {
    const p = this.proc;
    this.proc = null; this.ready = false;
    if (p && p.exitCode == null) {
      try {
        if (process.platform === 'win32' && p.pid) require('child_process').execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else p.kill();
      } catch { /* gone */ }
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
      // Three failures in a row (crashed, hung, out of context every time): stop using it until the model is switched on again.
      if (!signal?.aborted && ++this.failures >= 3) { this.lastError = e.message; this.stop(); }
      throw e;
    }
  }

  status() {
    return { enabled: this.enabled(), ready: this.usable(), model: this.s().helperModel || '', port: this.port, pid: this.proc?.pid || null, failures: this.failures, lastError: this.lastError };
  }
}

module.exports = { Helper };
