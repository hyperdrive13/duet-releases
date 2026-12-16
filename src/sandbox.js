'use strict';
/**
 * The sandbox: runs code Duet did not write itself (tools the model forged or grew) away from production.
 *
 *   const sb = new Sandbox({ dir });
 *   await sb.run({ files: { 'main.ps1': code }, command: ['powershell.exe', '-File', 'main.ps1'], env: { DUET_ARGS }, timeoutSec, memoryMiB, stdin, signal, onOutput })
 *     → { output, exitCode, sandboxed: true, dir }
 *   await sb.protect([paths])   labels paths so sandboxed code can neither read nor change them
 *   await sb.unprotect([paths])
 *
 * Isolation, enforced by Windows outside the model (sandbox-run.cs, compiled once with the .NET Framework compiler
 * that ships with Windows):
 *  - restricted token: administrators deny-only, every privilege but traverse removed;
 *  - Low integrity: no writes to anything at Medium or above (user files, Duet data, HKCU); writes only in its own
 *    run folder, which is labelled Low;
 *  - protected paths (Duet's brain, chats, keys, settings, governance, audit): no-read-up, so not even readable;
 *  - job object: whole tree killed on timeout or when Duet stops it, memory and process-count limits, no UI access;
 *  - a minimal environment: none of Duet's environment variables (tokens, keys) are passed on.
 *  - network (default off): the child runs in an AppContainer with no capabilities, which refuses its sockets, raw
 *    TCP, DNS and loopback included (see below). With network: true it runs with the restricted Low token instead.
 * Not isolated (stated): reading ordinary unlabelled files that AppContainers or Low processes may read.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

/**
 * Network block for sandboxed runs (directive A13). Layer 1 (the real block): with network off the runner starts
 * the child in an AppContainer with no capabilities (sandbox-run.cs --appcontainer), so Windows refuses its sockets:
 * raw TCP/UDP, DNS and loopback included. No administrator rights are needed (a firewall rule would need them).
 * If the container can't be made, the run is refused, never run unblocked. Runtimes under the user's profile (Duet
 * installed per user, a per-user Python) get read/execute for the container. Limits: loopback is refused as well;
 * "cmd /c dir" cannot list the work folder and PowerShell's $PWD shows C:\, though files there can be read and
 * written by name. Layer 2 (belt and braces): every proxy
 * variable points at port 9 on loopback, so HTTP clients fail fast with a clear error even before the socket check.
 */
const DEAD_PROXY = 'http://127.0.0.1:9';
const NO_NETWORK_ENV = Object.freeze({
  HTTP_PROXY: DEAD_PROXY, HTTPS_PROXY: DEAD_PROXY, ALL_PROXY: DEAD_PROXY,
  // Windows variable names are case-insensitive, so the lower-case spellings are the same variables.
  NO_PROXY: 'localhost,127.0.0.1,::1',
  NODE_USE_ENV_PROXY: '1', npm_config_offline: 'true', PIP_NO_INDEX: '1', GIT_TERMINAL_PROMPT: '0',
});

// An AppContainer may not read the attributes of C:\ or of the user's profile folders, and Node resolves the real
// path of a script by lstat-ing every parent folder; these flags make Node use the path as given.
const CONTAINER_ENV = Object.freeze({ NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' });

class Sandbox {
  constructor({ dir, source = path.join(__dirname, 'sandbox-run.cs'), keepRuns = 20 }) {
    Object.assign(this, { dir, source, keepRuns });
    this.bin = path.join(dir, 'bin');
    this.runs = path.join(dir, 'runs');
    this.exe = null;
  }

  available() { return process.platform === 'win32'; }

  /** Compiles the runner if it is missing or its source changed. Returns the exe path. */
  ready() {
    if (this.exe) return this.exe;
    if (!this.available()) throw new Error('the sandbox needs Windows');
    fs.mkdirSync(this.bin, { recursive: true });
    const src = fs.readFileSync(this.source, 'utf8'); // works inside app.asar too
    const tag = crypto.createHash('sha256').update(src).digest('hex').slice(0, 12);
    const exe = path.join(this.bin, `sandbox-run-${tag}.exe`);
    if (!fs.existsSync(exe)) {
      const cs = path.join(this.bin, `sandbox-run-${tag}.cs`);
      fs.writeFileSync(cs, src);
      const csc = [path.join(process.env.windir || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), path.join(process.env.windir || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')].find((p) => fs.existsSync(p));
      if (!csc) throw new Error('the .NET Framework compiler (csc.exe) was not found, so the sandbox runner cannot be built');
      const r = spawnSync(csc, ['/nologo', '/optimize', '/target:exe', `/out:${exe}`, cs], { windowsHide: true, encoding: 'utf8' });
      if (r.status !== 0 || !fs.existsSync(exe)) throw new Error(`building the sandbox runner failed: ${(r.stdout || '') + (r.stderr || '')}`.slice(0, 600));
      for (const f of fs.readdirSync(this.bin)) if (!f.includes(tag)) { try { fs.rmSync(path.join(this.bin, f), { force: true }); } catch { /* in use */ } }
    }
    return (this.exe = exe);
  }

  label(mode, p) {
    const r = spawnSync(this.ready(), [mode, p], { windowsHide: true, encoding: 'utf8' });
    return { path: p, ok: r.status === 0, error: r.status === 0 ? null : String(r.stderr || r.stdout || '').trim() };
  }
  protect(paths) { return paths.filter((p) => fs.existsSync(p)).map((p) => this.label('--protect', p)); }
  unprotect(paths) { return paths.filter((p) => fs.existsSync(p)).map((p) => this.label('--unprotect', p)); }

  cleanup() {
    let dirs = [];
    try { dirs = fs.readdirSync(this.runs).sort(); } catch { return; }
    for (const d of dirs.slice(0, Math.max(0, dirs.length - this.keepRuns))) { try { fs.rmSync(path.join(this.runs, d), { recursive: true, force: true }); } catch { /* still in use */ } }
  }

  /**
   * Runs command (an array: program then arguments, or a string) inside a fresh Low run folder holding files.
   * env: extra variables for the sandboxed process (only these, on top of the minimal system set).
   * network: false (the default) points every proxy variable at a closed local port (see NO_NETWORK_ENV).
   */
  run({ files = {}, command, env = {}, network = false, timeoutSec = 600, memoryMiB = 4096, stdin = '', signal, onOutput } = {}) {
    let exe;
    try { exe = this.ready(); } catch (e) { return Promise.resolve({ output: `Sandbox unavailable: ${e.message}`, exitCode: -1, sandboxed: false }); }
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(this.runs, id);
    fs.mkdirSync(dir, { recursive: true });
    const low = this.label('--low', dir);
    if (!low.ok) return Promise.resolve({ output: `Sandbox: could not prepare the run folder (${low.error}).`, exitCode: -1, sandboxed: false });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, path.basename(name)), content);
    const line = Array.isArray(command) ? command.map(quote).join(' ') : String(command);
    const childEnv = { ...process.env };
    for (const [k, v] of Object.entries(network ? env : { ...CONTAINER_ENV, ...env, ...NO_NETWORK_ENV })) childEnv[`DUET_SANDBOX_${k}`] = String(v);
    return new Promise((resolve) => {
      let out = '', done = false;
      const child = spawn(exe, [...(network ? [] : ['--appcontainer']), dir, String(Math.max(0, Math.round(timeoutSec || 0))), String(Math.max(0, Math.round(memoryMiB || 0))), line], { cwd: dir, env: childEnv, windowsHide: true, windowsVerbatimArguments: false });
      const take = (b) => { const t = b.toString('utf8'); out += t; if (out.length > 400000) out = out.slice(-200000); try { onOutput?.(t); } catch { /* ui gone */ } };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      const kill = () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ } };
      const onAbort = () => { out += '\n[stopped]'; kill(); };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try { child.stdin.end(stdin); } catch { /* closed */ }
      const finish = (code, err) => {
        if (done) return; done = true;
        signal?.removeEventListener?.('abort', onAbort);
        this.cleanup();
        const text = (err ? `${err}\n` : '') + out.trim();
        // 126 from the runner: the no-network container could not be made, so nothing ran (never run unblocked).
        if (!network && code === 126 && /no-network container unavailable/.test(out)) {
          resolve({ output: `Sandbox refused: ${out.trim()}. The run needs network blocking, which this computer could not provide; nothing was run.`, exitCode: -1, sandboxed: false, network: 'unavailable', dir });
          return;
        }
        resolve({ output: (text.length > 60000 ? `…${text.slice(-60000)}` : text) || '(no output)', exitCode: err ? -1 : code ?? -1, sandboxed: true, network: network ? 'allowed' : 'blocked', dir });
      };
      child.on('error', (e) => finish(-1, `Sandbox runner failed to start: ${e.message}`));
      child.on('close', (code) => finish(code));
    });
  }
}

function quote(a) { const s = String(a); return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s; }

module.exports = { Sandbox, NO_NETWORK_ENV };
