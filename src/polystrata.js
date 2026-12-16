'use strict';
/**
 * PolyStrata as Duet's local engine (localKind 'polystrata'): an MoE runner with an OpenAI-compatible server
 * (github.com/simplexai-labs/PolyStrata). Its own setup installs the engine and writes terminal\run-<size>.bat;
 * Duet starts that script when you turn the local model on, talks to it at http://127.0.0.1:<port>/v1 and stops
 * the whole process tree when you turn it off, release it, or quit.
 *
 * Sampling comes from the Matrix (Models → Control request profiles per role and Models → Configuration), as for
 * llama.cpp; fields left blank fall back to the engine's model-card defaults. Thinking off = reasoning_effort none.
 * MTP drafts are checked against the sampled token, so they work at any temperature (88% accepted at 0.6/0.7 in the log).
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

// The engine config may be edited by hand or by a model through PowerShell, which writes a byte-order mark first.
const readCfg = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));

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
  // Never 8080 (the original Duet's PolyStrata): blank, 0 or 8080 means a free port chosen at startup.
  port() { if (this._port) return this._port; const n = Number(this.s().polystrataPort); return validPort(n) ? n : AUTO_BASE; }
  async pickPort() { if (!this._port) { const n = Number(this.s().polystrataPort); this._port = validPort(n) ? n : await freePort(AUTO_BASE); } return this._port; }
  get url() { return `http://127.0.0.1:${this.port()}`; }
  // PolyStrata's folder: the one set in Matrix → Local engine, else the copy built into Duet Matrix (resources\polystrata).
  dir() { return String(this.s().polystrataDir || '').trim() || bundledDir() || ''; }
  /** Set up for a model (setup wrote its run script): Duet can start it. */
  ready() { try { return !!this.script(); } catch { return false; } }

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
    try { const j = readCfg(this.configFile()); return String(j.display_name || j.model_name || 'PolyStrata'); } catch { return 'PolyStrata'; }
  }
  /** Size of the model file the engine runs (the --model argument), in bytes. */
  modelBytes() {
    try { const j = readCfg(this.configFile()); const i = j.args.indexOf('--model'); return fs.statSync(j.args[i + 1]).size; } catch { return 0; }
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
  syncMatrix(write = true) {
    const f = this.configFile();
    if (!f) return null;
    const s = this.s();
    const j = readCfg(f);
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
    if (!write) return j;
    const out = JSON.stringify(j, null, 1);
    if (out !== fs.readFileSync(f, 'utf8')) { fs.writeFileSync(f + '.tmp', out); fs.renameSync(f + '.tmp', f); }
    return j.args;
  }

  /** What the next start runs, with the Matrix applied (nothing written): for Models → Control. */
  preview() {
    const script = this.script();
    if (!script) return this.dir() ? `No run script in ${path.join(this.dir(), 'terminal')}.` : 'Set the PolyStrata folder in Matrix → Local engine.';
    const j = this.syncMatrix(false);
    const q = (a) => (/[\s"]/.test(a) ? `"${a}"` : a);
    return [`${path.basename(script)}  (PolyStrata server on port ${this.port()}, ${j?.parallel || 1} slot${(j?.parallel || 1) === 1 ? '' : 's'})`,
      j ? `engine ${(j.args || []).map((a) => q(String(a))).join(' ')}` : '(engine config not found)'].join('\n');
  }

  /** The running engine as Models → Control shows it: model, speeds, cache reuse, slots, GPU, RAM. */
  async live() {
    const get = async (p) => { try { const r = await fetch(`${this.url}${p}`, { signal: AbortSignal.timeout(3000) }); return r.ok ? r.json() : null; } catch { return null; } };
    const [health, m] = await Promise.all([get('/health'), get('/metrics')]);
    if (!health) return { running: false, kind: 'polystrata', starting: !!this.starting };
    const e = m?.engine || {}, t = m?.totals || {}, hw = m?.hardware || {}, lv = m?.live || {}, cc = m?.conversation_cache || {};
    return {
      running: true, kind: 'polystrata', ours: this.ours(), url: this.url, model: this.displayName(), version: e.version || null,
      ctx: health.max_context || e.context || null, images: !!health.images, slots: lv.parallel || e.batch_slots || null,
      busy: Math.min(lv.parallel || e.batch_slots || 2, Math.max((lv.slots || []).filter((s) => s.state && s.state !== 'idle').length, Number(lv.running) || 0, lv.state && lv.state !== 'idle' ? 1 : 0)), phase: lv.phase || lv.state || 'idle',
      tokS: hw.tok_s ?? lv.tok_s ?? null, tokSMean: hw.tok_s_mean ?? lv.tok_s_mean ?? null, prefillMean: lv.prefill_tok_s_mean ?? hw.prefill_tok_s_mean ?? null,
      reuse: t.prompt_tokens ? t.reused / t.prompt_tokens : null, requests: t.requests || 0, drafts: t.drafts_offered ? t.drafts_accepted / t.drafts_offered : null,
      cacheMiB: cc.bytes ? cc.bytes / 2 ** 20 : 0, cacheBudgetMiB: cc.budget_mib || e.conversation_cache_mib || 0, expertCacheMiB: e.expert_cache_mib || 0,
      gpu: { name: m?.hardware_static?.gpu_name || null, util: hw.gpu_util ?? null, used: hw.gpu_mem_used || 0, total: hw.gpu_mem_total || 0, temp: hw.gpu_temp ?? null, power: hw.gpu_power ?? null },
      cpu: hw.cpu ?? null, ram: { used: hw.ram_used || 0, total: hw.ram_total || 0 },
    };
  }

  async health(ms = 2000) {
    try { const r = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(ms) }); return r.ok; } catch { return false; }
  }
  /** Ours and answering, or someone else's server already on the port (used, never killed). */
  async running() { return this.health(); }

  /** Starts the engine (once) and waits for /health; the first load of a big MoE can take minutes. */
  async ensure() {
    await this.pickPort();
    if (await this.health()) return this.url;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const script = this.script();
      if (!script) {
        const e = new Error(this.dir() ? `No PolyStrata run script in ${path.join(this.dir(), 'terminal')}.` : 'PolyStrata\'s folder is not set.');
        e.hint = 'Run its setup (START-HERE.bat --custom-gguf <model> --no-start), then set the folder in Matrix → Local engine.';
        throw e;
      }
      require('./exo-gpu-lock').assertGpuFree(this.s().exoGpuLock); // Duet Matrix EXO's engine holds the GPU
      this.stop();
      try { this.syncMatrix(); } catch (e) { console.error('PolyStrata config sync failed', e.message); }
      const logFile = this.logDir ? path.join(this.logDir, 'polystrata-server.log') : null;
      const log = logFile ? fs.openSync(logFile, 'a') : 'ignore';
      // Run the .bat's python line directly: the .bat ignores extra arguments (so --port never applied) and pauses on errors.
      const direct = parseRunScript(script, this.port());
      const args = direct ? direct.args : ['/d', '/c', script, '--port', String(this.port())];
      this.proc = spawn(direct ? direct.exe : (process.env.ComSpec || 'cmd.exe'), args, { cwd: path.dirname(script), stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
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


const AUTO_BASE = 18080;
function validPort(n) { return Number.isInteger(n) && n > 1024 && n < 65536 && n !== 8080 && !(n >= 8190 && n <= 8195); }
/** First free 127.0.0.1 port from start (skipping 8080); after tries, any port the OS gives. */
function freePort(start = AUTO_BASE, tries = 200) {
  return new Promise((resolve) => {
    const any = () => { const s = net.createServer(); s.unref(); s.on('error', () => resolve(AUTO_BASE)); s.listen(0, '127.0.0.1', () => { const q = s.address().port; s.close(() => resolve(q === 8080 || (q >= 8190 && q <= 8195) ? AUTO_BASE : q)); }); };
    const tryAt = (p, left) => {
      if (left <= 0 || p > 65535) return any();
      if (p === 8080 || (p >= 8190 && p <= 8195)) return tryAt(p + 1, left - 1);
      const s = net.createServer(); s.unref();
      s.once('error', () => tryAt(p + 1, left - 1));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(p)));
    };
    tryAt(start, tries);
  });
}
/** The python command in PolyStrata's run-*.bat with our port, or null (cmd then runs the .bat). */
function parseRunScript(script, port) {
  let text; try { text = fs.readFileSync(script, 'utf8'); } catch { return null; }
  for (const line of text.split(/\r?\n/)) {
    if (!/server\.py/i.test(line)) continue;
    const tok = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
    if (!tok.length || !/pythonw?(\.exe)?$/i.test(tok[0])) continue;
    if (tok.some((t) => /[%!^&|<>]/.test(t))) return null; // cmd syntax we don't expand
    const args = tok.slice(1);
    for (let i = args.indexOf('--port'); i >= 0; i = args.indexOf('--port')) args.splice(i, 2);
    args.push('--port', String(port));
    return { exe: tok[0], args };
  }
  return null;
}

/** The PolyStrata runtime shipped with the installer (Python, engine and CUDA runtime; never model weights), or null. */
function bundledDir() {
  try { const d = process.resourcesPath ? path.join(process.resourcesPath, 'polystrata') : null; return d && fs.existsSync(path.join(d, 'START-HERE.bat')) ? d : null; } catch { return null; }
}

module.exports = { PolyStrata, parseRunScript, freePort, validPort, AUTO_BASE, bundledDir };
