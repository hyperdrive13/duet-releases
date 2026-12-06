'use strict';
/**
 * PolyStrata as Duet's local engine (localKind 'polystrata'): an MoE runner with an OpenAI-compatible server
 * (github.com/simplexai-labs/PolyStrata). Its own setup installs the engine and writes terminal\run-<size>.bat;
 * Duet starts that script when you turn the local model on, talks to it at http://127.0.0.1:<port>/v1 and stops
 * the whole process tree when you turn it off, release it, or quit.
 *
 * Sampling comes from the Matrix (Models → Control request profiles per role and Models → Configuration), as for
 * llama.cpp; fields left blank fall back to the engine's model-card defaults. Thinking off = reasoning_effort none.
 * Note: PolyStrata's MTP drafts run only for greedy requests (temperature 0).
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

  /** The model's name from the engine config (display_name), for the window. */
  displayName() {
    try { const j = JSON.parse(fs.readFileSync(this.configFile(), 'utf8')); return String(j.display_name || j.model_name || 'PolyStrata'); } catch { return 'PolyStrata'; }
  }
  /** Size of the model file the engine runs (the --model argument), in bytes. */
  modelBytes() {
    try { const j = JSON.parse(fs.readFileSync(this.configFile(), 'utf8')); const i = j.args.indexOf('--model'); return fs.statSync(j.args[i + 1]).size; } catch { return 0; }
  }

  /** The engine config the run script reads (terminal\strata-*.json named in it). */
  configFile() {
    const s = this.script();
    if (!s) return null;
    try { const m = /--config"?\s+"([^"]+\.json)"/.exec(fs.readFileSync(s, 'utf8')); return m && fs.existsSync(m[1]) ? m[1] : null; } catch { return null; }
  }

  /**
   * Writes the Matrix into the engine config before a start: context, KV cache type, slots and mlock (shared with
   * llama.cpp), and PolyStrata's own threads and prompt batch. Returns the args it wrote (or null).
   */
  syncMatrix() {
    const f = this.configFile();
    if (!f) return null;
    const s = this.s();
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(j.args)) return null;
    const set = (flag, val) => { const i = j.args.indexOf(flag); if (val == null) { if (i >= 0) j.args.splice(i, 2); return; } if (i >= 0) j.args[i + 1] = String(val); else j.args.push(flag, String(val)); };
    const flag = (name, on) => { const i = j.args.indexOf(name); if (on && i < 0) j.args.push(name); if (!on && i >= 0) j.args.splice(i, 1); };
    const kv = { f16: 'fp16', fp16: 'fp16', q8_0: 'q8_0', q4_0: 'q4_0' }[String(s.localKvType || 'f16')] || 'fp16';
    set('--max-context', Math.max(4096, Number(s.localCtx) || 65536));
    set('--kv', kv);
    set('--threads', Number(s.polystrataThreads) > 0 ? Number(s.polystrataThreads) : null);
    set('--prompt-batch', Number(s.polystrataPromptBatch) > 0 ? Number(s.polystrataPromptBatch) : null);
    flag('--lock-experts', s.localMlock !== false);
    j.parallel = Math.max(1, Math.min(4, Number(s.llamaSlots) || 1));
    const out = JSON.stringify(j, null, 1);
    if (out !== fs.readFileSync(f, 'utf8')) { fs.writeFileSync(f + '.tmp', out); fs.renameSync(f + '.tmp', f); }
    return j.args;
  }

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
      try { this.syncMatrix(); } catch (e) { console.error('PolyStrata config sync failed', e.message); }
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
