// Ollama server settings: ones that only the server reads, at start, from environment variables
// (flash attention, KV-cache type, GPU memory reserve, parallel requests, models kept loaded).
// Duet saves them as Windows user environment variables, so the Ollama app picks them up whenever it starts,
// and can restart Ollama to apply them now. Only processes run from Ollama's own folder are stopped.
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

/** The settings Duet offers, with how each is written. Blank = Ollama's default (the variable is removed). */
const SERVER_VARS = {
  OLLAMA_FLASH_ATTENTION: { values: ['', '1', '0'] },
  OLLAMA_KV_CACHE_TYPE: { values: ['', 'f16', 'q8_0', 'q4_0'] },
  OLLAMA_GPU_OVERHEAD: { number: true, min: 0 },     // bytes kept free on each GPU
  OLLAMA_NUM_PARALLEL: { number: true, min: 1, max: 16 },
  OLLAMA_MAX_LOADED_MODELS: { number: true, min: 1, max: 16 },
  OLLAMA_LOAD_TIMEOUT: { pattern: /^\d+(\.\d+)?[smh]$/ },
};

/** Checks and normalises a {name: value} map from the UI. Throws on a bad value. */
function normalise(values) {
  const out = {};
  for (const [k, spec] of Object.entries(SERVER_VARS)) {
    let v = values?.[k];
    v = v == null ? '' : String(v).trim();
    if (v === '') { out[k] = ''; continue; }
    if (spec.values && !spec.values.includes(v)) throw new Error(`${k}: ${v} is not one of ${spec.values.filter(Boolean).join(', ')}`);
    if (spec.number) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < spec.min || (spec.max && n > spec.max)) throw new Error(`${k}: ${v} must be a whole number${spec.max ? ` from ${spec.min} to ${spec.max}` : ` of at least ${spec.min}`}`);
      v = String(n);
    }
    if (spec.pattern && !spec.pattern.test(v)) throw new Error(`${k}: ${v} should look like 5m or 90s`);
    out[k] = v;
  }
  return out;
}

const run = (file, args) => new Promise((resolve) => execFile(file, args, { windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') })));

/** Current values: the saved user variables (what Ollama gets when it next starts). */
async function readServerSettings() {
  const out = {};
  if (process.platform !== 'win32') { for (const k of Object.keys(SERVER_VARS)) out[k] = process.env[k] || ''; return out; }
  const r = await run('reg', ['query', 'HKCU\\Environment']);
  for (const k of Object.keys(SERVER_VARS)) {
    const m = new RegExp(`^\\s*${k}\\s+REG_\\w+\\s+(.*)$`, 'mi').exec(r.out);
    out[k] = m ? m[1].trim() : '';
  }
  return out;
}

/** Saves the values as user environment variables (removing blank ones). Returns the normalised values. */
async function saveServerSettings(values) {
  const v = normalise(values);
  if (process.platform !== 'win32') return v;
  for (const [k, val] of Object.entries(v)) {
    if (val === '') await run('reg', ['delete', 'HKCU\\Environment', '/v', k, '/f']);
    else await run('setx', [k, val]); // setx also tells Windows the environment changed
  }
  return v;
}

/** Ollama processes on this PC, from its own install folder only (never another app's llama.cpp). */
async function ollamaProcesses(installDir) {
  if (process.platform !== 'win32' || !installDir) return [];
  // Only Ollama's own programs, and only inside its folder (with a separator, so "Ollama2" doesn't match): a
  // package-manager shim folder (scoop, Chocolatey) holds many other programs.
  const dir = installDir.replace(/[\\/]+$/, '') + '\\';
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir.replace(/'/g, "''")}', 'OrdinalIgnoreCase') -and @('ollama.exe','ollama app.exe','llama-server.exe','ollama_llama_server.exe') -contains $_.Name.ToLower() } | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  return r.out.split(/\r?\n/).filter(Boolean).map((l) => { const [pid, name] = l.split('|'); return { pid: Number(pid), name }; });
}

/**
 * Restarts Ollama with the saved settings: stops its processes (which unloads any model) and starts the Ollama app
 * again, or `ollama serve` if there is no app. The new processes get the values directly, since Duet's own
 * environment predates them.
 * @param {string} ollamaExe path to ollama.exe
 * @param {object} values normalised settings
 * @param {(exe: string, env: object) => void} startServe fallback when there's no Ollama app
 */
async function restartOllama(ollamaExe, values, startServe) {
  if (!ollamaExe) throw new Error('Ollama is not installed.');
  const dir = path.dirname(ollamaExe);
  const procs = await ollamaProcesses(dir);
  for (const p of procs) await run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
  const env = { ...process.env };
  for (const [k, v] of Object.entries(values)) { if (v === '') delete env[k]; else env[k] = v; }
  const app = path.join(dir, 'ollama app.exe');
  if (fs.existsSync(app)) {
    const child = spawn(app, [], { detached: true, stdio: 'ignore', windowsHide: true, env });
    child.unref();
  } else startServe(ollamaExe, env);
  return { stopped: procs.length, started: fs.existsSync(app) ? 'app' : 'serve' };
}

module.exports = { SERVER_VARS, normalise, readServerSettings, saveServerSettings, restartOllama, ollamaProcesses };
