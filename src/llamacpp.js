// llama.cpp built into Duet: no Ollama needed.
//   - Installs the official llama.cpp release (GitHub ggml-org/llama.cpp): the CUDA build matching the NVIDIA
//     driver, else Vulkan, else CPU. Kept in Duet's folder (or a llama-server.exe you point to).
//   - Runs llama-server itself: started when a model is needed, restarted when a load setting changes, stopped on
//     Release, after the keep-loaded time, and when Duet quits. One model at a time.
//   - Finds models: GGUF files in Duet's models folder and the ones Ollama already downloaded (read straight from
//     Ollama's folder; Ollama doesn't have to be installed or running). Downloads GGUF files from Hugging Face.
//   - Reads model details from the GGUF header (context length, layers, experts, recommended sampling, template).
//   - Auto-tune: finds how many layers' expert weights to keep in system RAM for the fastest writing and reading.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFile, execFileSync } = require('child_process');

const RELEASES = () => process.env.DUET_LLAMA_RELEASES || 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20';
const HF = () => (process.env.DUET_HF_BASE || 'https://huggingface.co').replace(/\/+$/, '');
// Hugging Face token (Models → Local models), only for gated repos (Llama, Gemma…). Sent to huggingface.co itself and
// never to the CDN its downloads redirect to: those links are already signed.
let HF_TOKEN = '';
const hfHeaders = (url, extra = {}) => {
  let own = false;
  try { own = new URL(url).host === new URL(HF()).host; } catch { /* not a URL */ }
  return { 'user-agent': 'Duet', ...(own && HF_TOKEN ? { authorization: `Bearer ${HF_TOKEN}` } : {}), ...extra };
};
const HF_SORTS = { downloads: 'downloads', trending: 'trendingScore', likes: 'likes', newest: 'lastModified' };
const UNCENSORED_TERMS = ['abliterated', 'uncensored', 'heretic'];
const HOME = os.homedir();
const TAR = () => (process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isScript = (f) => /\.(cmd|bat)$/i.test(f);
const q = (a) => (/[\s&()^|<>"]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);
// A .cmd/.bat (a launcher script of your own, or a test stand-in) needs cmd.exe, with its arguments quoted.
const run = (file, args, opts = {}) => new Promise((resolve) => execFile(isScript(file) ? q(file) : file, isScript(file) ? args.map(q) : args, { windowsHide: true, maxBuffer: 16 * 2 ** 20, shell: isScript(file), ...opts }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') })));

class LlamaError extends Error {
  constructor(message, { hint, detail } = {}) { super(message); this.hint = hint; this.detail = detail; }
}

// ---------- GGUF header ----------
/**
 * Reads a GGUF file's metadata (not the weights): architecture, context length, layers, experts, the sampling
 * values the author recommends, and what the chat template supports. Large arrays (the vocabulary) are skipped.
 */
function readGguf(file) {
  const fd = fs.openSync(file, 'r');
  const CHUNK = 1 << 20;
  let buf = Buffer.alloc(0), base = 0; // buf holds file bytes [base, base + buf.length)
  let pos = 0;
  const need = (n) => {
    // Jumped past the buffer (a skipped array): start a new one at pos.
    if (pos > base + buf.length) { base = pos; buf = Buffer.alloc(0); }
    while (pos + n > base + buf.length) {
      const more = Buffer.alloc(Math.max(CHUNK, n));
      const got = fs.readSync(fd, more, 0, more.length, base + buf.length);
      if (!got) throw new Error('GGUF header is cut short');
      // Keep only what's still ahead of pos.
      const keepFrom = Math.max(0, pos - base);
      buf = Buffer.concat([buf.subarray(keepFrom), more.subarray(0, got)]);
      base += keepFrom;
    }
  };
  const u32 = () => { need(4); const v = buf.readUInt32LE(pos - base); pos += 4; return v; };
  const u64 = () => { need(8); const v = Number(buf.readBigUInt64LE(pos - base)); pos += 8; return v; };
  const str = () => { const n = u64(); need(n); const s = buf.toString('utf8', pos - base, pos - base + n); pos += n; return s; };
  const SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const scalar = (t) => {
    const sz = SIZES[t];
    need(sz);
    const o = pos - base;
    const v = t === 0 ? buf.readUInt8(o) : t === 1 ? buf.readInt8(o) : t === 2 ? buf.readUInt16LE(o) : t === 3 ? buf.readInt16LE(o)
      : t === 4 ? buf.readUInt32LE(o) : t === 5 ? buf.readInt32LE(o) : t === 6 ? buf.readFloatLE(o) : t === 7 ? buf.readUInt8(o) !== 0
        : t === 10 ? Number(buf.readBigUInt64LE(o)) : t === 11 ? Number(buf.readBigInt64LE(o)) : buf.readDoubleLE(o);
    pos += sz;
    return v;
  };
  try {
    need(4);
    if (buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('not a GGUF file');
    pos = 4;
    const version = u32();
    if (version < 2) throw new Error(`GGUF version ${version} is too old`);
    u64(); // tensor count
    const kvCount = u64();
    const kv = {};
    for (let i = 0; i < kvCount; i++) {
      const key = str();
      const type = u32();
      if (type === 8) kv[key] = str();
      else if (type === 9) {
        const et = u32(), n = u64();
        if (et === 8) { for (let j = 0; j < n; j++) { const s = str(); if (n <= 64) (kv[key] ||= []).push(s); } if (n > 64) kv[key] = { length: n }; }
        else if (SIZES[et]) { if (n <= 64) { kv[key] = []; for (let j = 0; j < n; j++) kv[key].push(scalar(et)); } else { need(0); pos += SIZES[et] * n; kv[key] = { length: n }; } }
        else throw new Error(`unknown GGUF array type ${et}`);
      } else if (SIZES[type]) kv[key] = scalar(type);
      else throw new Error(`unknown GGUF type ${type}`);
    }
    return kv;
  } finally { fs.closeSync(fd); }
}

/** The details Duet shows and tunes with, from a GGUF's metadata. */
function ggufInfo(file, mmproj) {
  const kv = readGguf(file);
  const arch = kv['general.architecture'] || '';
  const k = (s) => kv[`${arch}.${s}`];
  const tpl = String(kv['tokenizer.chat_template'] || '');
  const sampling = {};
  for (const [from, to] of [['temp', 'temperature'], ['top_k', 'top_k'], ['top_p', 'top_p'], ['min_p', 'min_p'], ['repetition_penalty', 'repeat_penalty']]) {
    const v = kv[`general.sampling.${from}`];
    if (typeof v === 'number') sampling[to] = Math.round(v * 1000) / 1000;
  }
  const caps = ['completion'];
  if (/tools|tool_call/i.test(tpl)) caps.push('tools');
  if (/enable_thinking|<think>|reasoning/i.test(tpl)) caps.push('thinking');
  if (mmproj) caps.push('vision');
  return {
    arch,
    name: kv['general.name'] || kv['general.basename'] || null,
    maxCtx: Number(k('context_length')) || null,
    layers: Number(k('block_count')) || null,
    experts: Number(k('expert_count')) || 0,
    expertsUsed: Number(k('expert_used_count')) || 0,
    params: kv['general.size_label'] || null,
    sampling,
    capabilities: caps,
  };
}

// ---------- the manager ----------
class LlamaCpp {
  /**
   * @param {{dir: string, getSettings: () => object}} o dir: Duet's data folder
   */
  constructor({ dir, getSettings }) {
    this.dir = dir;
    this.getSettings = getSettings;
    // Manual start (Matrix → localManualStart, on by default): only you turn the model on (Power, Load, speed test).
    // Nothing in the background (titles, suggestions, the memory loop, recall) may start it; once you turn it off,
    // or the keep-loaded time runs out, it stays off until you turn it on again.
    this.armed = false;
    this.onOff = () => {};
    this.home = path.join(dir, 'llama.cpp');
    this.logFile = path.join(dir, 'llama-server.log');
    this.pidFile = path.join(this.home, 'server.pid');
    this.proc = null;       // the running llama-server
    this.sig = null;        // the load settings it was started with
    this.port = null;
    this.model = null;      // the model entry it serves
    this.starting = null;   // a start in progress (promise)
    this.idle = null;       // keep-loaded timer
    this.expires = null;
    this.vram = 0;
    this.helpCache = new Map();
    this.killOrphan();
  }

  s() { return this.getSettings() || {}; }

  // ---------- program ----------
  /** llama-server.exe: the one you set, else Duet's own copy. */
  exe() {
    const custom = String(this.s().llamaPath || '').trim();
    if (custom) return custom;
    const own = path.join(this.home, 'bin', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    return own;
  }
  installed() { try { return fs.statSync(this.exe()).isFile(); } catch { return false; } }
  version() {
    try { return JSON.parse(fs.readFileSync(path.join(this.home, 'version.json'), 'utf8')); } catch { /* custom or none */ }
    return null;
  }

  /** What the program supports (older builds name a few options differently). Cached per file and date. */
  async flags() {
    const exe = this.exe();
    let key = exe;
    try { key += ':' + fs.statSync(exe).mtimeMs; } catch { /* missing */ }
    if (this.helpCache.has(key)) return this.helpCache.get(key);
    const r = await run(exe, ['--help'], { timeout: 20000 });
    const text = r.out + r.err;
    const f = {
      loadMode: /--load-mode/.test(text), mlock: /--mlock\b/.test(text), fit: /--fit\b/.test(text), cpuMoe: /--n-cpu-moe/.test(text),
      noUi: /--no-ui\b/.test(text), jinja: /--jinja/.test(text), ok: /--ctx-size|-c,/.test(text), kvUnified: /--kv-unified/.test(text),
    };
    const v = /version:\s*([^\r\n]+)/.exec((await run(exe, ['--version'], { timeout: 20000 })).err + '') || null;
    f.version = v ? v[1].trim() : null;
    // Every option this build has, for the Control panel and for applying its overrides.
    f.catalog = require('./llama-flags').parseHelp(text);
    this.helpCache.set(key, f);
    return f;
  }

  /** The graphics card: NVIDIA (with the CUDA version its driver supports), or none. */
  async gpu() {
    const r = await run('nvidia-smi', [], { timeout: 15000 });
    if (!r.ok) return { vendor: null };
    const cuda = /CUDA (?:UMD )?Version:\s*([\d.]+)/.exec(r.out);
    const q = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { timeout: 15000 });
    const [name, mem] = (q.out.split(/\r?\n/)[0] || '').split(',').map((x) => x.trim());
    return { vendor: 'nvidia', cuda: cuda ? Number(cuda[1]) : 0, name: name || null, memMiB: Number(mem) || 0 };
  }
  async gpuUsedMiB() {
    const r = await run('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 15000 });
    const [used, total] = (r.out.split(/\r?\n/)[0] || '').split(',').map((x) => Number(x.trim()));
    return { used: used || 0, total: total || 0 };
  }

  /** Picks the right files from the newest llama.cpp build for this PC. */
  async latest() {
    const r = await fetch(RELEASES(), { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Duet' } });
    if (!r.ok) throw new LlamaError(`Couldn't check llama.cpp releases (${r.status}).`);
    const list = await r.json();
    const gpu = await this.gpu();
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    for (const rel of Array.isArray(list) ? list : [list]) {
      if (!/^b\d+$/.test(rel.tag_name || '')) continue;
      const assets = rel.assets || [];
      const find = (re) => assets.find((a) => re.test(a.name));
      let main = null, cudart = null, backend = null;
      if (gpu.vendor === 'nvidia') {
        // The newest CUDA build the driver can run.
        const cudas = assets.map((a) => new RegExp(`^llama-${rel.tag_name}-bin-win-cuda-([\\d.]+)-${arch}\\.zip$`).exec(a.name)).filter(Boolean)
          .map((m) => Number(m[1])).filter((v) => !gpu.cuda || v <= gpu.cuda + 1e-9).sort((a, b) => b - a);
        if (cudas.length) {
          const v = cudas[0];
          main = find(new RegExp(`^llama-${rel.tag_name}-bin-win-cuda-${v}-${arch}\\.zip$`));
          cudart = find(new RegExp(`^cudart-llama-bin-win-cuda-${v}-${arch}\\.zip$`));
          backend = `CUDA ${v}`;
          if (!cudart) continue; // still uploading (no CUDA runtime yet): use the build before it
        }
      }
      if (!main) { main = find(new RegExp(`^llama-${rel.tag_name}-bin-win-vulkan-${arch}\\.zip$`)); backend = 'Vulkan'; }
      if (!main) { main = find(new RegExp(`^llama-${rel.tag_name}-bin-win-cpu-${arch}\\.zip$`)); backend = 'CPU'; }
      if (main) return { build: rel.tag_name, backend, files: [main, cudart].filter(Boolean).map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size })) };
    }
    throw new LlamaError('No llama.cpp build for this PC was found.');
  }

  /** Downloads and unpacks the newest llama.cpp build into Duet's folder. */
  async install(onProgress, signal) {
    if (process.platform !== 'win32') throw new LlamaError('Installing llama.cpp is built in on Windows. Elsewhere, set the path to your llama-server.');
    const rel = await this.latest();
    const dl = path.join(this.home, '_download');
    const fresh = path.join(this.home, 'bin-new');
    fs.mkdirSync(dl, { recursive: true });
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.mkdirSync(fresh, { recursive: true });
    const total = rel.files.reduce((n, f) => n + (f.size || 0), 0);
    let before = 0;
    for (const f of rel.files) {
      const zip = path.join(dl, f.name);
      await download(f.url, zip, { signal, onProgress: (p) => onProgress?.({ status: `Downloading ${f.name}`, completed: before + p.completed, total: total || p.total }) });
      before += f.size || 0;
      onProgress?.({ status: `Unpacking ${f.name}`, completed: before, total });
      // Windows' own tar (bsdtar) unpacks zip files; another tar on the PATH (Git's) can't.
      const r = await run(TAR(), ['-xf', zip, '-C', fresh], { timeout: 10 * 60000 });
      if (!r.ok) throw new LlamaError(`Couldn't unpack ${f.name}.`, { detail: r.err });
    }
    const exe = findFile(fresh, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    if (!exe) throw new LlamaError('The download has no llama-server in it.');
    // Swap in the new build (the running server holds the old files open).
    await this.stop();
    const bin = path.join(this.home, 'bin');
    fs.rmSync(path.join(this.home, 'bin-old'), { recursive: true, force: true });
    if (fs.existsSync(bin)) fs.renameSync(bin, path.join(this.home, 'bin-old'));
    const exeDir = path.dirname(exe);
    if (exeDir !== fresh) { // files were inside a folder in the zip: move them up, keep the CUDA libraries next to them
      for (const n of fs.readdirSync(fresh)) if (path.join(fresh, n) !== exeDir) fs.renameSync(path.join(fresh, n), path.join(exeDir, n));
      fs.renameSync(exeDir, bin);
      fs.rmSync(fresh, { recursive: true, force: true });
    } else fs.renameSync(fresh, bin);
    fs.rmSync(path.join(this.home, 'bin-old'), { recursive: true, force: true });
    fs.rmSync(dl, { recursive: true, force: true });
    const info = { build: rel.build, backend: rel.backend, installedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(this.home, 'version.json'), JSON.stringify(info));
    this.helpCache.clear();
    onProgress?.({ status: 'success', completed: total, total });
    return info;
  }

  // ---------- models ----------
  modelsDir() { return String(this.s().llamaModelsDir || '').trim() || path.join(this.dir, 'models'); }
  ollamaDir() { return process.env.OLLAMA_MODELS || path.join(HOME, '.ollama', 'models'); }

  /** Every model Duet can run: its own folder first, then Ollama's downloads. [{name, path, mmproj, size, source}] */
  /** The model files on disk. The scan reads every folder, so it is kept for a few seconds: the status refresh and
   *  each local request used to rescan (synchronously, twice per refresh). Adding or deleting a model here clears it. */
  models() {
    const key = `${this.modelsDir()}|${this.s().llamaUseOllamaModels !== false ? this.ollamaDir() : ''}`;
    if (this.modelsCache && this.modelsCache.key === key && Date.now() - this.modelsCache.at < 8000) return this.modelsCache.list.slice();
    const list = this.scanModels();
    this.modelsCache = { key, at: Date.now(), list };
    return list.slice();
  }
  forgetModels() { this.modelsCache = null; }
  scanModels() {
    const out = [];
    const seen = new Set();
    const add = (m) => { if (!seen.has(m.name)) { seen.add(m.name); out.push(m); } };
    for (const m of scanGgufDir(this.modelsDir())) add({ ...m, source: 'duet' });
    if (this.s().llamaUseOllamaModels !== false) for (const m of scanOllama(this.ollamaDir())) add({ ...m, source: 'ollama' });
    return out;
  }
  resolve(name) {
    if (!name) return null;
    const list = this.models();
    return list.find((m) => m.name === name) || list.find((m) => m.name === `${name}:latest`)
      || (fs.existsSync(name) && /\.gguf$/i.test(name) ? { name, path: name, mmproj: findMmproj(path.dirname(name)), size: fs.statSync(name).size, source: 'file' } : null);
  }
  info(name) {
    const m = this.resolve(name);
    if (!m) return null;
    const i = ggufInfo(m.path, m.mmproj);
    return { ...i, file: m.path, mmproj: m.mmproj, size: m.size, source: m.source, quant: quantOf(m.name) || quantOf(m.path) };
  }
  deleteModel(name) {
    const m = this.resolve(name);
    if (!m) throw new LlamaError(`${name} wasn't found.`);
    if (m.source !== 'duet') throw new LlamaError("Only models in Duet's own folder can be deleted here.", { hint: m.source === 'ollama' ? 'This one belongs to Ollama: delete it with `ollama rm` if you have Ollama, or from its folder.' : undefined });
    if (this.model?.path === m.path) throw new LlamaError('Release the model first.');
    this.forgetModels();
    for (const p of m.parts || [m.path]) fs.rmSync(p, { force: true });
    const dir = path.dirname(m.path);
    if (m.mmproj && !fs.readdirSync(dir).some((n) => /\.gguf$/i.test(n) && !/mmproj/i.test(n))) fs.rmSync(m.mmproj, { force: true });
    return true;
  }

  /**
   * Searches every model on Hugging Face. GGUF repos (what llama.cpp runs) come first; when none match, the original
   * models are returned (opening one lists its GGUF versions). uncensored: only abliterated / uncensored / Heretic
   * builds, found by searching each of those words together with the query.
   */
  async hfSearch({ query = '', sort = 'downloads', uncensored = false, limit = 40 } = {}) {
    HF_TOKEN = String(this.s().hfToken || '').trim();
    const q0 = String(query || '').trim().replace(/\s+/g, ' ');
    const by = HF_SORTS[sort] || 'downloads';
    const ask = async (search, gguf, n) => {
      const u = new URL(`${HF()}/api/models`);
      if (search) u.searchParams.set('search', search);
      if (gguf) u.searchParams.set('filter', 'gguf');
      u.searchParams.set('sort', by); u.searchParams.set('direction', '-1'); u.searchParams.set('limit', String(n));
      for (const f of ['downloads', 'likes', 'lastModified', 'gated', 'tags', 'pipeline_tag', 'trendingScore']) u.searchParams.append('expand[]', f);
      const r = await fetch(u, { headers: hfHeaders(u.toString()) });
      if (!r.ok) throw new LlamaError(`Hugging Face search answered ${r.status}.`);
      return r.json();
    };
    const { UNCENSORED_RE } = require('./model-catalog');
    let gguf = true;
    let rows;
    if (uncensored) {
      const lists = await Promise.all(UNCENSORED_TERMS.map((t) => ask(q0 ? `${q0} ${t}` : t, true, limit).catch(() => [])));
      rows = lists.flat();
    } else {
      rows = await ask(q0, true, limit);
      if (!rows.length && q0) { rows = await ask(q0, false, limit); gguf = false; }
    }
    const seen = new Set();
    const key = { downloads: 'downloads', trendingScore: 'trendingScore', likes: 'likes', lastModified: 'lastModified' }[by];
    const out = rows.filter((m) => m?.id && !seen.has(m.id) && seen.add(m.id))
      .filter((m) => !uncensored || UNCENSORED_RE.test(m.id))
      .sort((a, b) => (key === 'lastModified' ? String(b.lastModified).localeCompare(String(a.lastModified)) : (b[key] || 0) - (a[key] || 0)))
      .slice(0, limit)
      .map((m) => {
        const tags = m.tags || [];
        const base = (tags.find((t) => t.startsWith('base_model:') && !/^base_model:(quantized|finetune|adapter|merge):/.test(t)) || '').replace(/^base_model:/, '') || null;
        return {
          id: m.id, downloads: m.downloads || 0, likes: m.likes || 0, updated: m.lastModified || null,
          gated: !!m.gated && m.gated !== 'false', gguf: tags.includes('gguf'), uncensored: UNCENSORED_RE.test(m.id),
          vision: /image-text-to-text/.test(m.pipeline_tag || '') || tags.includes('image-text-to-text'),
          params: (/(?:^|[-_])(\d+(?:\.\d+)?)[bB](?=$|[-_])/.exec(m.id.split('/')[1]) || [])[1] || null, base,
        };
      });
    return { query: q0, gguf, results: out };
  }

  /** The GGUF files in a Hugging Face repo: [{file, size, quant, mmproj}]. Accepts "user/repo" or a huggingface.co link. */
  async hfFiles(repo) {
    HF_TOKEN = String(this.s().hfToken || '').trim();
    const r0 = parseRepo(repo);
    if (!r0) throw new LlamaError('Type a Hugging Face repo like unsloth/Qwen3-30B-A3B-GGUF.');
    const treeUrl = `${HF()}/api/models/${r0}/tree/main?recursive=1`;
    const r = await fetch(treeUrl, { headers: hfHeaders(treeUrl) });
    if (r.status === 404 || r.status === 401) throw new LlamaError(`${r0} wasn't found on Hugging Face (or needs a sign-in).`);
    if (!r.ok) throw new LlamaError(`Hugging Face answered ${r.status}.`);
    const infoUrl = `${HF()}/api/models/${r0}`;
    const info = await fetch(infoUrl, { headers: hfHeaders(infoUrl) }).then((x) => (x.ok ? x.json() : {})).catch(() => ({}));
    const gated = !!info.gated && info.gated !== 'false';
    const files = (await r.json()).filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path));
    // An original model (safetensors) can't run in llama.cpp as it is: list the GGUF versions people made of it.
    if (!files.length) {
      const qUrl = `${HF()}/api/models?filter=${encodeURIComponent(`base_model:quantized:${r0}`)}&sort=downloads&direction=-1&limit=20&expand[]=downloads&expand[]=likes&expand[]=lastModified&expand[]=tags`;
      const quantized = await fetch(qUrl, { headers: hfHeaders(qUrl) }).then((x) => (x.ok ? x.json() : [])).catch(() => []);
      const { UNCENSORED_RE } = require('./model-catalog');
      return { repo: r0, files: [], gated, quantized: quantized.filter((m) => (m.tags || []).includes('gguf')).map((m) => ({ id: m.id, downloads: m.downloads || 0, likes: m.likes || 0, updated: m.lastModified || null, uncensored: UNCENSORED_RE.test(m.id) })) };
    }
    const grouped = new Map();
    for (const f of files) {
      const split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(f.path);
      const key = split ? `${split[1]}.gguf` : f.path;
      const g = grouped.get(key) || { file: key, parts: [], size: 0, mmproj: /mmproj/i.test(f.path) };
      g.parts.push(f.path);
      g.size += f.lfs?.size || f.size || 0;
      grouped.set(key, g);
    }
    return { repo: r0, gated, files: [...grouped.values()].map((g) => ({ ...g, parts: g.parts.sort(), quant: quantOf(g.file) })).sort((a, b) => a.mmproj - b.mmproj || a.size - b.size) };
  }

  /** Downloads one model (all its parts) from Hugging Face into Duet's models folder, plus the repo's vision file. */
  async hfDownload(repo, file, onProgress, signal) {
    const { files } = await this.hfFiles(repo); // also reads the token
    const entry = files.find((f) => f.file === file || f.parts.includes(file));
    if (!entry) throw new LlamaError(`${file} isn't in ${repo}.`);
    const dir = path.join(this.modelsDir(), ...parseRepo(repo).split('/'));
    fs.mkdirSync(dir, { recursive: true });
    const todo = [...entry.parts];
    const mm = !entry.mmproj && files.filter((f) => f.mmproj).sort((a, b) => (/f16/i.test(b.file) - /f16/i.test(a.file)) || a.size - b.size)[0];
    if (mm && !findMmproj(dir)) todo.push(...mm.parts);
    const total = entry.size + (mm && !findMmproj(dir) ? mm.size : 0);
    let before = 0;
    for (const p of todo) {
      const dest = path.join(dir, path.basename(p));
      let size = 0;
      await download(`${HF()}/${parseRepo(repo)}/resolve/main/${p.split('/').map(encodeURIComponent).join('/')}`, dest, {
        signal, onProgress: (x) => { size = x.total; onProgress?.({ status: `Downloading ${path.basename(p)}`, completed: before + x.completed, total }); },
      });
      before += size;
    }
    onProgress?.({ status: 'success', completed: total, total });
    this.forgetModels(); // the new file shows straight away
    return { name: path.relative(this.modelsDir(), path.join(dir, path.basename(entry.parts[0]))).split(path.sep).join('/') };
  }

  // ---------- the server ----------
  get url() { return this.port ? `http://127.0.0.1:${this.port}` : null; }
  running() { return !!(this.proc && this.proc.exitCode == null && this.ready); }

  /** The llama-server options for a model and the current settings. */
  async args(model, port) {
    const s = this.s();
    const f = await this.flags();
    const n = (v) => (v === '' || v == null || v === 'auto' || !Number.isFinite(Number(v)) ? null : Number(v));
    const a = ['-m', model.path, '--host', '127.0.0.1', '--port', String(port), '-c', String(Math.max(2048, n(s.localCtx) || 32768)),
    ];
    // Two slots sharing one context (--kv-unified): a background job (reflection, choosing a name, reading in a new
    // memory snapshot) runs in the second instead of making your message wait. Without --kv-unified llama-server splits
    // the context between the slots (each would get half), so older builds get one slot.
    const slots = f.kvUnified ? Math.min(4, Math.max(1, n(s.llamaSlots) || 2)) : 1;
    a.push('-np', String(slots));
    if (slots > 1) a.push('--kv-unified');
    if (f.noUi) a.push('--no-ui');
    if (f.jinja) a.push('--jinja');
    if (model.mmproj && s.localVision !== false) a.push('--mmproj', model.mmproj);
    const ngl = n(s.localGpuLayers), moe = n(s.localCpuMoe);
    if (moe != null && f.cpuMoe) { a.push('-ngl', String(ngl ?? 999), '--n-cpu-moe', String(moe)); if (f.fit) a.push('--fit', 'off'); }
    else if (ngl != null) { a.push('-ngl', String(ngl)); if (f.fit) a.push('--fit', 'off'); }
    if (n(s.localBatch)) a.push('-b', String(n(s.localBatch)));
    if (n(s.localUbatch)) a.push('-ub', String(n(s.localUbatch)));
    if (n(s.localThreads)) a.push('-t', String(n(s.localThreads)));
    if (n(s.localThreadsBatch)) a.push('-tb', String(n(s.localThreadsBatch)));
    if (['on', 'off', 'auto'].includes(s.localFlashAttn)) a.push('-fa', s.localFlashAttn);
    // f16 is llama-server's own default; the Matrix's other choices are passed on (bf16 was silently dropped before).
    if (['q8_0', 'q4_0', 'bf16'].includes(s.localKvType)) a.push('-ctk', s.localKvType, '-ctv', s.localKvType);
    if (s.localMlock !== false) a.push(...(f.loadMode ? ['--load-mode', 'mlock'] : f.mlock ? ['--mlock'] : []));
    const p = s.localParams || {};
    if (n(p.main_gpu) != null) a.push('-mg', String(n(p.main_gpu)));
    a.push(...splitArgs(s.llamaExtraArgs));
    // Control panel: any llama-server option, set by you, replaces Duet's own value for it.
    if (s.llamaFlags && Object.keys(s.llamaFlags).length && f.catalog) return require('./llama-flags').applyOverrides(a, s.llamaFlags, f.catalog);
    return a;
  }

  /** The exact command line the next start would use (Control panel preview). */
  async commandLine(name) {
    const model = this.resolve(name);
    if (!model) return null;
    const args = await this.args(model, Number(this.s().llamaPort) || this.port || 8079);
    return [this.exe(), ...args].map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ');
  }

  /** Live server state for the Control panel: /props, /slots and /metrics (each may be off in the server). */
  async live() {
    if (!this.running()) return { running: false };
    const get = async (p, text) => { try { const r = await fetch(`${this.url}${p}`); if (!r.ok) return null; return text ? r.text() : r.json(); } catch { return null; } };
    const [props, slots, metrics] = await Promise.all([get('/props'), get('/slots'), get('/metrics', true)]);
    return { running: true, url: this.url, model: this.model?.name, props, slots, metrics, vram: this.vram };
  }

  /**
   * Makes sure llama-server is running the model with the current settings: starts it, or restarts it if a
   * load setting changed. Returns its address.
   */
  manual() { return this.s().localManualStart !== false; }
  /** You turned the model on: it may start (and restart for new settings) until you turn it off. */
  arm() { this.armed = true; }
  /** You turned it off (or it unloaded after the keep-loaded time): background work can't start it again. */
  disarm() { if (!this.armed) return; this.armed = false; try { this.onOff(); } catch { /* listener */ } }
  /** Just before a self-update restart: notes whether the model is on, so the new version comes back the same. */
  rememberArmed(file) { try { fs.writeFileSync(file, JSON.stringify({ armed: !!this.armed, at: Date.now() })); } catch { /* best-effort */ } }
  /** At startup: restores a creator's on switch from just before an update restart (once, within 30 minutes: Duet may wait up to 15 for the end of an answer). */
  restoreArmed(file, { now = Date.now(), maxAgeMs = 30 * 60e3 } = {}) {
    let note = null;
    try { note = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none or damaged */ }
    try { fs.rmSync(file, { force: true }); } catch { /* gone */ }
    if (!note?.armed || !(now - Number(note.at) <= maxAgeMs)) return false;
    this.arm();
    return true;
  }
  /** Calls take turns: two at once could start two servers. */
  ensure(name) {
    const run = (this.ensureChain || Promise.resolve()).catch(() => {}).then(() => this.ensureNow(name));
    this.ensureChain = run.catch(() => {});
    return run;
  }
  /** A request is running: the keep-loaded timer must not stop the server under it. */
  begin() { this.busy = (this.busy || 0) + 1; clearTimeout(this.idle); }
  end() { this.busy = Math.max(0, (this.busy || 0) - 1); if (!this.busy) this.touch(); }

  async ensureNow(name) {
    if (this.starting) await this.starting.catch(() => {});
    const model = this.resolve(name);
    if (!model) throw new LlamaError(`The model "${name}" wasn't found.`, { hint: 'Pick one in Models → Local models, or download one from Hugging Face.' });
    if (!this.installed()) throw new LlamaError('llama.cpp is not installed.', { hint: 'Install it in Models → Local models.' });
    const sigArgs = await this.args(model, 0);
    const sig = JSON.stringify([this.exe(), sigArgs]);
    if (this.running() && sig === this.sig) { this.touch(); return this.url; }
    if (this.manual() && !this.armed && !this.running()) {
      throw new LlamaError('The local model is off.', { hint: 'Turn it on with Power (left rail) when you are ready.', detail: 'off' });
    }
    await this.stop();
    this.starting = this.start(model, sig).finally(() => { this.starting = null; });
    await this.starting;
    this.touch();
    return this.url;
  }

  async start(model, sig) {
    this.stopRequested = false;
    try { require('./exo-gpu-lock').assertGpuFree(this.s().exoGpuLock); } catch (e) { throw new LlamaError(e.message, { hint: e.hint }); } // Duet Matrix EXO's engine holds the GPU
    const port = await chosenPort(this.s().llamaPort);
    const args = await this.args(model, port);
    const before = (await this.gpuUsedMiB()).used;
    if (this.stopRequested) throw new LlamaError('Stopped.', { hint: 'aborted' });
    try { if (fs.statSync(this.logFile).size > 8 * 2 ** 20) fs.rmSync(this.logFile, { force: true }); } catch { /* none */ }
    const out = fs.openSync(this.logFile, 'a');
    fs.writeSync(out, `\n---- ${new Date().toISOString()} ${this.exe()} ${args.join(' ')}\n`);
    const exe = this.exe();
    const child = spawn(isScript(exe) ? q(exe) : exe, isScript(exe) ? args.map(q) : args, { stdio: ['ignore', out, out], windowsHide: true, shell: isScript(exe) });
    fs.closeSync(out);
    this.proc = child; this.port = port; this.sig = sig; this.model = model; this.ready = false; this.vram = 0;
    try { fs.mkdirSync(this.home, { recursive: true }); fs.writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, exe: this.exe() })); } catch { /* best-effort */ }
    let exited = null;
    child.once('exit', (code) => {
      exited = code ?? -1;
      if (this.proc === child) { this.proc = null; this.ready = false; this.port = null; this.model = null; }
      try { if (JSON.parse(fs.readFileSync(this.pidFile, 'utf8')).pid === child.pid) fs.rmSync(this.pidFile, { force: true }); } catch { /* gone */ }
    });
    child.once('error', (e) => { exited = e.message; });
    // A big model can take minutes to load (reading 40 GB from disk); /health says 503 until it's ready.
    const deadline = Date.now() + 15 * 60000;
    while (Date.now() < deadline) {
      await sleep(400);
      if (exited != null) {
        if (this.stoppedChild === child) throw new LlamaError('Stopped.', { hint: 'aborted' });
        const tail = logTail(this.logFile, 30);
        const oom = /out of memory|cudaMalloc failed|failed to allocate|CUDA error/i.test(tail);
        throw new LlamaError(oom ? 'llama.cpp stopped while loading the model: the graphics card ran out of memory.' : 'llama.cpp stopped while loading the model.', {
          hint: oom ? 'Lower the context size, keep more expert layers in system RAM, or run Auto-tune in Models → Configuration.' : 'Details are in llama-server.log in Duet\'s folder.',
          detail: tail,
        });
      }
      try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) { this.ready = true; break; } } catch { /* still starting */ }
    }
    if (!this.ready) { await this.stop(); throw new LlamaError('llama.cpp took over 15 minutes to load the model.'); }
    this.vram = Math.max(0, (await this.gpuUsedMiB()).used - before) * 2 ** 20;
    return port;
  }

  /** Keeps the model loaded for the keep-loaded time after the last use, then stops the server. */
  touch() {
    clearTimeout(this.idle);
    const ka = String(this.s().localKeepAlive || '30m');
    const m = /^(\d+(?:\.\d+)?)([smh])$/.exec(ka);
    if (ka === '-1' || !m) { this.expires = null; return; }
    const ms = Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5 }[m[2]];
    this.expires = Date.now() + ms;
    this.idle = setTimeout(() => { if (this.busy) this.touch(); else { this.disarm(); this.stop().catch(() => {}); } }, ms);
    this.idle.unref?.();
  }

  async stop() {
    clearTimeout(this.idle);
    this.expires = null;
    this.stopRequested = true; // a start still preparing gives up instead of spawning
    const child = this.proc;
    if (!child) return false;
    this.stoppedChild = child;
    this.proc = null; this.ready = false;
    if (child.exitCode == null) {
      if (process.platform === 'win32') await run('taskkill', ['/PID', String(child.pid), '/T', '/F']);
      else child.kill();
      for (let i = 0; i < 50 && child.exitCode == null; i++) await sleep(100);
    }
    this.port = null; this.model = null; this.sig = null;
    try { if (JSON.parse(fs.readFileSync(this.pidFile, 'utf8')).pid === child.pid) fs.rmSync(this.pidFile, { force: true }); } catch { /* gone */ }
    return true;
  }
  /** For app quit: stops the server without waiting. */
  stopNow() {
    const child = this.proc;
    if (!child || child.exitCode != null) return;
    try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else child.kill(); } catch { /* gone */ }
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* gone */ }
  }
  /** A server left running by a Duet that crashed: stop it so it doesn't hold the graphics card. */
  killOrphan() {
    try {
      const { pid, exe } = JSON.parse(fs.readFileSync(this.pidFile, 'utf8'));
      if (process.platform === 'win32') {
        const r = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).Path`], { windowsHide: true }).toString().trim();
        if (r && path.resolve(r).toLowerCase() === path.resolve(exe).toLowerCase()) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      }
      fs.rmSync(this.pidFile, { force: true });
    } catch { /* nothing left over */ }
  }

  /** What's loaded now (for the Models panel). */
  loaded() {
    if (!this.running() || !this.model) return [];
    return [{ name: this.model.name, size: this.model.size, vram: Math.min(this.vram, this.model.size * 1.2), expires: this.expires ? new Date(this.expires).toISOString() : '2318-01-01T00:00:00Z', ctx: Number(this.s().localCtx) || null }];
  }

  // ---------- auto-tune ----------
  /**
   * Finds the fastest split for the current context size: for mixture-of-experts models, how many layers' expert
   * weights stay in system RAM (fewer = more on the GPU, until it no longer fits); for others, how many layers go
   * on the GPU. Each step loads the model and measures reading a ~3,000-token prompt and writing 160 tokens.
   * @returns {{best: object, results: object[], setting: string, value: number}}
   */
  async autotune(name, { onProgress, signal, apply } = {}) {
    const info = this.info(name);
    if (!info) throw new LlamaError(`The model "${name}" wasn't found.`);
    const moe = info.experts > 0 && (await this.flags()).cpuMoe;
    const L = info.layers || 40;
    const setting = moe ? 'localCpuMoe' : 'localGpuLayers';
    const results = [];
    const tried = new Map();
    const measure = async (v) => {
      if (tried.has(v)) return tried.get(v);
      if (signal?.aborted) throw new LlamaError('Stopped.', { hint: 'aborted' });
      onProgress?.({ status: `Trying ${moe ? `${v} layers' experts in system RAM` : `${v} layers on the GPU`}…`, step: results.length + 1 });
      apply({ [setting]: v, ...(moe ? { localGpuLayers: 'auto' } : {}) });
      let r;
      try {
        await this.ensure(name);
        // Two measurements, keeping the better of each: one can be thrown off by something else on the PC.
        const a = await benchOnce(this.url, signal), b = await benchOnce(this.url, signal);
        r = { readTps: Math.max(a.readTps, b.readTps), writeTps: Math.max(a.writeTps, b.writeTps), promptTokens: a.promptTokens };
        const g = await this.gpuUsedMiB();
        r.freeMiB = g.total - g.used;
      } catch (e) {
        if (signal?.aborted || e.hint === 'aborted') throw e;
        r = { failed: true, error: e.message };
        await this.stop();
      }
      const row = { value: v, ...r };
      results.push(row);
      tried.set(v, row);
      onProgress?.({ status: r.failed ? `${v}: didn't fit` : `${v}: writes ${r.writeTps} tok/s, reads ${r.readTps} tok/s, ${(r.freeMiB / 1024).toFixed(1)} GB of GPU memory free`, row });
      return row;
    };
    // A setting spills when it doesn't load, or Windows starts moving GPU memory into system RAM (writing collapses).
    const good = (r, best) => r && !r.failed && (!best || r.writeTps >= best.writeTps * 0.6);
    let best = null;
    if (moe) {
      // Start with half the experts in RAM and move down (more on the GPU) in steps of 3, then refine.
      let v = Math.ceil(L / 2), last = null;
      while (v >= 0) {
        const r = await measure(v);
        if (!good(r, best)) break;
        if (!best || r.writeTps > best.writeTps) best = r;
        last = v; v -= 3;
      }
      if (last != null) for (let x = last - 1; x > Math.max(-1, last - 3); x--) { const r = await measure(x); if (!good(r, best)) break; }
    } else {
      // Most layers on the GPU first; keep going while it gets faster (one that spills into shared memory is slow).
      let bestW = 0;
      for (const v of [L + 1, Math.round(L * 0.85), Math.round(L * 0.7), Math.round(L * 0.5), Math.round(L * 0.25), 0]) {
        const r = await measure(v);
        if (r.failed) continue;
        if (r.writeTps < bestW * 0.9) break; // slower than one already measured: fewer layers won't help
        bestW = Math.max(bestW, r.writeTps);
      }
    }
    // Fastest writing among settings that read prompts at least 75% as fast as the best reader.
    const fits = results.filter((r) => good(r, null) && r.writeTps >= Math.max(...results.filter((x) => !x.failed).map((x) => x.writeTps)) * 0.6);
    if (!fits.length) throw new LlamaError('No setting fit on this PC. Try a smaller context size.');
    const maxRead = Math.max(...fits.map((r) => r.readTps));
    best = fits.filter((r) => r.readTps >= maxRead * 0.75).sort((a, b) => b.writeTps - a.writeTps)[0];
    // One step back from the edge: right where the GPU is full, another app taking a little memory pushes the model
    // into Windows' shared memory and it slows to a crawl. One more layer in system RAM costs little and avoids that.
    const step = moe ? 1 : -1;
    const edge = fits.every((r) => (moe ? r.value >= best.value : r.value <= best.value)) && results.some((r) => (moe ? r.value < best.value : r.value > best.value) && !fits.includes(r));
    if (edge) {
      const back = (await measure(best.value + step));
      if (good(back, null) && back.writeTps >= best.writeTps * 0.9 && back.readTps >= maxRead * 0.6) best = back;
    }
    apply({ [setting]: best.value, ...(moe ? { localGpuLayers: 'auto' } : {}) });
    await this.stop();
    return { best, results, setting, value: best.value };
  }
}

// ---------- helpers ----------
/** One measurement: a ~3,000-token prompt (new each time, so it's really read), 160 tokens written. */
async function benchOnce(url, signal) {
  const topics = ['engraving anodised aluminium', 'a CNC router on hardwood', 'a stepper motor driver', 'extruder calibration', 'CO2 laser lenses', 'air assist', 'raster G-code', 'material test grids'];
  let doc = `Note set ${Date.now()}.\n`;
  for (let i = 0; doc.length < 12000; i++) doc += `Section ${i + 1}: ${topics[i % topics.length]}. The operator records power, speed, passes, focus height and line interval, the result, and what to change next time.\n`;
  const r = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ messages: [{ role: 'user', content: `${doc}\nSummarise these notes as a checklist.` }], max_tokens: 160, temperature: 0, stream: false, chat_template_kwargs: { enable_thinking: false } }),
  });
  const j = await r.json();
  const t = j.timings || {};
  if (!t.predicted_per_second) throw new LlamaError(j.error?.message || 'No timing figures came back.');
  return { readTps: Math.round(t.prompt_per_second || 0), writeTps: Math.round((t.predicted_per_second || 0) * 10) / 10, promptTokens: t.prompt_n };
}

/**
 * Downloads a URL to a file with progress. Big files from servers that allow partial requests come down in 256 MB
 * pieces over several connections at once (Hugging Face's CDN gives each connection only a few MB/s), into one
 * pre-sized file; finished pieces are recorded so a stopped download resumes. Others use one connection and resume
 * a .partial file.
 */
async function download(url, dest, { signal, onProgress, connections = Number(process.env.DUET_DL_CONNECTIONS) || 16 } = {}) {
  try { if (fs.statSync(dest).size > 0) { onProgress?.({ completed: fs.statSync(dest).size, total: fs.statSync(dest).size }); return dest; } } catch { /* not there yet */ }
  const probe = await fetch(url, { headers: hfHeaders(url, { range: 'bytes=0-0' }), signal, redirect: 'follow' });
  if (probe.status === 401 || probe.status === 403) {
    try { await probe.body?.cancel(); } catch { /* nothing to read */ }
    throw new LlamaError(`${path.basename(dest)} is in a gated repo.`, { hint: HF_TOKEN
      ? 'Your Hugging Face token was refused: open the model page on huggingface.co, accept its license with the same account, then try again.'
      : 'Open the model page on huggingface.co and accept its license, then paste a Hugging Face read token in Models → Local models and try again.' });
  }
  const total = Number((/\/(\d+)$/.exec(probe.headers.get('content-range') || '') || [])[1]) || 0;
  try { await probe.body?.cancel(); } catch { /* nothing to read */ }
  const minParallel = Number(process.env.DUET_DL_MIN_PARALLEL) || 64 * 2 ** 20;
  if (probe.status === 206 && total >= minParallel && connections > 1) return downloadParallel(url, dest, total, { signal, onProgress, connections });
  return downloadOne(url, dest, { signal, onProgress });
}

/**
 * GET with a Range header on a connection of its own, following redirects. Resolves with the response (a stream)
 * and the final URL. Node's fetch shares one connection between requests to a server, which defeats downloading in
 * parallel when the server limits each connection's speed.
 */
function rangeGet(url, range, signal, hops = 0) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LlamaError('Stopped.', { hint: 'aborted' }));
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const req = mod.get(url, { agent: false, headers: hfHeaders(url, { range }) }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 8) {
        res.resume();
        return resolve(rangeGet(new URL(res.headers.location, url).toString(), range, signal, hops + 1));
      }
      resolve({ res, url });
    });
    req.on('error', reject);
    // A connection that goes silent (CDN hiccup) would otherwise hang the whole download forever: after 60 s with no
    // data it is dropped, and the piece is retried from where it stopped.
    req.setTimeout(Number(process.env.DUET_DL_STALL_MS) || 60000, () => req.destroy(new Error('connection stalled')));
    signal?.addEventListener('abort', () => req.destroy(new LlamaError('Stopped.', { hint: 'aborted' })), { once: true });
  });
}

async function downloadParallel(url, dest, total, { signal, onProgress, connections }) {
  const part = `${dest}.partial`, stateFile = `${dest}.partial.json`;
  const CHUNK = Number(process.env.DUET_DL_CHUNK) || 256 * 2 ** 20;
  let state = null;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (state.total !== total || !fs.existsSync(part)) state = null; } catch { /* fresh */ }
  if (!state) {
    state = { total, chunks: [] };
    for (let s = 0; s < total; s += CHUNK) state.chunks.push({ start: s, end: Math.min(total, s + CHUNK) - 1, done: 0 });
    const fd0 = fs.openSync(part, 'w'); fs.ftruncateSync(fd0, total); fs.closeSync(fd0);
  }
  const fd = fs.openSync(part, 'r+');
  const saveState = () => { try { fs.writeFileSync(stateFile, JSON.stringify(state)); } catch { /* next time */ } };
  let lastSent = 0, lastSaved = 0;
  const report = () => {
    const now = Date.now();
    if (now - lastSent > 300) { lastSent = now; onProgress?.({ completed: state.chunks.reduce((n, c) => n + c.done, 0), total }); }
    if (now - lastSaved > 2000) { lastSaved = now; saveState(); }
  };
  const queue = state.chunks.filter((c) => c.start + c.done <= c.end);
  let failure = null;
  let direct = null; // the CDN address the first request went to (saves a redirect per piece)
  const worker = async () => {
    while (queue.length && !failure) {
      const c = queue.shift();
      for (let attempt = 1, lastDone = c.done; c.start + c.done <= c.end; attempt++) {
        if (c.done > lastDone) { attempt = 1; lastDone = c.done; } // it made progress: count afresh
        if (signal?.aborted) { failure = new LlamaError('Stopped.', { hint: 'aborted' }); return; }
        try {
          // Hugging Face sends each request on to its CDN with a signed link that expires: start from the original
          // address again when the CDN refuses (403/410).
          const { res: r, url: got } = await rangeGet(direct || url, `bytes=${c.start + c.done}-${c.end}`, signal);
          if ((r.statusCode === 403 || r.statusCode === 410) && direct) { r.resume(); direct = null; throw new Error('link expired'); }
          if (r.statusCode !== 206) { r.resume(); throw new Error(`server answered ${r.statusCode}`); }
          direct ||= got;
          for await (const chunk of r) {
            const buf = Buffer.from(chunk);
            const room = c.end - (c.start + c.done) + 1;
            const n = Math.min(buf.length, room);
            fs.writeSync(fd, buf, 0, n, c.start + c.done);
            c.done += n;
            report();
            if (n < buf.length) break;
          }
        } catch (e) {
          if (signal?.aborted) { failure = new LlamaError('Stopped.', { hint: 'aborted' }); return; }
          if (attempt >= 10) { failure = new LlamaError(`Download failed: ${e.message}`, { hint: 'Click Download again to carry on where it stopped.' }); return; }
          await sleep(Math.min(15000, 1000 * 1.6 ** attempt)); // about two minutes in all before giving up
        }
      }
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(connections, queue.length || 1) }, worker)); }
  finally { fs.closeSync(fd); saveState(); }
  if (failure) throw failure;
  if (state.chunks.some((c) => c.start + c.done <= c.end) || fs.statSync(part).size !== total) throw new LlamaError(`Download stopped early: ${path.basename(dest)}`);
  fs.renameSync(part, dest);
  fs.rmSync(stateFile, { force: true });
  onProgress?.({ completed: total, total });
  return dest;
}

async function downloadOne(url, dest, { signal, onProgress } = {}) {
  const part = `${dest}.partial`;
  let have = 0;
  try { have = fs.statSync(part).size; } catch { /* fresh */ }
  // A partial file from a parallel download can't be continued from its end.
  if (fs.existsSync(`${dest}.partial.json`)) { have = 0; fs.rmSync(`${dest}.partial.json`, { force: true }); }
  const r = await fetch(url, { headers: hfHeaders(url, have ? { range: `bytes=${have}-` } : {}), signal, redirect: 'follow' });
  if (!r.ok && r.status !== 206) throw new LlamaError(`Download failed (${r.status}): ${path.basename(dest)}`);
  if (have && r.status !== 206) have = 0; // the server ignored the resume: start over
  const total = have + Number(r.headers.get('content-length') || 0);
  const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
  let done = have, lastSent = 0;
  try {
    for await (const chunk of r.body) {
      if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
      done += chunk.length;
      if (Date.now() - lastSent > 300) { lastSent = Date.now(); onProgress?.({ completed: done, total }); }
    }
  } finally { await new Promise((res) => out.end(res)); }
  if (total && done < total) throw new LlamaError(`Download stopped early: ${path.basename(dest)}`);
  fs.renameSync(part, dest);
  onProgress?.({ completed: done, total: total || done });
  return dest;
}

function findFile(dir, name, depth = 4) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name);
  if (depth > 0) for (const e of entries) if (e.isDirectory()) { const f = findFile(path.join(dir, e.name), name, depth - 1); if (f) return f; }
  return null;
}
function findMmproj(dir) {
  try { const n = fs.readdirSync(dir).filter((x) => /mmproj.*\.gguf$/i.test(x)).sort((a, b) => /f16/i.test(b) - /f16/i.test(a))[0]; return n ? path.join(dir, n) : null; } catch { return null; }
}
/** GGUF models in a folder (up to 4 levels down). Split models are listed once, by their first part. */
function scanGgufDir(root, depth = 4, rel = '') {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  const files = entries.filter((e) => e.isFile() && /\.gguf$/i.test(e.name) && !/mmproj/i.test(e.name));
  for (const e of files) {
    const split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(e.name);
    if (split && split[2] !== '00001') continue;
    const dir = path.join(root, rel);
    const parts = split ? files.filter((x) => x.name.startsWith(`${split[1]}-`) && /-\d{5}-of-\d{5}\.gguf$/i.test(x.name)).map((x) => path.join(dir, x.name)).sort() : [path.join(dir, e.name)];
    const size = parts.reduce((n, p) => { try { return n + fs.statSync(p).size; } catch { return n; } }, 0);
    out.push({ name: path.join(rel, e.name).split(path.sep).join('/'), path: parts[0], parts, mmproj: findMmproj(dir), size });
  }
  if (depth > 0) for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) out.push(...scanGgufDir(root, depth - 1, path.join(rel, e.name)));
  return out;
}
/** Models Ollama downloaded: read from its manifests (no Ollama needed). Named the way Ollama names them. */
function scanOllama(root) {
  const out = [];
  const man = path.join(root, 'manifests');
  const walk = (dir, parts) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, [...parts, e.name]);
      else if (parts.length >= 3) {
        try {
          const j = JSON.parse(fs.readFileSync(p, 'utf8'));
          const layer = (t) => (j.layers || []).find((l) => l.mediaType === `application/vnd.ollama.image.${t}`);
          const model = layer('model');
          if (!model) continue;
          const blob = (l) => path.join(root, 'blobs', l.digest.replace(':', '-'));
          if (!fs.existsSync(blob(model))) continue;
          const [registry, ...rest] = parts;
          const repo = rest.join('/');
          const name = registry === 'registry.ollama.ai' ? `${repo.replace(/^library\//, '')}:${e.name}` : `${registry}/${repo}:${e.name}`;
          const proj = layer('projector');
          out.push({ name, path: blob(model), parts: [blob(model)], mmproj: proj && fs.existsSync(blob(proj)) ? blob(proj) : null, size: model.size });
        } catch { /* not a manifest */ }
      }
    }
  };
  walk(man, []);
  return out;
}
function parseRepo(s) {
  const m = /^(?:https?:\/\/(?:www\.)?huggingface\.co\/)?(?:hf\.co\/)?([\w.-]+\/[\w.-]+)/i.exec(String(s || '').trim());
  return m ? m[1].replace(/\.git$/, '') : null;
}
function quantOf(name) {
  const m = /[-_.:](I?Q\d(?:_[A-Z0-9]+)*|F16|BF16|F32|MXFP4)(?=[-_.]|\.gguf|$)/i.exec(String(name || ''));
  return m ? m[1].toUpperCase() : null;
}
function splitArgs(s) {
  return (String(s || '').match(/"[^"]*"|\S+/g) || []).map((x) => x.replace(/^"|"$/g, ''));
}
function logTail(file, n) { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-n).join('\n'); } catch { return ''; } }
/** The port llama-server starts on: the user's llamaPort, unless it is 8080 or 8190-8195 (the original Duet's and
 * other local engines' ports), in which case, as for 0, the first free port from 8079. */
async function chosenPort(setting) {
  const n = Number(setting) || 0;
  if (n && !(n === 8080 || (n >= 8190 && n <= 8195))) return n;
  return freePort(8079);
}
function freePort(start) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      // Never PolyStrata's 8080 (the original Duet's) or 8190-8195 (other local engines).
      if (p === 8080 || (p >= 8190 && p <= 8195)) return tryPort(p + 1);
      const srv = net.createServer();
      srv.once('error', () => tryPort(p + 1));
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p)));
    };
    tryPort(start);
  });
}

module.exports = { LlamaCpp, LlamaError, readGguf, ggufInfo, scanOllama, scanGgufDir, parseRepo, quantOf, splitArgs, download, freePort, chosenPort };
