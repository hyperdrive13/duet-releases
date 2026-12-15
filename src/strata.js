// Strata as Duet's local engine (Models → Local models, server type "Strata").
//   - Strata (github.com/Niko1221/Strata) is installed on its own; Duet drives its command line, `strata.cmd`
//     (%LOCALAPPDATA%\Strata\terminal\current\bin, or a path you set).
//   - A Strata *preset* is what Duet's "model to use" names: the model file, context, drafting and the tuning result
//     ("Duet Abliterated 128K"). Duet starts the preset when the local model is needed (`strata launch --preset NAME
//     --no-tui`), stops it on Release, and talks to it like any OpenAI-compatible server.
//   - The Terminal panel's "Strata" tab runs Strata's own monitor, and Tune runs `strata launch --tune` there.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isScript = (f) => /\.(cmd|bat)$/i.test(f);
const q = (a) => (/[\s&()^|<>"]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);
/** Strata's name for a preset's running launch: "Duet Abliterated 128K" → "duet-abliterated-128k". The same rule as Strata's own
 *  settings.slug: a name that starts with a digit gets an "l" in front, and it is cut at 48 characters. */
const slug = (name) => {
  let t = String(name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '') || 'launch';
  if (!/^[a-z]/.test(t)) t = 'l' + t;
  return t.slice(0, 48);
};
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
/** The first JSON object in a command's output (Strata prints a human line after it). */
function firstJson(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } }
  }
  return null;
}

/** Python and PowerShell can't read a file inside Duet's app.asar, so a copy goes to the temp folder (rewritten when Duet's changes). */
function tempCopy(name) {
  const src = fs.readFileSync(path.join(__dirname, name), 'utf8');
  const file = path.join(require('os').tmpdir(), `duet-${name}`);
  let have = null; try { have = fs.readFileSync(file, 'utf8'); } catch { /* first time */ }
  if (have !== src) fs.writeFileSync(file, src);
  return file;
}

class StrataError extends Error {
  constructor(message, { hint, detail } = {}) { super(message); this.hint = hint; this.detail = detail; }
}

class Strata {
  /** @param {{getSettings: () => object}} o */
  constructor({ getSettings }) {
    this.getSettings = getSettings;
    this.url = '';          // the running preset's server
    this.preset = null;     // the preset Duet started or found running
    this.servedId = null;   // the model name its server reports (/v1/models)
    this.starting = null;   // a start in progress
    this.key = null;        // the API key the running preset asks for (null: none)
    this.runContext = null; // the context the running preset was started with
  }

  s() { return this.getSettings() || {}; }

  /** strata.cmd: the one you set, else the Terminal's install. */
  exe() {
    const custom = String(this.s().strataPath || '').trim();
    if (custom) return custom;
    return path.join(process.env.LOCALAPPDATA || '', 'Strata', 'terminal', 'current', 'bin', process.platform === 'win32' ? 'strata.cmd' : 'strata');
  }
  installed() { return exists(this.exe()); }

  /** Strata's install folder (the one holding strata.py), found the way strata.cmd finds it. */
  root() {
    const bin = path.dirname(this.exe());
    for (const r of [bin, path.dirname(bin)]) if (exists(path.join(r, 'strata.py'))) return r;
    // Strata's installer writes current\current.txt (naming the real folder) when it can't make the "current" junction.
    try {
      const real = fs.readFileSync(path.join(path.dirname(bin), 'current.txt'), 'utf8').replace(/^\uFEFF/, '').trim();
      if (real && exists(path.join(real, 'strata.py'))) return real;
    } catch { /* no such file */ }
    return path.dirname(bin);
  }

  /** The Python strata.cmd uses: STRATA_PYTHON, the private runtime, a source checkout's .venv, else python on PATH. */
  python() {
    if (process.env.STRATA_PYTHON) return process.env.STRATA_PYTHON;
    const r = this.root();
    const win = process.platform === 'win32';
    const tries = win ? [path.join(r, 'python', 'python.exe'), path.join(r, '.venv', 'Scripts', 'python.exe')] : [path.join(r, 'python', 'bin', 'python3'), path.join(r, '.venv', 'bin', 'python')];
    return tries.find(exists) || (win ? 'python' : 'python3');
  }

  /** The header the running preset wants, when it has an API key. */
  authHeaders() { return this.key ? { authorization: `Bearer ${this.key}` } : {}; }

  /** Runs one strata command and returns its output (never throws). */
  run(args, { timeoutMs = 60000 } = {}) {
    // strata.cmd runs as cmd.exe /d /s /c "<script> <args>" with no shell option and no console window (the same rule as
    // cli.js hiddenLaunch; test/hiddenwindowstest.js checks every call site).
    const exe = this.exe();
    const script = process.platform === 'win32' && isScript(exe);
    const file = script ? (process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')) : exe;
    const argv = script ? ['/d', '/s', '/c', `"${[q(exe), ...args.map(q)].join(' ')}"`] : args;
    return new Promise((resolve) => execFile(file, argv,
      { windowsHide: true, windowsVerbatimArguments: script, maxBuffer: 16 * 2 ** 20, timeout: timeoutMs, env: { ...process.env, PYTHONUTF8: '1', NO_COLOR: '1' } },
      (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || ''), err: String(stderr || '') })));
  }

  /** Saved presets: [{name, label, context, tunedAt, tune, path}]. */
  async presets({ fresh = false } = {}) {
    // Each list starts Strata's Python, and the window asks for status often: keep the list for 30 seconds.
    if (!fresh && this.presetCache && Date.now() - this.presetCache.at < 30000) return this.presetCache.list;
    const r = await this.run(['launch', '--list-presets', '--output', 'json'], { timeoutMs: 30000 });
    const j = firstJson(r.out);
    // Each preset's context size: Duet keeps the conversation inside it (see LocalModel.cfg).
    this.contexts = new Map((j?.presets || []).map((p) => [p.name, Number(p.context) || null]));
    const list = (j?.presets || []).map((p) => ({
      name: p.name,
      label: p.custom_label || [p.family, p.model].filter(Boolean).join(' '),
      context: p.context || null,
      tunedAt: p.tuned_at || null,
      tune: p.tune || null,
      path: p.model_path || null,
      vision: p.vision && p.vision !== 'off',
    }));
    if (r.ok) this.presetCache = { at: Date.now(), list };
    return list;
  }

  /** The context size of a preset, in tokens (known once the presets were listed), or null. */
  contextOf(preset) { return this.contexts?.get(preset) || (preset && preset === this.preset ? this.runContext : null) || null; }

  /** What Strata serves now: [{name, state, port, url}]. */
  async running() {
    // One status check asks twice (status and loaded models); each ask starts Strata's Python, so keep it 2 seconds.
    if (this.runCache && Date.now() - this.runCache.at < 2000) return this.runCache.list;
    const r = await this.run(['launch', '--status', '--output', 'json'], { timeoutMs: 30000 });
    const list = firstJson(r.out)?.running || [];
    this.runCache = { at: Date.now(), list };
    return list;
  }

  /** The running launch of a preset, or null. */
  async find(preset) {
    const want = slug(preset);
    return (await this.running()).find((x) => x.name === want || x.profile === `launch-${want}`) || null;
  }

  async servedModel(url) { return (await this.probe(url)).id; }

  /** Asks the server which model it serves: {id} when it answers, {status} when it refuses (401: the key), {} when it isn't up yet. */
  async probe(url) {
    try {
      const r = await fetch(`${url}/v1/models`, { headers: this.authHeaders(), signal: AbortSignal.timeout(4000) });
      if (!r.ok) return { id: null, status: r.status };
      const j = await r.json();
      return { id: j?.data?.[0]?.id || null };
    } catch { return { id: null }; }
  }

  /** Waits while Strata says the preset is starting (another start, or the Strata app); returns its launch, or null if it went away. */
  async waitStarting(preset, ms = Number(process.env.DUET_STRATA_START_MS) || 30 * 60000) {
    const end = Date.now() + ms;
    for (;;) {
      this.runCache = null;
      const run = await this.find(preset);
      if (!run || run.state !== 'starting' || Date.now() > end) return run;
      await sleep(2000);
    }
  }

  /** Address, key and context of the preset's launch (Strata's own launch_info), through the settings helper. Never throws. */
  async info(preset) {
    const r = await this.helper('info', preset);
    return r?.ok ? r : null;
  }

  /**
   * Makes sure the preset is serving: uses it when it already runs, else starts it (stopping a different Strata
   * launch on the same port; the model loads before this returns). Returns its URL.
   */
  async ensure(preset) {
    if (!preset) throw new StrataError('No Strata preset selected.', { hint: 'Pick one in Models → Local models.' });
    if (this.preset === preset && this.url && await this.servedModel(this.url)) return this.url;
    // A start already in progress: reuse it only for the same preset; another preset waits for it, then starts its own.
    if (this.starting) {
      if (this.startingPreset === preset) return this.starting;
      try { await this.starting; } catch { /* that start failed; this one tries its own */ }
      return this.ensure(preset);
    }
    this.startingPreset = preset;
    this.starting = (async () => {
      if (!this.installed()) throw new StrataError('Strata is not installed.', { hint: `Nothing at ${this.exe()}. Install Strata, or set the path to strata.cmd in Models.` });
      if (!this.contextOf(preset)) await this.presets({ fresh: true }); // learn its context size before the first message
      this.runCache = null;
      let run = await this.find(preset);
      // Starting already (the Strata app, or a start from before): wait for it rather than restarting it.
      if (run?.state === 'starting') run = await this.waitStarting(preset);
      if (!run || run.state !== 'ready') {
        // --tune skip: a preset saved with a tune and no result yet (an inconclusive tune saves none) would otherwise measure for
        // up to 2 hours before the first answer. Tuning runs only when you ask (Tune). A saved tune result still applies.
        const r = await this.run(['launch', '--preset', preset, '--tune', 'skip', '--restart', '--yes', '--no-tui'], { timeoutMs: Number(process.env.DUET_STRATA_START_MS) || 30 * 60000 });
        this.runCache = null;
        run = await this.find(preset);
        if (!run) throw new StrataError(`Strata could not start "${preset}".`, { hint: 'Open the Strata tab in the Terminal panel for details.', detail: `${r.out}\n${r.err}`.trim().slice(-2000) });
      }
      const url = String(run.url || `http://127.0.0.1:${run.port || 8080}`).replace(/\/+$/, '');
      // Its API key (a preset shared beyond this PC has one) and the context it really started with.
      const info = await this.info(preset);
      this.key = info?.key || null;
      this.runContext = Number(info?.context) || null;
      // The launch returns once the server answers; the model can still be loading behind it.
      let p = {};
      for (let i = 0; i < 600; i++) {
        p = await this.probe(url);
        if (p.id || p.status === 401 || p.status === 403) break;
        await sleep(1000);
      }
      if (p.status === 401 || p.status === 403) throw new StrataError(`Strata's server for "${preset}" refused Duet's request (${p.status}).`, { hint: 'The preset asks for an API key Duet could not read. Run "strata launch --show-key --preset NAME" to check it, or turn the key off for this preset.' });
      this.servedId = p.id || null;
      if (!this.servedId) throw new StrataError(`Strata started "${preset}" but its server isn't answering.`, { hint: 'Open the Strata tab in the Terminal panel for details.' });
      this.url = url; this.preset = preset;
      return url;
    })().finally(() => { this.starting = null; this.startingPreset = null; });
    return this.starting;
  }

  /** For app quit: asks Strata to stop the preset Duet started and waits for it, bounded (will-quit cannot await a promise). Hidden, like run(). */
  stopNow() {
    if (!this.preset && !this.starting) return false;
    try {
      const exe = this.exe();
      const script = process.platform === 'win32' && isScript(exe);
      const file = script ? (process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')) : exe;
      const args = ['launch', '--stop'];
      const argv = script ? ['/d', '/s', '/c', '"' + [q(exe), ...args.map(q)].join(' ') + '"'] : args;
      // Waited for (bounded): Duet exits right after will-quit, and Windows ends processes in its job with it.
      require('child_process').spawnSync(file, argv, { windowsHide: true, windowsVerbatimArguments: script, stdio: 'ignore', timeout: 15000, env: { ...process.env, PYTHONUTF8: '1', NO_COLOR: '1' } });
      this.url = ''; this.preset = null;
      return true;
    } catch { return false; }
  }
  /** Stops what Strata's launch serves (the model leaves the graphics card). */
  async stop() {
    const r = await this.run(['launch', '--stop'], { timeoutMs: 120000 });
    this.url = ''; this.preset = null; this.servedId = null; this.runCache = null; this.key = null; this.runContext = null;
    return r.ok;
  }

  /** The arguments for a tune of a preset (run in the Terminal panel's Strata tab, so you can watch it).
   *  mode: thorough (up to about 2 hours) or quick; allowSmall: let the tuner try settings that change answers very slightly. */
  tuneArgs(preset, { mode = 'thorough', allowSmall = true } = {}) {
    return ['launch', '--preset', preset, '--tune', mode === 'quick' ? 'quick' : 'thorough', ...(allowSmall ? ['--tune-allow-small'] : []), '--retune', '--restart', '--yes', '--no-tui'];
  }

  /** Strata's own Python (the one strata.cmd uses), which runs src/strata-settings.py against the installed Strata. */
  helperCommand() {
    if (process.env.DUET_STRATA_SETTINGS_CMD) return [process.execPath, [process.env.DUET_STRATA_SETTINGS_CMD]];   // tests: a stand-in
    return [this.python(), ['-X', 'utf8', tempCopy('strata-settings.py')]];
  }

  /** The models Strata can download for this PC, with its own fit verdict and recommendation: {ok, computer, models: [...]}. */
  catalog() { return this.helper('catalog', '-'); }

  /** A short preset name for a downloaded model: "Duet Qwen4 35B UD-Q4_K_XL 64K". */
  static presetName(m, context) {
    const k = Number(context) ? ` ${Math.round(Number(context) / 1024)}K` : '';
    return `Duet ${String(m.title || `${m.familyTitle || m.family} ${m.model}`).replace(/[^\w .()+-]+/g, ' ').replace(/\s+/g, ' ').trim()}${k}`.slice(0, 60);
  }

  /** The arguments that download a catalog model, start it once (its engine comes with the first model) and save it as a preset Duet uses.
   *  It runs in the Terminal panel's Strata tab, so the download and the first start can be watched. Never tunes. */
  setupArgs({ family, model, context, name }) {
    if (!family || !model || !name) throw new StrataError('Pick a model to set up.');
    return ['launch', '--family', String(family), '--model', String(model), ...(Number(context) ? ['--context', String(Number(context))] : []),
      '--save-preset', String(name), '--tune', 'skip', '--restart', '--yes', '--no-tui'];
  }

  /** The PowerShell command that installs Strata (src/strata-install.ps1: Strata's own installer, checked against its release). */
  installCommand() {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    return [path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tempCopy('strata-install.ps1')]];
  }

  /** Runs the settings helper: read NAME, or save NAME with changes. Resolves to its JSON answer ({ok:false, error} on failure). */
  helper(action, name, changes) {
    let cmd;
    try { cmd = this.helperCommand(); } catch (e) { return Promise.resolve({ ok: false, error: e.message }); }
    const [file, pre] = cmd;
    return new Promise((resolve) => {
      const child = execFile(file, [...pre, action, name], {
        windowsHide: true, maxBuffer: 16 * 2 ** 20, timeout: action === 'catalog' ? 300000 : 120000,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PYTHONHOME: '', PYTHONPATH: '', NO_COLOR: '1', DUET_STRATA_ROOT: this.root() },
      }, (err, stdout, stderr) => {
        const j = firstJson(stdout);
        if (j) return resolve(j);
        resolve({ ok: false, error: (String(stderr || '').trim().split('\n').pop() || err?.message || 'Strata gave no answer.') });
      });
      child.stdin.end(changes ? JSON.stringify(changes) : '');
    });
  }

  /** A preset's choices, last tune result and Strata's full "All settings" table (default / tuned / yours). */
  settings(preset) { return this.helper('read', preset); }

  /** Saves changes to a preset (Strata's own preset store). The next start of the preset uses them. */
  async saveSettings(preset, changes) {
    const r = await this.helper('save', preset, changes);
    if (r.ok) await this.presets({ fresh: true });   // the context may have changed: read the sizes again
    return r;
  }
}

module.exports = { Strata, StrataError, slug, firstJson };
