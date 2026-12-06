'use strict';
/**
 * PolyStrata as Duet's local engine (localKind 'polystrata'): an MoE runner with an OpenAI-compatible server
 * (github.com/simplexai-labs/PolyStrata). Its own setup installs the engine and writes terminal\run-<size>.bat;
 * Duet starts that script when you turn the local model on, talks to it at http://127.0.0.1:<port>/v1 and stops
 * the whole process tree when you turn it off, release it, or quit.
 *
 * Sampling is left to the engine: with no sampling fields it uses the model card's defaults (thinking: temperature
 * 1.0, top_p 0.95, top_k 20; no thinking: 0.7, 0.8, 20, presence penalty 1.5). Thinking off = reasoning_effort none.
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

class PolyStrata {
  /** @param {{getSettings: () => object, logDir?: string}} o */
  constructor({ getSettings, logDir }) {
    this.getSettings = getSettings || (() => ({}));
    this.logDir = logDir || null;
    this.proc = null;
    this.starting = null;
    this.onState = () => {};
  }
  s() { return this.getSettings() || {}; }
  port() { return Number(this.s().polystrataPort) || 8080; }
  get url() { return `http://127.0.0.1:${this.port()}`; }
  dir() { return String(this.s().polystrataDir || '').trim(); }

  /** The run script setup wrote: the one named in settings, else the newest terminal\run-*.bat. */
  script() {
    const d = this.dir();
    if (!d) return null;
    const named = String(this.s().polystrataRun || '').trim();
    if (named) { const p = path.isAbsolute(named) ? named : path.join(d, 'terminal', named); return fs.existsSync(p) ? p : null; }
    const t = path.join(d, 'terminal');
    let best = null;
    try {
      for (const f of fs.readdirSync(t)) {
        if (!/^run-.*\.bat$/i.test(f)) continue;
        const p = path.join(t, f), m = fs.statSync(p).mtimeMs;
        if (!best || m > best.m) best = { p, m };
      }
    } catch { /* not installed */ }
    return best?.p || null;
  }
  installed() { return !!this.script(); }

  async health(ms = 2000) {
    try { const r = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(ms) }); return r.ok; } catch { return false; }
  }
  /** Ours and answering, or someone else's server already on the port (used, never killed). */
  async running() { return this.health(); }

  /** Starts the engine (once) and waits for /health; the first load of a big MoE can take minutes. */
  async ensure() {
    if (await this.health()) return this.url;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const script = this.script();
      if (!script) {
        const e = new Error(this.dir() ? `No PolyStrata run script in ${path.join(this.dir(), 'terminal')}.` : 'PolyStrata\'s folder is not set.');
        e.hint = 'Run its setup (START-HERE.bat --custom-gguf <model> --no-start), then set the folder in Matrix → Local engine.';
        throw e;
      }
      this.stop();
      const logFile = this.logDir ? path.join(this.logDir, 'polystrata-server.log') : null;
      const log = logFile ? fs.openSync(logFile, 'a') : 'ignore';
      const args = ['/d', '/c', script, ...(this.port() !== 8080 ? ['--port', String(this.port())] : [])];
      this.proc = spawn(process.env.ComSpec || 'cmd.exe', args, { cwd: path.dirname(script), stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
      if (typeof log === 'number') fs.closeSync(log);
      this.onState();
      const waitS = Math.max(60, Number(this.s().polystrataStartSec) || 900);
      for (let i = 0; i < waitS * 2; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (this.proc?.exitCode != null) { const e = new Error('PolyStrata stopped while loading.'); e.hint = 'See polystrata-server.log in Duet\'s folder.'; throw e; }
        if (await this.health(1500)) { this.onState(); return this.url; }
      }
      const e = new Error('PolyStrata took too long to load.'); e.hint = `Raise "Start timeout" in Matrix → Local engine (now ${waitS} s).`; throw e;
    })().catch((e) => { this.stop(); throw e; }).finally(() => { this.starting = null; });
    return this.starting;
  }

  /** Stops the server Duet started (its whole tree: cmd, python, the engine). */
  stop() {
    const p = this.proc;
    this.proc = null;
    if (p && p.exitCode == null) {
      try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else p.kill(); } catch { /* gone */ }
      this.onState();
    }
  }
  ours() { return !!(this.proc && this.proc.exitCode == null); }
}

module.exports = { PolyStrata };
