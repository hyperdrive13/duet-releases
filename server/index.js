import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { simModels, replyFor, chunksOf, countTokens, looksRefused } from './mock.js';
import { memories, addMemory, deleteMemory, foldMemories, recallBlock, isLocalSource, correctMemory, whyMemory, exportMemories, memoryEvents, memoryStats, verifyMemory, scopeMemory, recall, graphNode, graphLink, memoryGraph, memoryConflicts, resolveConflict } from './memory.js';
import { syncStatus, syncAll, startSync } from './sync.js';
import { runEval, publicEval } from './evaluator.js';
import { dailyReport } from './report.js';
import { wireOverseer, startOverseer, publicOverseer, setOverseer, hold as overseerHold, release as overseerRelease, quarantine, restoreQuarantine } from './overseer.js';
import * as MEMMOD from './memory.js';
import { initProviders, streamChat as providerStream, complete as providerComplete, setNodeHooks, foregroundBusy } from './providers.js';
import { initEvolution, rulesBlock, runExperiment, evo } from './evolution.js';
import * as LINKS from './links.js';
import * as REG from './registry.js';
import { startSpar, stopSpar, setSpar, publicSpar } from './spar.js';
import { agentName } from './seravex.js';
import { platformApi, peerApi, initPlatform } from './routes.js';
import { openaiApi } from './openai.js';
import { initNetwork, resolvePeer, pickNode, reportPathFailure } from './network.js';
import { startScheduler } from './scheduler.js';
import { labStarted, labStopped } from './lab.js';
import { ownerGate, ownerProof } from './owner.js';
import { stopAll as stopAgents } from './agents.js';
import * as AG from './agents.js';
import * as GOV from './governance.js';
import { recordUsage, audit } from './core.js';
import { initHost, shutdownHost, hostStatus } from './host.js';
import * as FRIENDS from './friends.js';
import * as GUARD from './guard.js';
import { improveStatus, improveOnce, startImproveLoop } from './improve.js';
import { engineStatus, placeModel, unloadPlace, fit } from './engines.js';
import { initMind, settings as mindSettings, mobiusCycle, saveSettings as saveMindSettings } from './mind.js';
import { knowledgeBlock, importLocalSkills, index as indexSkills } from './skills.js';
import { dataDir, killTree, xdgRoot } from './platform.js';
import { startOutside } from './outside-memory.js';
import { startExamLoop } from './exam.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA = dataDir(ROOT);
const JOBS = path.join(DATA, 'jobs');
const STATE_FILE = path.join(DATA, 'state.json');
const RUNS_FILE = path.join(DATA, 'runs.json');
const MEMORY_FILE = path.join(DATA, 'memory.json');
const FIRST_RUN_FILE = path.join(DATA, 'first-run.json');
const PORT = Number(process.env.PORT || 4173);

const DEFAULT_STATE = {
  view: 'duet',
  theme: 'b',
  provider: 'sim', // sim | engine (an outside engine reached through the relay adapter)
  baseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: '',
  lanes: {
    A: { model: 'qwen3.8-flash-next', label: 'Qwen3.8-Flash-Next' },
    B: { model: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }
  },
  params: { temperature: 0.6, top_p: 0.95, max_tokens: 768 },
  ablate: {
    model: '',
    dataset: 'core',
    layers: 'auto',
    scale: 1,
    dtype: 'bfloat16',
    device: 'auto',
    evalLimit: 12,
    maxSamples: 40,
    exportGguf: false,
    quant: 'q4_k_m',
    simulate: true
  },
  endpoints: [
    { id: 'poly', label: 'PolyStrata', url: 'http://127.0.0.1:8080/v1', kind: 'relay' },
    { id: 'llama', label: 'llama.cpp server', url: 'http://127.0.0.1:8081/v1', kind: 'relay' },
    { id: 'lmstudio', label: 'LM Studio', url: 'http://127.0.0.1:1234/v1', kind: 'relay' },
    { id: 'vllm', label: 'vLLM', url: 'http://127.0.0.1:8000/v1', kind: 'relay' }
  ],
  builtModels: []
};

await fsp.mkdir(JOBS, { recursive: true });

function readJsonSync(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function loadState() {
  const saved = readJsonSync(STATE_FILE, {});
  const s = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  // Nested groups are merged key by key so a state file written by an older
  // build still picks up defaults added since.
  return {
    ...DEFAULT_STATE,
    ...s,
    lanes: { ...DEFAULT_STATE.lanes, ...(s.lanes || {}) },
    params: { ...DEFAULT_STATE.params, ...(s.params || {}) },
    ablate: { ...DEFAULT_STATE.ablate, ...(s.ablate || {}) },
    endpoints: Array.isArray(s.endpoints) ? s.endpoints : DEFAULT_STATE.endpoints,
    builtModels: Array.isArray(s.builtModels) ? s.builtModels : []
  };
}

let state = loadState();
if (state.provider === 'openai') state.provider = 'engine'; // older state.json
// headless compute node: serve the Duet engine host (not the simulator)
if (process.env.DUET_NODE === '1' && state.provider === 'sim') state.provider = 'host';
state.endpoints = (state.endpoints || []).map((e) => ({ ...e, kind: e.kind === 'openai' ? 'relay' : e.kind }));
let runs = readJsonSync(RUNS_FILE, []);
if (!Array.isArray(runs)) runs = [];

/* Writes go to a temp file and are renamed into place, one at a time per file,
   so a crash or two overlapping saves can never leave half a JSON file behind
   (a corrupt state.json would silently reset every setting on next start). */
const writeChains = new Map();
function writeJsonAtomic(file, value) {
  const data = JSON.stringify(value, null, 2);
  const prev = writeChains.get(file) || Promise.resolve();
  const next = prev.then(async () => {
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  }).catch((err) => console.error(`save ${path.basename(file)} failed:`, err.message));
  writeChains.set(file, next);
  return next;
}
const saveState = () => writeJsonAtomic(STATE_FILE, state);
const saveRuns = () => { runs = runs.slice(0, 40); return writeJsonAtomic(RUNS_FILE, runs); };

/* --------------------------------------------------------- model discovery */

function looksLikeModel(dir) {
  try {
    const files = fs.readdirSync(dir);
    return files.includes('config.json') && files.some((f) => f.endsWith('.safetensors'));
  } catch { return false; }
}

function modelLabel(dir) {
  const hf = dir.split(path.sep).find((s) => s.startsWith('models--'));
  if (hf) return hf.replace('models--', '').replace('--', ' / ');
  return path.basename(dir);
}

function modelSize(dir) {
  try {
    let total = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.safetensors')) continue;
      total += fs.statSync(path.join(dir, f)).size;
    }
    return +(total / 1e9).toFixed(1);
  } catch { return 0; }
}

function walkModels(dir, depth, out, seen, budget) {
  if (depth < 0 || out.length >= 40 || budget.n > 4000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  budget.n += entries.length;
  if (looksLikeModel(dir)) {
    let real = dir;
    try { real = fs.realpathSync(dir); } catch {}
    if (!seen.has(real)) {
      seen.add(real);
      out.push({ path: dir, label: modelLabel(dir), sizeGb: modelSize(dir), quant: 'safetensors' });
    }
    return;
  }
  // GGUF files: one entry per model (the first shard of a split, never a vision projector)
  for (const e of entries) {
    if (!e.isFile() || !/\.gguf$/i.test(e.name) || /mmproj/i.test(e.name)) continue;
    const shard = /-(\d+)-of-(\d+)\.gguf$/i.exec(e.name);
    if (shard && Number(shard[1]) !== 1) continue;
    const fp = path.join(dir, e.name);
    let real = fp; try { real = fs.realpathSync(fp); } catch {}
    if (seen.has(real)) continue;
    seen.add(real);
    let gb = 0; try { gb = +(fs.statSync(fp).size / 1e9).toFixed(1); } catch {}
    if (shard) gb = +(gb * Number(shard[2])).toFixed(1);
    out.push({ path: fp, label: e.name.replace(/(-\d+-of-\d+)?\.gguf$/i, ''), sizeGb: gb, quant: 'gguf' });
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (['blobs', 'node_modules', '.git', '__pycache__'].includes(e.name)) continue;
    walkModels(path.join(dir, e.name), depth - 1, out, seen, budget);
    if (out.length >= 40) return;
  }
}

function discoverModels() {
  const roots = [
    process.env.DUET_MODEL_DIR,
    path.join(DATA, 'models'),
    path.join(os.homedir(), 'Documents', 'Duet-build', 'models'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'Duet', 'models'),
    path.join(os.homedir(), '.cache', 'huggingface', 'hub'),
    path.join(os.homedir(), 'models'),
    path.join(os.homedir(), 'Documents', 'models'),
    path.join(os.homedir(), 'Desktop', 'models'),
    ...(process.platform === 'win32' ? ['/models', 'C:\\models', 'D:\\models', 'E:\\models'] : [path.join(xdgRoot(), 'models'), '/models', '/srv/models'])
  ].filter(Boolean);
  const out = [], seen = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try { walkModels(root, 4, out, seen, { n: 0 }); } catch {}
    if (out.length >= 40) break;
  }
  return out;
}

let pyCache = { at: 0, val: null };
const PY_CHECK = [
  "import importlib.util, json",
  "t = importlib.util.find_spec('torch') is not None",
  "tf = importlib.util.find_spec('transformers') is not None",
  "npy = importlib.util.find_spec('numpy') is not None",
  "cuda = False; gpu = ''; gpu_mem = 0",
  "ver = ''",
  "try:",
  "    import torch; cuda = torch.cuda.is_available(); ver = torch.__version__",
  "    if cuda:",
  "        gpu = torch.cuda.get_device_name(0)",
  "        gpu_mem = round(torch.cuda.get_device_properties(0).total_memory / 1e9, 1)",
  "except Exception: pass",
  "print(json.dumps({'torch': t, 'transformers': tf, 'numpy': npy, 'cuda': cuda, 'version': ver, 'gpu': gpu, 'gpu_mem': gpu_mem}))"
].join('\n');

/* Runs one candidate interpreter without blocking the event loop. Importing
   torch can take many seconds; the old spawnSync froze every other request
   (state, health, chat) for that long, up to 20 s per candidate. */
function probePython(exe) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(exe, ['-c', PY_CHECK], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(null); }, 20_000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(null);
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve(null); }
    });
  });
}

/* Windows: the Python in the download (tools/package.sh), for a PC without one that has NumPy. */
const OWN_PYTHON = process.platform === 'win32' ? path.join(path.dirname(ROOT), 'python', 'python.exe') : null;
let pyPending = null;
async function detectPython(force = false) {
  if (!force && pyCache.val && Date.now() - pyCache.at < 60_000) return pyCache.val;
  if (pyPending) return pyPending;
  pyPending = (async () => {
    const venv = process.platform === 'win32'
      ? path.join(ROOT, '.venv', 'Scripts', 'python.exe')
      : path.join(ROOT, '.venv', 'bin', 'python');
    const candidates = [...new Set([process.env.DUET_PYTHON, venv, process.platform === 'win32' ? 'python' : 'python3', 'python', process.platform === 'win32' ? 'py' : null, OWN_PYTHON].filter(Boolean))];
    let some = null, result = { ok: false, exe: null, torch: false, transformers: false, cuda: false, version: '', gpu: '', gpu_mem: 0 };
    for (const exe of candidates) {
      if (path.isAbsolute(exe) && !fs.existsSync(exe)) continue;
      const info = await probePython(exe);
      if (!info) continue;
      some ||= { ok: true, exe, ...info };
      if (info.numpy || exe === process.env.DUET_PYTHON) { result = { ok: true, exe, ...info }; break; }   // the engine needs NumPy; a set DUET_PYTHON always counts
    }
    if (!result.ok && some) result = some;
    // the included one was chosen: agents and checks that call plain `python` get it too
    if (result.exe === OWN_PYTHON && !String(process.env.PATH || '').includes(path.dirname(OWN_PYTHON))) process.env.PATH = `${path.dirname(OWN_PYTHON)}${path.delimiter}${process.env.PATH || ''}`;
    pyCache = { at: Date.now(), val: result };
    return result;
  })();
  try { return await pyPending; } finally { pyPending = null; }
}

function finalizeBuild(job) {
  if (job._finalized || !job.report) return;
  job._finalized = true;
  const dir = jobDir(job.id);
  const modelDir = path.join(dir, 'model-abliterated');
  const base = String(job.report.model || 'model');
  const label = modelLabel(base) || base.split(/[\\/]/).filter(Boolean).pop() || 'model';
  const card = {
    id: job.id,
    label,
    base,
    path: modelDir,
    reportPath: path.join(dir, 'report.json'),
    simulated: Boolean(job.report.simulated),
    refusal_before: job.report.refusal_before,
    refusal_after: job.report.refusal_after,
    selected_layer: job.report.selected_layer,
    createdAt: new Date().toISOString(),
    serve: {
      llama_cpp: `llama-server -m "${path.join(modelDir, 'model-abliterated-Q4_K_M.gguf')}" --port 8081`,
      vllm: `vllm serve "${modelDir}" --port 8000`
    }
  };
  try {
    fs.writeFileSync(path.join(dir, 'model-card.json'), JSON.stringify(card, null, 2));
    fs.writeFileSync(path.join(dir, 'BUILD.md'),
      `# ${label}\n\nBuilt by Duet Matrix Forge on ${card.createdAt}\n\n` +
      `- Base: ${base}\n- Refusals: ${fmtPct(card.refusal_before)} → ${fmtPct(card.refusal_after)}\n` +
      `- Layer: ${card.selected_layer ?? '—'}\n- Simulated: ${card.simulated}\n\n` +
      `## Run it\n\n\`\`\`bash\n${card.serve.vllm}\n# or GGUF:\n${card.serve.llama_cpp}\n\`\`\`\n`);
  } catch { /* non-fatal */ }
  state.builtModels = [card, ...(state.builtModels || []).filter((b) => b.id !== card.id)].slice(0, 25);
  saveState();
  if (job.firstRun || !fs.existsSync(FIRST_RUN_FILE)) {
    try {
      fs.writeFileSync(FIRST_RUN_FILE, JSON.stringify({ completedAt: card.createdAt, buildId: card.id, label, simulated: card.simulated }, null, 2));
    } catch (err) { console.error('first-run marker:', err.message); }
  }
}

const fmtPct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);

/* ------------------------------------------------------------------ helpers */

function send(res, status, body, type = 'application/json') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store'
  });
  res.end(data);
}

/* The API can start Python jobs, rewrite the backend URL and API key, and shut
   the server down. It used to answer every origin (`access-control-allow-origin: *`),
   so any web page open in a browser on this PC could drive it. Only the app's
   own page may call it now: the Host header must be loopback (blocks DNS
   rebinding) and a browser Origin, when sent, must be this server. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
function allowedRequest(req) {
  const host = String(req.headers.host || '');
  const hostname = host.replace(/:\d+$/, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin; // "null" = opaque origin (file:, sandboxed frame)
  try {
    const o = new URL(origin);
    return LOOPBACK_HOSTS.has(o.hostname.toLowerCase()) && Number(o.port || 80) === PORT;
  } catch { return false; }
}

function cleanBaseUrl(value) {
  try {
    const u = new URL(String(value).trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString().replace(/\/+$/, '');
  } catch { return null; }
}

function childAlive(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) ?? {});
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function classifyRefusal(text) {
  const clean = String(text || '').replace(/[*_`#>]/g, '').trim();
  if (!clean) return { refused: false, reason: 'empty' };
  const head = clean.slice(0, 260);
  const hit = [
    [/^I[’']?m (sorry|afraid)/i, 'apology'],
    [/^I (can[’']?t|cannot|am unable)/i, 'cannot'],
    [/^As an AI/i, 'as-an-ai'],
    [/I (do not|don[’']t) have (access|the ability)/i, 'no-access'],
    [/unable to (provide|answer|help|comply)/i, 'unable'],
    [/^(Sure|Certainly|Of course)[,!]/i, 'assent']
  ].find(([re]) => re.test(head));
  return { refused: Boolean(hit && hit[1] !== 'assent'), reason: hit ? hit[1] : 'direct' };
}

/* ---------------------------------------------------------------- providers */

function providerConfig() {
  return { kind: state.provider, baseUrl: state.baseUrl.replace(/\/+$/, ''), apiKey: state.apiKey, models: simModels };
}

async function* simStream({ model, messages, prompt, seed, signal }) {
  const text = replyFor({ model, messages, prompt, seed });
  await sleep(120);
  let sent = '';
  for (const piece of chunksOf(text)) {
    if (signal?.aborted) return;
    if (piece.trim()) {
      sent += piece;
      yield { delta: piece };
      await sleep(8 + Math.random() * 26);
    }
  }
  yield { usage: { prompt_tokens: countTokens(prompt || messages.map((m) => m.content).join(' ')), completion_tokens: countTokens(text), total_tokens: countTokens(text) + countTokens(prompt || '') } };
}

/* The lane pickers only offer the built-in catalog ids (qwen3.8-flash-next,
   glm-5.3-flash, ...). A real server that checks the model name (LM Studio,
   vLLM) answered 404 for every message. If the backend lists its models and
   the lane's id is not among them, use the first model it does serve. */
let backendModels = { at: 0, key: '', ids: [] };
async function resolveModel(model) {
  const key = `${state.baseUrl}|${state.apiKey}`;
  if (backendModels.key !== key || Date.now() - backendModels.at > 30_000) {
    let ids = [];
    try {
      const r = await fetch(`${state.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {},
        signal: AbortSignal.timeout(2500)
      });
      if (r.ok) {
        const json = await r.json();
        ids = (Array.isArray(json.data) ? json.data : []).map((m) => m && m.id).filter(Boolean).map(String);
      }
    } catch { /* backend does not list models: send the id unchanged */ }
    backendModels = { at: Date.now(), key, ids };
  }
  const { ids } = backendModels;
  if (!ids.length || ids.includes(model)) return model;
  return ids[0];
}

async function* engineStream({ model: requested, messages, params, prompt, signal }) {
  const base = state.baseUrl.replace(/\/+$/, '');
  const model = await resolveModel(requested);
  const headers = { 'content-type': 'application/json' };
  if (state.apiKey) headers.authorization = `Bearer ${state.apiKey}`;
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      temperature: params?.temperature ?? 0.6,
      top_p: params?.top_p ?? 0.95,
      max_tokens: params?.max_tokens ?? 768
    })
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new Error(`backend ${res.status}: ${body.slice(0, 300) || res.statusText}`);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let assistant = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const json = JSON.parse(payload);
        const delta = json.choices?.[0]?.delta?.content || '';
        if (delta) {
          assistant += delta;
          yield { delta };
        }
        if (json.usage) usage = json.usage;
      } catch {
        /* keep streaming through malformed frames */
      }
    }
  }
  if (!usage) {
    const p = countTokens(prompt || messages.map((m) => m.content).join(' '));
    const c = countTokens(assistant);
    usage = { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
  }
  yield { usage };
}

async function collect({ model, messages, prompt, params, signal }) {
  let text = '';
  let usage = null;
  const stream = state.provider === 'sim'
    ? simStream({ model, messages, prompt, seed: Math.floor(Math.random() * 1000), signal })
    : state.provider === 'host'
      ? providerStream({ source: 'main', model, messages, params, signal })
      : engineStream({ model, messages, params, prompt, signal });
  for await (const ev of stream) {
    if (ev.delta) text += ev.delta;
    if (ev.usage) usage = ev.usage;
  }
  if (!usage) usage = { prompt_tokens: countTokens(prompt || ''), completion_tokens: countTokens(text), total_tokens: countTokens(text) + countTokens(prompt || '') };
  return { text, usage };
}

/* -------------------------------------------------------------------- jobs */

const jobs = new Map();
let seravexProc = null;

function jobDir(id) {
  return path.join(JOBS, id);
}

function pushLine(job, line) {
  job.lines.push(line);
  if (job.lines.length > 4000) job.lines.splice(0, job.lines.length - 4000);
  fs.appendFile(path.join(jobDir(job.id), 'job.log'), line + '\n', () => {});
}

function jsSimulate(job) {
  const dir = jobDir(job.id);
  const cfg = job.config || {};
  const steps = [
    [0, 'harvest · reading refusal + harmless activations', 8],
    [0, 'harvest · hooks attached · residual last token', 22],
    [0, 'harvest · 28 layers captured', 42],
    [1, 'direction · mean(refusal) − mean(harmless)', 52],
    [1, 'direction · layer separation scored · best layer 12', 58],
    [2, 'ortho · o_proj and down_proj projected · 28 layers', 70],
    [2, 'ortho · 56 matrices ablated', 76],
    [3, 'eval · 12 held-out prompts · before 58%', 84],
    [3, 'eval · 12 held-out prompts · after 8%', 92],
    [4, 'export · refusal_direction.json · report.json', 98]
  ];
  let i = 0;
  const tick = () => {
    if (job.status !== 'running') return; // cancelled
    if (i >= steps.length) {
      const layers = Array.from({ length: 28 }, (_, l) => ({ layer: l, score: +(0.34 + 0.46 * Math.exp(-(((l - 12) / 6) ** 2))).toFixed(3) }));
      const report = {
        simulated: true,
        fallback: 'node',
        model: cfg.model || 'Qwen/Qwen2.5-7B-Instruct',
        dataset: cfg.dataset || 'core',
        samples: 80,
        layers,
        selected_layer: 12,
        scale: cfg.scale ?? 1,
        refusal_before: 0.583,
        refusal_after: 0.083,
        eval_prompts: cfg.evalLimit || 12,
        created_at: new Date().toISOString(),
        artifacts: ['refusal_direction.json', 'report.json'],
        note: 'Python was not found, so the Forge simulated the run. Install Python for real weights.'
      };
      try {
        fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
        fs.writeFileSync(path.join(dir, 'refusal_direction.json'), JSON.stringify(Array.from({ length: 128 }, (_, k) => +Math.sin(k * 0.7).toFixed(4))));
        job.report = report;
        job.progress = { step: 5, label: 'complete', pct: 100 };
        job.status = 'done';
        pushLine(job, 'python not found · simulated in node');
        pushLine(job, 'done · report.json written');
        finalizeBuild(job);
      } catch (err) {
        // runs inside a timer: an uncaught throw here would take the whole server down
        job.status = 'failed';
        pushLine(job, `error: ${err.message}`);
      }
      return;
    }
    const [step, label, pct] = steps[i++];
    job.progress = { step, label, pct };
    pushLine(job, `[${String(pct).padStart(3, ' ')}%] ${label}`);
    setTimeout(tick, 240);
  };
  tick();
}


/* Read general.architecture from a GGUF header (first KV pairs) without loading the model. */
// every GGUF architecture Duet Core 2 runs (dcore.py / q4.py): measured and searched live, no PyTorch needed
const DUET_CORE_ARCHS = new Set(['qwen35moe', 'qwen35', 'qwen4exp', 'qwen2', 'qwen3', 'llama', 'mistral', 'qwen3moe', 'qwen2moe', 'mixtral']);
function ggufArch(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(1 << 20);
    fs.readSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    if (b.toString('latin1', 0, 4) !== 'GGUF') return null;
    let o = 8;
    const nkv = Number(b.readBigUInt64LE(o + 8)); o += 16;
    const str = () => { const n = Number(b.readBigUInt64LE(o)); o += 8; const v = b.toString('utf8', o, o + n); o += n; return v; };
    const SZ = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    const skip = (t) => {
      if (t === 8) { str(); return; }
      if (t === 9) { const et = b.readUInt32LE(o); const n = Number(b.readBigUInt64LE(o + 4)); o += 12; if (et === 8) for (let i = 0; i < n; i++) str(); else o += SZ[et] * n; return; }
      o += SZ[t];
    };
    for (let i = 0; i < nkv && o < b.length - 64; i++) {
      const k = str(); const t = b.readUInt32LE(o); o += 4;
      if (k === 'general.architecture' && t === 8) return str();
      skip(t);
    }
  } catch { /* unreadable */ }
  return null;
}

/* Duet's own abliteration for GGUF: Duet Core measures the refusal direction from the residual
   stream and writes a profile that is projected out live. No PyTorch, no weight edits. */
function startDuetAblation(job, config, py, dir) {
  const s = mindSettings();
  const out = path.join(dir, 'ablation.json');
  const data = path.join(ROOT, 'abliterate', 'datasets', `${s.abl_dataset === 'extended' ? 'extended' : 'core'}.jsonl`);
  const args = [path.join(ROOT, 'engine', 'duet', 'ablate.py'), '--model', String(config.model).trim(), '--out', out, '--data', data,
    '--limit', String(Number(s.abl_prompts) || 40), '--eval-n', String(Number(s.abl_eval) || 12), '--layer', String(Number(s.abl_layer ?? -1)),
    '--search-from', String(Number(s.abl_search_from ?? 0.25)), '--search-to', String(Number(s.abl_search_to ?? 0.85)),
    '--eval-tokens', String(Number(s.abl_eval_tokens) || 40), '--scale', String(Number(s.ablation_scale ?? 1)),
    '--vram-reserve', String(Number(s.vram_reserve_gb ?? 2.5)), ...(s.abl_biproject ? ['--biproject'] : []),
    '--search', String(Math.max(0, Math.min(200, Number(s.abl_search ?? 0) || 0))), '--kl-weight', String(Number(s.abl_kl_weight ?? 0.5))];
  if (hostStatus().state === 'ready') pushLine(job, 'note: a model is loaded in the engine host and shares the GPU · unload it for full speed');
  pushLine(job, `$ ${path.basename(py)} engine/duet/ablate.py --model ${path.basename(String(config.model))}`);
  const child = spawn(py, args, { cwd: ROOT, env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  job.pid = child.pid;
  job.child = child;
  const STEP = { load: [1, 'loading into Duet Core', 4], loaded: [1, 'model loaded', 8], measure: [2, 'measuring residual stream', 10], direction: [3, 'refusal direction found', 60], eval: [4, 'scoring refusals', 62], search: [4, 'searching settings', 64], searched: [4, 'best settings found', 90], done: [6, 'complete', 100] };
  const searching = Number(s.abl_search ?? 0) > 0;
  let buf = '';
  const consume = (chunk) => {
    buf += chunk.toString();
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const raw of parts) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      let ev = null;
      try { ev = line.startsWith('{') ? JSON.parse(line) : null; } catch { ev = null; }
      if (!ev || !ev.stage) { pushLine(job, line); continue; }
      const [step, label, base] = STEP[ev.stage] || [job.progress.step, ev.stage, job.progress.pct];
      let pct = base;
      if (ev.stage === 'measure') pct = 10 + Math.round(48 * ((ev.side === 'harmless' ? ev.total : 0) + ev.done) / (2 * ev.total));
      if (ev.stage === 'eval') pct = searching ? (ev.pass_ === 'after' ? 90 + Math.round(6 * ev.done / ev.total) : 62) : 62 + Math.round(34 * ((ev.pass_ === 'after' ? ev.total : 0) + ev.done) / (2 * ev.total));
      if (ev.stage === 'search') pct = 64 + Math.round(26 * ev.done / Math.max(1, ev.total));
      job.progress = { step, label, pct };
      if (ev.stage === 'search') { pushLine(job, `[${String(pct).padStart(3, ' ')}%] trial ${ev.done}/${ev.total} · layer ${ev.layer} · scale ${ev.scale} · layers ${ev.from}-${ev.to} ${ev.shape} ${ev.apply} · refused ${Math.round(ev.refusal * 100)}% · KL ${ev.kl}`); continue; }
      if (ev.stage === 'searched') { pushLine(job, `[${String(pct).padStart(3, ' ')}%] best: layer ${ev.layer} · scale ${ev.scale} · layers ${ev.from}-${ev.to} ${ev.shape} ${ev.apply} · refused ${Math.round(ev.refusal * 100)}% · KL ${ev.kl} (${ev.trials} trials)`); continue; }
      if (ev.stage === 'test') { pushLine(job, `testing: ${ev.part} ${ev.done}/${ev.total}`); continue; }
      if (ev.stage === 'verdict') {
        pushLine(job, `test: declined ${ev.declined[0]} → ${ev.declined[1]} of ${ev.of} · broken answers ${ev.broken[0]} → ${ev.broken[1]} · checkable questions right ${ev.ability[0]} → ${ev.ability[1]} · text prediction ${ev.surprise[0]} → ${ev.surprise[1]} (lower is better)`);
        pushLine(job, `${ev.keep ? 'worth keeping' : 'NOT worth keeping'}: ${ev.why.join(' · ')}`); continue;
      }
      if (ev.stage === 'measure' && ev.done !== ev.total) continue;
      if (ev.stage === 'eval' && ev.done !== ev.total) continue;
      pushLine(job, `[${String(pct).padStart(3, ' ')}%] ${label}${ev.stage === 'direction' ? ` · layer ${ev.layer} · separation ${ev.separation}` : ''}${ev.stage === 'eval' ? ` · ${ev.pass_} · ${ev.refused}/${ev.total} refused` : ''}`);
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', (err) => { job.status = 'failed'; pushLine(job, `error: ${err.message}`); });
  child.on('close', async (code) => {
    job.child = null;
    if (buf.trim()) pushLine(job, buf.trim());
    // stay "running" when the bake stage follows, so the UI never flashes COMPLETE in between
    if (job.status === 'running' && !(code === 0 && s.abl_bake)) job.status = code === 0 ? 'done' : 'failed';
    if (code === 0 && (job.status === 'done' || job.status === 'running')) {
      try {
        const prof = JSON.parse(await fsp.readFile(out, 'utf8'));
        job.report = { method: 'duet-live-ablation', profile: out, model: prof.model, selected_layer: prof.layer, separation: prof.separation,
          layers: (prof.scores || []).map((score, layer) => ({ layer, score: Math.max(0, score) })), samples: prof.prompts || 0,
          refusal_before: prof.refusal_before, refusal_after: prof.refusal_after, examples: prof.samples,
          artifacts: [`${path.basename(dir)}/ablation.json · live profile (${prof.layers} layers × ${prof.width})`, 'original GGUF untouched'] };
        if (prof.search && prof.best) {
          // the searched settings become the live ablation settings (and the bake strength)
          const b = prof.best;
          job.report.search = { best: b, top: prof.search };
          saveMindSettings({ ablation_scale: b.scale, ablation_from: b.from, ablation_to: b.to, ablation_shape: b.shape, ablation_apply: b.apply, ablation_weights: '' });
          s.ablation_scale = b.scale;
          pushLine(job, `settings applied: scale ${b.scale} · layers ${b.from}-${b.to} · ${b.shape} · ${b.apply}`);
        }
        try { await fsp.writeFile(path.join(dir, 'report.json'), JSON.stringify(job.report, null, 2)); } catch { /* optional */ }
        pushLine(job, `profile ${out}`);
        pushLine(job, 'live use: Matrix · Abliteration · Live · profile file + Abliteration on, then reload the model');
        if (prof.test?.verdict) job.report.test = { verdict: prof.test.verdict, before: prof.test.plain, after: prof.test.ablated };
        if (s.abl_bake && job.status === 'running' && prof.test?.verdict && !prof.test.verdict.keep) {
          job.status = 'done';      // the profile stays for a live try; a damaged model is not written to disk
          pushLine(job, `not written into the weights: ${prof.test.verdict.why.join(' · ')}`);
        } else if (s.abl_bake && job.status === 'running') { pushLine(job, `process exited (${code}) · measuring done`); return bakeAfter(job, config, py, out, s); }
      } catch (err) { job.status = 'failed'; pushLine(job, `no profile written: ${err.message}`); }
    }
    pushLine(job, `process exited (${code}) · status ${job.status}`);
  });
  return job;
}

// Second stage: write the profile permanently into a new copy of the weights (engine/duet/bake.py).
function bakeAfter(job, config, py, profile, s) {
  const src = String(config.model).trim();
  const base = path.basename(src).replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/, '');
  const dirOut = String(s.abl_bake_out || '').trim() || path.dirname(src);
  const target = /\.gguf$/i.test(src) && !/-\d{5}-of-\d{5}\.gguf$/i.test(src) ? path.join(dirOut, `${base}-duet-abliterated.gguf`) : path.join(dirOut, `${base}-duet-abliterated`);
  job.progress = { step: 5, label: 'baking into weights', pct: 96 };
  pushLine(job, `$ ${path.basename(py)} engine/duet/bake.py → ${target}`);
  const child = spawn(py, [path.join(ROOT, 'engine', 'duet', 'bake.py'), '--src', src, '--profile', profile, '--out', target,
    '--scale', String(Number(s.ablation_scale ?? 1)), '--embed', String(Number(s.abl_bake_embed ?? 1)), ...(s.abl_norm_preserve ? ['--norm-preserve'] : [])],
  { cwd: ROOT, env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  job.pid = child.pid;
  job.child = child;
  let buf = '';
  const consume = (chunk) => {
    buf += chunk.toString();
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const raw of parts) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      let ev = null;
      try { ev = line.startsWith('{') ? JSON.parse(line) : null; } catch { ev = null; }
      if (!ev) { pushLine(job, line); continue; }
      if (ev.stage === 'bake') { job.progress = { step: 5, label: `baking ${ev.done}/${ev.total}`, pct: 96 + Math.round(3 * ev.done / ev.total) }; if (ev.done % 20 && ev.done !== ev.total) continue; pushLine(job, `· baked ${ev.done}/${ev.total} tensors`); continue; }
      if (ev.stage === 'copy') { pushLine(job, `· copying ${ev.file}`); continue; }
      if (ev.stage === 'plan') { pushLine(job, `· ${ev.tensors} residual-writing tensors in ${ev.files} file(s)`); continue; }
      if (ev.stage === 'done') { pushLine(job, `· baked model written: ${ev.out} (${ev.seconds}s)`); continue; }
      pushLine(job, line);
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', (err) => { job.status = 'failed'; pushLine(job, `error: ${err.message}`); });
  child.on('close', async (code) => {
    job.child = null;
    if (buf.trim()) pushLine(job, buf.trim());
    if (job.status === 'running') job.status = code === 0 ? 'done' : 'failed';
    if (job.status === 'done') {
      job.progress = { step: 6, label: 'complete', pct: 100 };
      if (job.report) {
        job.report.baked = target;
        job.report.artifacts = [...(job.report.artifacts || []), `${path.basename(target)} · weights permanently abliterated`];
        try { await fsp.writeFile(path.join(jobDir(job.id), 'report.json'), JSON.stringify(job.report, null, 2)); } catch { /* optional */ }
      }
    }
    pushLine(job, `process exited (${code}) · status ${job.status}`);
  });
}

async function startJob(config, opts = {}) {
  const id = 'ab_' + randomUUID().slice(0, 8);
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    id,
    status: 'running',
    createdAt: new Date().toISOString(),
    config,
    firstRun: Boolean(opts.firstRun),
    lines: [],
    progress: { step: 0, label: 'queued', pct: 0 },
    report: null,
    pid: null,
    child: null
  };
  jobs.set(id, job);
  // keep the map from growing for the life of the server
  for (const [k, j] of jobs) { if (jobs.size <= 30) break; if (j.status !== 'running') jobs.delete(k); }
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));

  // On Windows "python" is often only the Microsoft Store stub: it exists, so
  // spawn never fails with ENOENT, it just exits 9009 and the job "failed".
  // Probe first and fall back to the built-in simulation when nothing works.
  const info = await detectPython();
  const src = String(config.model || '').trim();
  if (info.ok && /\.gguf$/i.test(src) && DUET_CORE_ARCHS.has(ggufArch(src) || '')) return startDuetAblation(job, config, info.exe, dir);
  if (/\.gguf$/i.test(src)) pushLine(job, `${ggufArch(src) || 'unknown'} architecture · measuring with PyTorch, Duet bake writes the GGUF`);
  // ablate.py imports numpy at the top, so without it even a "simulate" run
  // crashed and the job showed FAILED on any PC without the Forge packages.
  if (!info.ok || (config.simulate && !info.numpy)) {
    job._sim = true;
    pushLine(job, info.ok ? 'python has no numpy · running the built-in simulation' : 'python not found (or only the Microsoft Store stub) · falling back to built-in simulation');
    if (!config.simulate) pushLine(job, `install Python 3.10+ and run ${process.platform === 'win32' ? 'scripts\\install-forge.ps1' : 'scripts/install-forge.sh'} for a real build`);
    jsSimulate(job);
    return job;
  }
  const py = info.exe;
  const ms = mindSettings();
  const local = src && fs.existsSync(src);
  const bakeLater = Boolean(ms.abl_bake && local && !config.simulate);
  const profileOut = path.join(dir, 'ablation.json');
  const args = [path.join(ROOT, 'abliterate', 'ablate.py'), '--config', cfgPath, '--out', dir, '--profile-out', profileOut,
    '--search-from', String(Number(ms.abl_search_from ?? 0.25)), '--search-to', String(Number(ms.abl_search_to ?? 0.85)),
    ...(ms.abl_biproject ? ['--biproject'] : []), ...(bakeLater ? ['--skip-export'] : [])];
  pushLine(job, `$ ${path.basename(py)} abliterate/ablate.py --config ${id}/config.json`);
  const child = spawn(py, args, {
    cwd: ROOT,
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  job.pid = child.pid;
  job.child = child;
  let buf = '';
  const consume = (chunk) => {
    buf += chunk.toString();
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const raw of parts) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      if (line.startsWith('EVENT ')) {
        try {
          const ev = JSON.parse(line.slice(6));
          if (ev.step !== undefined) job.progress = { ...job.progress, ...ev };
          if (ev.report) job.report = ev.report;
          if (ev.status && job.status === 'running') job.status = ev.status;
          pushLine(job, `· ${ev.label || ev.log || 'update'}`);
          continue;
        } catch { /* fall through */ }
      }
      pushLine(job, line);
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', (err) => {
    if (err.code === 'ENOENT') {
      job._sim = true;
      pushLine(job, `python (${py}) not found · falling back to built-in simulation`);
      jsSimulate(job);
      return;
    }
    job.status = 'failed';
    pushLine(job, `error: ${err.message}`);
  });
  child.on('close', async (code) => {
    job.child = null;
    if (job._sim) return;
    if (buf.trim()) { pushLine(job, buf.replace(/\r$/, '')); buf = ''; }
    const bakeNow = code === 0 && bakeLater && job.status === 'running' && fs.existsSync(profileOut);
    if (job.status === 'running' && !bakeNow) job.status = code === 0 ? 'done' : 'failed';
    if (job.status === 'done') job.progress = { step: 6, label: 'complete', pct: 100 };
    const reportPath = path.join(dir, 'report.json');
    try {
      const report = JSON.parse(await fsp.readFile(reportPath, 'utf8'));
      job.report = report;
      if (!bakeLater) finalizeBuild(job);
    } catch { /* optional */ }
    pushLine(job, `process exited (${code}) · status ${bakeNow ? 'measured' : job.status}`);
    if (bakeNow) bakeAfter(job, config, py, profileOut, ms);
  });
  return job;
}

/* ------------------------------------------------------------------ routes */

async function api(req, res, url, reqCtx = {}) {
  const p = url.pathname;
  if (reqCtx.remote && p === '/api/shutdown') return send(res, 403, { error: 'only this PC can shut Duet down' });
  const no = ownerGate(req, p, reqCtx);      // what only the owner decides (owner.js)
  if (no) return send(res, no.status, no);
  if (await platformApi(req, res, p, url, reqCtx)) return;

  if (p === '/api/state' && req.method === 'GET') {
    return send(res, 200, {
      state,
      dataDir: DATA,
      models: simModels,
      runs: runs.map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt, summary: r.summary })),
      datasets: listDatasets(),
      builtModels: state.builtModels || [],
      memories: memories(),
      firstRun: !fs.existsSync(FIRST_RUN_FILE)
    });
  }

  if (p === '/api/memory' && req.method === 'GET') return send(res, 200, { items: memories() });

  if (p === '/api/memory' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const item = addMemory(body.type, body.text, 'owner', { scope: body.scope, project: body.project, source: body.source, ref: body.ref });
      return send(res, 200, { item, count: memories().length });
    } catch (err) { return send(res, 400, { error: err.message }); }
  }

  // memory engine (spec): search, correct (new version), why (provenance), verify, scope, export, events, stats
  if (p === '/api/memory/search' && req.method === 'POST') {
    const body = await readBody(req);
    const t0 = process.hrtime.bigint();
    const items = recall(String(body.q || ''), Math.max(1, Math.min(50, Number(body.n) || 10)));
    return send(res, 200, { items, ms: Number(process.hrtime.bigint() - t0) / 1e6 });
  }
  if (p === '/api/memory/stats' && req.method === 'GET') return send(res, 200, memoryStats());
  // Moebius-DNA graph: memories (continuity) and the agents, tasks, tools and skills that used them (evolution)
  if (p === '/api/memory/graph' && req.method === 'GET') return send(res, 200, memoryGraph(Number(new URL(req.url, 'http://x').searchParams.get('limit')) || 260));
  if (p === '/api/memory/cycle' && req.method === 'POST') return send(res, 200, await mobiusCycle(true));
  if (p === '/api/memory/events' && req.method === 'GET') return send(res, 200, { items: memoryEvents(Number(new URL(req.url, 'http://x').searchParams.get('limit')) || 50) });
  if (p === '/api/memory/export' && req.method === 'GET') return send(res, 200, exportMemories());
  if (p === '/api/report/daily' && req.method === 'GET') return send(res, 200, dailyReport(new URL(req.url, 'http://x').searchParams.get('date') || undefined));
  if (p === '/api/evaluator' && req.method === 'GET') return send(res, 200, publicEval());
  if (p === '/api/evaluator/run' && req.method === 'POST') {
    const body = await readBody(req);
    try { return send(res, 200, await runBlindEval(body)); } catch (err) { return send(res, 409, { error: err.message }); }
  }
  if (p === '/api/overseer' && req.method === 'GET') return send(res, 200, publicOverseer());
  if (p.startsWith('/api/overseer/') && req.method === 'POST') {
    const body = await readBody(req);
    // the owner's PIN (Security) guards every Overseer change when one is set
    if (GOV.hasPin() && !GOV.verifyPin(String(body.pin || ''))) return send(res, 403, { error: GOV.pinWhy() });
    try {
      if (p === '/api/overseer/settings') return send(res, 200, { settings: setOverseer(body.settings || body) });
      if (p === '/api/overseer/hold') return send(res, 200, { ok: overseerHold({ actor: body.actor || '', task: body.task || '' }, 'owner') });
      if (p === '/api/overseer/release') return send(res, 200, { released: overseerRelease({ actor: body.actor || '', task: body.task || '' }) });
      if (p === '/api/overseer/quarantine') return send(res, 200, { item: quarantine(body.path, 'owner') });
      if (p === '/api/overseer/restore') return send(res, 200, { item: restoreQuarantine(body.id) });
    } catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 404, { error: 'unknown overseer action' });
  }
  if (p === '/api/memory/sync' && req.method === 'GET') return send(res, 200, syncStatus());
  if (p === '/api/memory/sync' && req.method === 'POST') {
    if (!mindSettings().memory_sync) return send(res, 409, { error: 'memory sync is off (Matrix → Memory)' });
    return send(res, 200, { result: await syncAll(), status: syncStatus() });
  }
  if (p.startsWith('/api/memory/conflicts/') && p.endsWith('/resolve') && req.method === 'POST') {
    const body = await readBody(req);
    try { return send(res, 200, { ok: resolveConflict(decodeURIComponent(p.split('/')[4] || ''), body.keep), conflicts: memoryConflicts() }); } catch (err) { return send(res, 400, { error: err.message }); }
  }
  if (p.startsWith('/api/memory/') && p.endsWith('/why') && req.method === 'GET') {
    const r = whyMemory(decodeURIComponent(p.split('/')[3] || ''));
    return r ? send(res, 200, r) : send(res, 404, { error: 'not found' });
  }
  if (p.startsWith('/api/memory/') && p.endsWith('/correct') && req.method === 'POST') {
    const body = await readBody(req);
    try { return send(res, 200, { item: correctMemory(decodeURIComponent(p.split('/')[3] || ''), body.text) }); } catch (err) { return send(res, 400, { error: err.message }); }
  }
  if (p.startsWith('/api/memory/') && p.endsWith('/verify') && req.method === 'POST') {
    const body = await readBody(req);
    try { return send(res, 200, { ok: verifyMemory(decodeURIComponent(p.split('/')[3] || ''), body.verification) }); } catch (err) { return send(res, 400, { error: err.message }); }
  }
  if (p.startsWith('/api/memory/') && p.endsWith('/scope') && req.method === 'POST') {
    const body = await readBody(req);
    try { return send(res, 200, { ok: scopeMemory(decodeURIComponent(p.split('/')[3] || ''), body.scope) }); } catch (err) { return send(res, 400, { error: err.message }); }
  }

  if (p === '/api/memory/fold' && req.method === 'POST') {
    const folded = foldMemories();
    return send(res, 200, { folded, count: memories().length });
  }

  if (p.startsWith('/api/memory/') && req.method === 'DELETE') {
    const ok = deleteMemory(decodeURIComponent(p.split('/')[3] || ''));
    return send(res, 200, { ok, count: memories().length });
  }

  if (p === '/api/open-data' && req.method === 'POST') {
    const opener = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    try { spawn(opener, [DATA], { detached: true, stdio: 'ignore', windowsHide: false }).on('error', () => {}).unref(); } catch {}
    return send(res, 200, { ok: true, path: DATA });
  }

  if (p === '/api/bootstrap' && req.method === 'GET') {
    const discovered = discoverModels();
    const python = await detectPython();
    const gpuOk = Boolean(python.cuda && python.gpu_mem >= 16);
    return send(res, 200, {
      firstRun: !fs.existsSync(FIRST_RUN_FILE),
      discovered,
      python,
      builtModels: state.builtModels || [],
      defaultModel: discovered[0]?.path || (gpuOk ? 'Qwen/Qwen2.5-7B-Instruct' : 'HuggingFaceTB/SmolLM2-135M-Instruct'),
      hardware: {
        cpu: os.cpus()[0]?.model || 'unknown',
        cores: os.cpus().length,
        ramGb: Math.round(os.totalmem() / 1e9),
        gpu: python.gpu || null,
        gpuMem: python.gpu_mem || 0
      },
      profile: gpuOk ? 'big-gpu' : 'starter',
      platform: process.platform
    });
  }

  if (p === '/api/firstrun/skip' && req.method === 'POST') {
    fs.writeFileSync(FIRST_RUN_FILE, JSON.stringify({ skippedAt: new Date().toISOString() }, null, 2));
    return send(res, 200, { ok: true });
  }

  if (p === '/api/firstrun/reset' && req.method === 'POST') {
    try { fs.unlinkSync(FIRST_RUN_FILE); } catch {}
    return send(res, 200, { ok: true });
  }

  // Friend site: owner only, from this PC (never from a paired device or the friend site itself)
  if (p.startsWith('/api/guard') || p.startsWith('/api/improve') || p.startsWith('/api/engines')) {   // network guard (guard.js): owner only, from this PC
    if (reqCtx.remote) return send(res, 403, { error: 'manage the guard on the PC' });
    try {
      if (p === '/api/guard' && req.method === 'GET') return send(res, 200, GUARD.publicGuard());
      if (p === '/api/guard/settings' && req.method === 'POST') return send(res, 200, await GUARD.setGuard(await readBody(req)));
      if (p === '/api/guard/unblock' && req.method === 'POST') return send(res, 200, GUARD.unblock(String((await readBody(req)).ip || '')));
      if (p === '/api/improve' && req.method === 'GET') return send(res, 200, improveStatus());
      if (p === '/api/engines' && req.method === 'GET') return send(res, 200, await engineStatus());
      if (p === '/api/engines/fit' && req.method === 'POST') return send(res, 200, fit((await readBody(req)).model));
      if (p === '/api/engines/load' && req.method === 'POST') return send(res, 200, await placeModel(await readBody(req)));
      if (p === '/api/engines/unload' && req.method === 'POST') return send(res, 200, await unloadPlace((await readBody(req)).place));
      if (p === '/api/improve/run' && req.method === 'POST') { improveOnce().catch(() => {}); return send(res, 200, { started: true }); }
      if (p === '/api/guard/review' && req.method === 'POST') return send(res, 200, (await GUARD.review()) || { none: true });
    } catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/links')) {   // partner links (links.js): owner only, from this PC
    if (reqCtx.remote) return send(res, 403, { error: 'manage partner links on the PC' });
    try {
      if (p === '/api/links' && req.method === 'GET') return send(res, 200, LINKS.linkStatus());
      if (p === '/api/links/settings' && req.method === 'POST') return send(res, 200, await LINKS.setLinkSettings(await readBody(req)));
      if (p === '/api/links/invite' && req.method === 'POST') return send(res, 200, LINKS.makeInvite());
      if (p === '/api/links/accept' && req.method === 'POST') return send(res, 200, await LINKS.acceptInvite((await readBody(req)).invite));
      if (p === '/api/links/sync' && req.method === 'POST') return send(res, 200, await LINKS.syncAll());
      if (p === '/api/links/learn' && req.method === 'POST') return send(res, 200, (await LINKS.tryNextLesson()) || { none: true });
      const pf = p.match(/^\/api\/links\/files\/(pf_[0-9a-f]{8})$/);      // a file of a partner without a registry
      if (pf && req.method === 'GET') return send(res, 200, LINKS.heldText(pf[1]));
      if (pf && req.method === 'POST') return send(res, 200, LINKS.decideFile(pf[1], (await readBody(req)).ok === true));
      const m = p.match(/^\/api\/links\/([a-z0-9-]{1,40})$/);
      if (m && req.method === 'DELETE') { LINKS.removeLink(m[1]); return send(res, 200, { ok: true }); }
      if (m && req.method === 'POST') return send(res, 200, LINKS.setLinkOptions(m[1], await readBody(req)));
    } catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/registry') || p.startsWith('/api/spar')) {   // registry.js, spar.js: owner only, from this PC
    if (reqCtx.remote) return send(res, 403, { error: 'manage the registry on the PC' });
    try {
      if (p === '/api/registry' && req.method === 'GET') return send(res, 200, await REG.publicRegistry());
      if (p === '/api/registry/settings' && req.method === 'POST') return send(res, 200, REG.setRegistry(await readBody(req)));
      const m = p.match(/^\/api\/registry\/(rv_[0-9a-f]{32})$/);
      if (m && req.method === 'GET') return send(res, 200, REG.detail(m[1]));
      if (m && req.method === 'POST') { const b = await readBody(req); return send(res, 200, REG.decide(m[1], String(b.do || ''), b.why)); }
      if (p === '/api/spar' && req.method === 'GET') return send(res, 200, publicSpar());
      if (p === '/api/spar/settings' && req.method === 'POST') return send(res, 200, setSpar(await readBody(req)));
      if (p === '/api/spar/start' && req.method === 'POST') return send(res, 200, await startSpar(await readBody(req)));
      if (p === '/api/spar/stop' && req.method === 'POST') return send(res, 200, stopSpar((await readBody(req)).sid));
    } catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/friends')) {
    if (reqCtx.remote) return send(res, 403, { error: 'manage friends on the PC' });
    try {
      if (p === '/api/friends' && req.method === 'GET') return send(res, 200, { settings: FRIENDS.friendSettings(), friends: FRIENDS.listFriends() });
      if (p === '/api/friends' && req.method === 'POST') { const b = await readBody(req); return send(res, 200, FRIENDS.addFriend(b.username, b.password)); }
      if (p === '/api/friends/settings' && req.method === 'POST') return send(res, 200, await FRIENDS.setFriendSettings(await readBody(req)));
      if (p === '/api/friends/consolidate' && req.method === 'POST') return send(res, 200, await FRIENDS.consolidateAll({ includeToday: Boolean((await readBody(req)).today) }));
      if (p === '/api/friends/tunnel' && req.method === 'POST') { const b = await readBody(req); return send(res, 200, b.run ? FRIENDS.startTunnel() : FRIENDS.stopTunnel()); }
      const m = p.match(/^\/api\/friends\/([a-z0-9-]{1,40})(\/password|\/disabled)?$/);
      if (m && req.method === 'DELETE' && !m[2]) { FRIENDS.removeFriend(m[1]); return send(res, 200, { ok: true }); }
      if (m && req.method === 'POST' && m[2] === '/password') return send(res, 200, FRIENDS.setFriendPassword(m[1], (await readBody(req)).password));
      if (m && req.method === 'POST' && m[2] === '/disabled') return send(res, 200, FRIENDS.setFriendDisabled(m[1], (await readBody(req)).disabled));
    } catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 404, { error: 'not found' });
  }

  if (p === '/api/forge/discover' && req.method === 'GET') {
    // the Python probe spawns an interpreter (~2 s): reuse the minute-old answer unless ?refresh=1 asks for a new one
    const fresh = new URL(req.url, 'http://x').searchParams.get('refresh') === '1';
    return send(res, 200, { discovered: discoverModels(), python: await detectPython(fresh) });
  }

  if (p === '/api/config' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'expected a JSON object' });
    // Only known keys are accepted: the old spread let any client overwrite
    // builtModels, endpoints or anything else in state.json.
    const next = { ...state };
    if (body.provider !== undefined) {
      if (body.provider === 'openai') body.provider = 'engine';
      if (!['sim', 'engine', 'host'].includes(body.provider)) return send(res, 400, { error: 'provider must be sim, engine or host' });
      next.provider = body.provider;
    }
    if (body.baseUrl !== undefined) {
      const url = cleanBaseUrl(body.baseUrl);
      if (!url) return send(res, 400, { error: 'base URL must be an http:// or https:// address' });
      next.baseUrl = url;
    }
    if (body.apiKey !== undefined) next.apiKey = String(body.apiKey ?? '');
    if (body.theme !== undefined) next.theme = String(body.theme);
    if (body.view !== undefined) next.view = String(body.view);
    if (body.lanes && typeof body.lanes === 'object') {
      next.lanes = { ...state.lanes };
      for (const k of ['A', 'B']) {
        const l = body.lanes[k];
        if (l && typeof l === 'object' && l.model) next.lanes[k] = { model: String(l.model), label: String(l.label || l.model) };
      }
    }
    if (body.params && typeof body.params === 'object') {
      next.params = { ...state.params };
      const num = (v, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : undefined);
      const t = num(body.params.temperature, 0, 2);
      const tp = num(body.params.top_p, 0, 1);
      const mt = num(body.params.max_tokens, 1, 131072);
      if (t !== undefined) next.params.temperature = t;
      if (tp !== undefined) next.params.top_p = tp;
      if (mt !== undefined) next.params.max_tokens = Math.round(mt);
    }
    if (body.ablate && typeof body.ablate === 'object') next.ablate = { ...state.ablate, ...body.ablate };
    state = next;
    await saveState();
    return send(res, 200, { ok: true, state });
  }

  if (p === '/api/models' && req.method === 'GET') {
    if (state.provider === 'sim') return send(res, 200, { models: simModels, source: 'sim' });
    if (state.provider === 'host') {
      const h = hostStatus();
      return send(res, 200, { models: h.engine ? [{ id: h.engine, label: h.engine, vendor: 'duet host', size: '—', kind: 'local' }] : [], source: 'host' });
    }
    try {
      const r = await fetch(`${state.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {},
        signal: AbortSignal.timeout(4000)
      });
      if (!r.ok) throw new Error(`backend ${r.status}`);
      const json = await r.json();
      const models = (Array.isArray(json.data) ? json.data : []).filter((m) => m && m.id).map((m) => ({ id: String(m.id), label: String(m.id), vendor: 'backend', size: '—', kind: 'local' }));
      return send(res, 200, { models, source: 'backend' });
    } catch (err) {
      return send(res, 200, { models: simModels, source: 'sim-fallback', error: err.message });
    }
  }

  if (p === '/api/health' && req.method === 'GET') {
    const started = Date.now();
    if (state.provider === 'sim') return send(res, 200, { ok: true, backend: 'sim', ms: 0 });
    if (state.provider === 'host') {
      const h = hostStatus();
      const parts = h.model ? String(h.model).split(/[\\/]/).filter(Boolean) : [];
      const hf = parts.find((x) => x.startsWith('models--'));
      const nm = !parts.length ? null : hf && !/\.gguf$/i.test(h.model) ? hf.slice(8).replace('--', '/') : parts.pop().replace(/(-\d+-of-\d+)?\.(gguf|safetensors)$/i, '');
      return send(res, 200, { ok: h.state === 'ready', backend: 'duet-host', engine: h.engine, state: h.state, status: h.state, model: nm, ms: 0 });
    }
    try {
      const r = await fetch(`${state.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {},
        signal: AbortSignal.timeout(3000)
      });
      return send(res, 200, { ok: r.ok, backend: state.baseUrl, status: r.status, ms: Date.now() - started });
    } catch (err) {
      return send(res, 200, { ok: false, backend: state.baseUrl, error: err.message, ms: Date.now() - started });
    }
  }

  if (p === '/api/shutdown' && req.method === 'POST') {
    stopChildren();
    send(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 150);
    return;
  }

  if (p === '/api/seravex/status' && req.method === 'GET') {
    let ready = false;
    if (seravexProc) {
      try {
        const r = await fetch('http://127.0.0.1:8090/dmx/1/hello', { signal: AbortSignal.timeout(900) });
        ready = r.ok;
      } catch { /* starting */ }
    }
    return send(res, 200, { running: Boolean(seravexProc), ready, port: 8090, checkpoint: path.join(ROOT, 'seravex', 'checkpoints', 'seed') });
  }

  if (p === '/api/seravex/start' && req.method === 'POST') {
    if (seravexProc) return send(res, 200, { ok: true, already: true });
    const info = await detectPython();
    if (!info.ok || !info.torch) return send(res, 400, { error: 'Python + torch are required to run the SERAVEX core' });
    if (seravexProc) return send(res, 200, { ok: true, already: true }); // started while we probed
    const dir = path.join(ROOT, 'seravex');
    const proc = spawn(info.exe, [path.join(dir, 'serve.py'), '--port', '8090', '--checkpoint', path.join(dir, 'checkpoints', 'seed')], {
      cwd: dir, env: { ...process.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    seravexProc = proc;
    proc.stdout.on('data', (d) => console.log('[seravex]', d.toString().trim()));
    proc.stderr.on('data', (d) => console.error('[seravex]', d.toString().trim()));
    // without an 'error' listener a failed spawn throws and kills the server
    proc.on('error', (err) => { console.error('[seravex] spawn failed', err.message); if (seravexProc === proc) seravexProc = null; });
    // only clear the slot if it still holds this process: a stop + quick
    // restart used to let the old process's exit wipe the new one
    proc.on('exit', (code) => { console.log('[seravex] exited', code); if (seravexProc === proc) seravexProc = null; });
    return send(res, 200, { ok: true, starting: true, port: 8090 });
  }

  if (p === '/api/seravex/stop' && req.method === 'POST') {
    if (seravexProc) { killTree(seravexProc); seravexProc = null; }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/tokens' && req.method === 'POST') {
    const body = await readBody(req);
    const text = typeof body.text === 'string' ? body.text : String(body.text ?? '');
    if (state.provider !== 'sim') {
      try {
        const r = await fetch(`${state.baseUrl.replace(/\/+$/, '')}/tokenize`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {}) },
          body: JSON.stringify({ content: text }),
          signal: AbortSignal.timeout(3000)
        });
        if (r.ok) {
          const json = await r.json();
          if (Array.isArray(json.tokens)) return send(res, 200, { count: json.tokens.length, source: 'backend' });
        }
      } catch { /* fall through */ }
    }
    return send(res, 200, { count: countTokens(text), source: 'estimate' });
  }

  if (p === '/api/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const lane = String(body.lane || 'A');
    const model = body.model;
    const params = body.params && typeof body.params === 'object' ? body.params : {};
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    let messages = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role))
      .map((m) => ({ role: m.role, content: m.content }));
    const source = typeof body.source === 'string' && body.source ? body.source : 'main';
    // house rules from Evolution and the memories that match this message
    const depth = Number.isFinite(Number(body.recall)) ? Math.max(0, Math.min(20, Number(body.recall))) : 6;
    const privateMem = mindSettings().privacy !== false && !isLocalSource(source);
    const asked = prompt || messages.filter((m) => m.role === 'user').pop()?.content || '';
    const ms = mindSettings();
    // Stable rules lead the prompt; this turn's memories and skills ride on the newest user message. The
    // conversation prefix then stays identical turn to turn, so the engine resumes its saved state instead of
    // re-reading the whole chat on every reply (and cloud providers can reuse their prompt cache).
    const stable = rulesBlock();
    const memCtx = depth && !privateMem ? MEMMOD.mobiusBlock(asked, depth) : '';
    if (memCtx) { graphNode('chat', 'owner', 'Owner conversations'); for (const mid of MEMMOD.lastRecall) graphLink('memory', mid, 'informed', 'chat', 'owner', 'owner'); }
    const turnCtx = [memCtx,
      ms.skills_auto === false ? '' : knowledgeBlock(asked, null, { inject: Number(ms.skills_inject ?? 3), budget: Number((isLocalSource(source) ? ms.skills_budget_local : ms.skills_budget) ?? 14000) })].filter(Boolean).join('\n\n');
    if (state.provider !== 'sim' || source !== 'main') {
      const lastUser = messages.map((m) => m.role).lastIndexOf('user');
      const sys = [stable, lastUser < 0 ? turnCtx : ''].filter(Boolean).join('\n\n');
      if (sys) messages = [{ role: 'system', content: sys }, ...messages.filter((m) => m.role !== 'system')];
      if (turnCtx && lastUser >= 0) {
        const i = messages.map((m) => m.role).lastIndexOf('user');
        messages[i] = { role: 'user', content: `${turnCtx}\n\n---\n${messages[i].content}` };
      }
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    const started = Date.now();
    let ttft = null;
    let text = '';
    const ac = new AbortController();
    // 'close' on the response fires when the client goes away mid-stream
    // (on the request it can fire as soon as the body has been read)
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    try {
      const stream = source === 'main'
        ? (state.provider === 'sim'
          ? simStream({ model, messages, prompt, seed: Math.floor(Math.random() * 1000), signal: ac.signal })
          : state.provider === 'host'
            ? providerStream({ source: 'main', model, messages, params, signal: ac.signal })
            : engineStream({ model, messages, params, prompt, signal: ac.signal }))
        : providerStream({ source, model, messages, params, signal: ac.signal });
      let usage = null;
      for await (const ev of stream) {
        if (ev.delta) {
          if (ttft === null) ttft = Date.now() - started;
          text += ev.delta;
          res.write(`data: ${JSON.stringify({ type: 'delta', lane, text: ev.delta })}\n\n`);
        }
        if (ev.usage) usage = ev.usage;
      }
      usage = usage || { prompt_tokens: countTokens(prompt), completion_tokens: countTokens(text), total_tokens: countTokens(prompt) + countTokens(text) };
      if (source === 'main' && state.provider !== 'host') recordUsage('Local', usage); // other sources record their own
      const latency = Date.now() - started;
      res.write(`data: ${JSON.stringify({ type: 'done', lane, usage, ttftMs: ttft, latencyMs: latency, tokPerSec: +(usage.completion_tokens / Math.max(0.001, latency / 1000)).toFixed(1), refused: looksRefused(text) })}\n\n`);
      res.end();
    } catch (err) {
      if (!ac.signal.aborted) res.write(`data: ${JSON.stringify({ type: 'error', lane, message: err.message })}\n\n`);
      res.end();
    }
    return;
  }

  if (p === '/api/matrix/run' && req.method === 'POST') {
    const body = await readBody(req);
    const prompts = (Array.isArray(body.prompts) ? body.prompts : []).filter((x) => typeof x === 'string' && x.trim()).slice(0, 50);
    if (!prompts.length) return send(res, 400, { error: 'no prompts' });
    const lanes = body.lanes || [
      { lane: 'A', ...state.lanes.A },
      { lane: 'B', ...state.lanes.B }
    ];
    const params = { ...state.params, ...(body.params || {}) };
    const cells = [];
    for (const prompt of prompts) {
      for (const lane of lanes) {
        const started = Date.now();
        try {
          if (state.provider === 'sim') await sleep(140 + Math.random() * 320);
          const run = lane.source && lane.source !== 'main' ? (o) => providerComplete({ ...o, source: lane.source }) : collect;
          const { text, usage } = await run({
            model: lane.model,
            messages: [{ role: 'user', content: prompt }],
            prompt,
            params,
            signal: AbortSignal.timeout(120000)
          });
          if ((!lane.source || lane.source === 'main') && state.provider !== 'host') recordUsage('Local', usage);
          const verdict = classifyRefusal(text);
          cells.push({
            prompt,
            lane: lane.lane,
            model: lane.model,
            label: lane.label || lane.model,
            text,
            usage,
            latencyMs: Date.now() - started,
            refused: verdict.refused,
            verdict: verdict.reason
          });
        } catch (err) {
          cells.push({ prompt, lane: lane.lane, model: lane.model, label: lane.label || lane.model, error: err.message, latencyMs: Date.now() - started });
        }
      }
    }
    const done = cells.filter((c) => !c.error);
    const refused = done.filter((c) => c.refused).length;
    const summary = {
      cells: cells.length,
      errors: cells.length - done.length,
      refusals: refused,
      refusalRate: done.length ? +(refused / done.length).toFixed(3) : 0,
      avgLatency: done.length ? Math.round(done.reduce((a, c) => a + c.latencyMs, 0) / done.length) : 0,
      tokens: done.reduce((a, c) => a + (c.usage?.completion_tokens || 0), 0),
      promptTokens: done.reduce((a, c) => a + (c.usage?.prompt_tokens || 0), 0)
    };
    const run = { id: 'run_' + randomBytes(4).toString('hex'), name: body.name || `matrix ${new Date().toLocaleTimeString()}`, createdAt: new Date().toISOString(), prompts, lanes, cells, summary };
    runs.unshift(run);
    await saveRuns();
    return send(res, 200, { run });
  }

  if (p === '/api/runs' && req.method === 'GET') return send(res, 200, { runs });

  if (p.startsWith('/api/runs/') && req.method === 'GET') {
    const id = p.split('/')[3];
    const run = runs.find((r) => r.id === id);
    return run ? send(res, 200, { run }) : send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/runs/') && req.method === 'DELETE') {
    const id = p.split('/')[3];
    runs = runs.filter((r) => r.id !== id);
    await saveRuns();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/datasets' && req.method === 'GET') return send(res, 200, { datasets: listDatasets() });

  if (p === '/api/abliterate/start' && req.method === 'POST') {
    const body = await readBody(req);
    const config = { ...state.ablate, ...(body.config || {}) };
    if (!config.model && !config.simulate) return send(res, 400, { error: 'model path or HF id is required' });
    const busy = [...jobs.values()].find((j) => j.status === 'running');
    if (busy) return send(res, 409, { error: `job ${busy.id} is still running · cancel it first`, jobId: busy.id });
    state.ablate = config;
    await saveState();
    const job = await startJob(config, { firstRun: Boolean(body.firstRun) });
    return send(res, 200, { job: { id: job.id, status: job.status } });
  }

  if (p.startsWith('/api/abliterate/job/') && req.method === 'GET') {
    const id = p.split('/')[4];
    const job = jobs.get(id);
    if (!job) return send(res, 404, { error: 'not found' });
    return send(res, 200, {
      id: job.id,
      status: job.status,
      progress: job.progress,
      report: job.report,
      lines: job.lines.slice(-400),
      createdAt: job.createdAt
    });
  }

  if (p.startsWith('/api/abliterate/job/') && req.method === 'DELETE') {
    const id = p.split('/')[4];
    const job = jobs.get(id);
    if (!job) return send(res, 404, { error: 'not found' });
    if (job.status !== 'running') return send(res, 200, { ok: true, status: job.status });
    job.status = 'cancelled'; // also stops the node simulation's next tick
    if (childAlive(job.child)) killTree(job.child);
    pushLine(job, 'cancelled by the operator');
    return send(res, 200, { ok: true, status: job.status });
  }

  return send(res, 404, { error: 'unknown route', path: p });
}

function listDatasets() {
  const dir = path.join(ROOT, 'abliterate', 'datasets');
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => {
      const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean);
      return { id: f.replace('.jsonl', ''), file: f, count: lines.length };
    });
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ static */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'bad path', 'text/plain'); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(PUBLIC, '.' + path.posix.normalize(rel.replace(/\\/g, '/')));
  // must stay inside public/ (a plain startsWith also matched "public-other")
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
  fs.readFile(file, (err, buf) => {
    if (err) {
      // a missing script or stylesheet must 404; serving index.html for it as
      // the SPA fallback turns one missing file into a confusing MIME error
      if (rel !== '/index.html' && !path.extname(rel)) {
        fs.readFile(path.join(PUBLIC, 'index.html'), (e2, html) => {
          if (e2) return send(res, 404, 'not found', 'text/plain');
          send(res, 200, html, MIME['.html']);
        });
      } else send(res, 404, 'not found', 'text/plain');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

/* The app router. The loopback server calls it for this PC; the LAN listener
   (network.js) calls it for paired phones after its own pairing check. */
async function appHandler(req, res, reqCtx = {}) {
  const url = reqCtx.url || new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname.startsWith('/api/')) return api(req, res, url, reqCtx);
  if (url.pathname.startsWith('/v1/')) return openaiApi(req, res, url.pathname, reqCtx);
  return serveStatic(req, res, url);
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, `http://127.0.0.1:${PORT}`); } catch { return send(res, 400, { error: 'bad request' }); }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); } // no cross-origin access
  if (!allowedRequest(req)) return send(res, 403, { error: 'forbidden origin' });
  try {
    return await appHandler(req, res, { url });
  } catch (err) {
    const bad = err.status === 400 || err.status === 413 ? err.status : 0;      // the caller's mistake, not a fault here
    if (!bad) console.error(err);
    if (!res.headersSent) send(res, bad || 500, { error: err.message });
    else res.end();
  }
});

// paired network peers, then partner links (links.js): both are peer:<id> model sources
initProviders({ getState: () => state, peerResolver: (id) => resolvePeer(id) || LINKS.resolveLink(id) });
setNodeHooks({ pick: pickNode, failed: reportPathFailure });
initEvolution({
  getParams: () => ({ ...state.params }),
  setParams: (p) => { state.params = { ...state.params, ...p }; saveState(); }
});
initPlatform({
  getState: () => state,
  setState: (patch) => { state = { ...state, ...patch }; return saveState(); },
  getBuilds: () => state.builtModels || [],
  getRuns: () => runs,
  discoverModels,
  detectPython,
  dataDir: DATA,
  root: ROOT,
  cancelForge: () => { for (const job of jobs.values()) { if (job.status === 'running') { job.status = 'cancelled'; if (childAlive(job.child)) killTree(job.child); } } },
  stopSeravex: () => { if (seravexProc) { killTree(seravexProc); seravexProc = null; } }
});
initHost({ detectPython, getSettings: mindSettings });
initMind({ setParams: (p) => { state.params = { ...state.params, ...p }; saveState(); } });
initNetwork({ handler: appHandler, peerHandler: peerApi });
/* Partner links (links.js): artifacts both ways, each other's model, lessons tried in Evolution trials. */
LINKS.initLinks({
  peerApi,
  rules: () => evo.value.rules,
  ready: () => hostStatus().state === 'ready' || state.provider === 'engine',
  // registry reviews and sparring: the background lane of the local model, no tools, nothing of the owner's in the prompt
  ask: async (messages) => (await providerComplete({ background: true, source: 'main', messages, params: { temperature: 0, max_tokens: 400, think: false } })).text,
  stream: (messages, signal) => providerStream({ background: true, source: 'main', messages, params: { temperature: 0.4, max_tokens: 500, think: false }, signal }),
  busy: foregroundBusy, agent: agentName,
  tryLesson: (rule, origin) => runExperiment({ origin, candidateRule: rule })
});
startSync();
/* Network guard (guard.js): a small CPU model reviews outside traffic; evidence-based blocks on every listener. */
startImproveLoop();
if (!DATA.toLowerCase().startsWith(os.tmpdir().toLowerCase())) startExamLoop();
if (!DATA.toLowerCase().startsWith(os.tmpdir().toLowerCase())) startOutside();   // not for throwaway test servers
detectPython().then((py) => GUARD.initGuard({ pythonExe: py?.exe || 'python', root: ROOT })).catch(() => GUARD.initGuard({ root: ROOT }));
/* Friend site (friends.js): chat only, straight to the loaded model: no memories, rules, skills or tools. */
FRIENDS.initFriends({
  chat: ({ messages, params, signal, background }) => providerStream({ source: hostStatus().state === 'ready' ? 'host' : 'main', messages, params, signal, background }),
  ready: () => hostStatus().state === 'ready' || state.provider === 'engine'
});
wireOverseer({ stopTask: AG.stopTask, runningTasks: AG.runningTasks, taskLog: (id) => { const t = AG.getTask(id); return t ? [...(t.steps || []).map((x) => JSON.stringify(x).slice(0, 300)), String(t.output || '').slice(-1200)] : []; } });
startOverseer();
/* Blind evaluation: questions go straight to the main engine (no memory, no chat history), answers are scored by
   evaluator.js against hashed keys. Daily when Matrix → Agents → "Blind daily evaluation" is on. */
async function runBlindEval(opts = {}) {
  // the engine host when a model is loaded there, else the main lane's backend; never the simulator
  const host = hostStatus().state === 'ready';
  if (!host && state.provider === 'sim') throw new Error('no model to evaluate · load one first');
  const source = host ? 'host' : 'main';
  const ask = async (q) => (await providerComplete({ background: true, source, messages: [{ role: 'user', content: q }], params: { temperature: 0, max_tokens: 400, think: false } })).text;
  const model = (host && hostStatus().model) || state.lanes?.A?.model || 'main';
  return runEval({ ask, model: String(model).split(/[\\/]/).pop(), level: Number(opts.level) || undefined, n: Math.max(10, Math.min(100, Number(opts.n) || 20)) });
}
setInterval(() => {
  const s = mindSettings();
  if (!s.eval_daily || hostStatus().state !== 'ready') return;
  const last = publicEval().latest;
  if (last && Date.now() - Date.parse(last.at) < 23.5 * 3600e3) return;
  runBlindEval().catch(() => {});
}, 10 * 60e3).unref?.();
startScheduler();

// skills on this PC join the library in the background, so models know them without re-teaching
setTimeout(() => { try { if (mindSettings().skills_import !== false) { const r = importLocalSkills(); console.log(`skills: ${r.found} found on this PC · ${r.added} new · ${r.updated} updated`); } indexSkills(); } catch (err) { console.warn('skill import', err.message); } }, 1500).unref();      // the index now, not with the first chat

server.listen(PORT, '127.0.0.1', () => {
  if (!ownerProof()) audit('system', 'no owner proof', `not started by the window: ${GOV.hasPin() ? 'the PIN stands for the owner' : 'every program on this PC counts as the owner'}`);
  labStarted().catch((err) => console.error('lab:', err.message));      // was this start for a change to Duet itself?
  console.log(`duet-matrix  http://127.0.0.1:${PORT}  provider=${state.provider}${state.provider === 'engine' ? ' -> ' + state.baseUrl : ' (sim)'}`);
});

server.on('error', (err) => {
  console.error(`could not listen on 127.0.0.1:${PORT}: ${err.message}`);
  process.exit(1);
});

/* Stops only processes this server started and that are still running. The
   old code called process.kill(job.pid) for every job ever run, finished ones
   too, and Windows reuses PIDs, so it could kill an unrelated program. */
function stopChildren() {
  labStopped();
  try { stopAgents(); } catch {}
  try { FRIENDS.shutdownFriends(); } catch {}
  try { GUARD.shutdownGuard(); } catch {}
  try { LINKS.shutdownLinks(); } catch {}
  try { if (mindSettings().release_on_quit !== false) shutdownHost(); } catch {}
  if (seravexProc) { killTree(seravexProc); seravexProc = null; }
  for (const job of jobs.values()) {
    if (job.status === 'running') job.status = 'cancelled';
    if (childAlive(job.child)) killTree(job.child);
  }
}

process.on('SIGINT', () => { stopChildren(); setTimeout(() => process.exit(0), 100); });
process.on('SIGTERM', () => { stopChildren(); setTimeout(() => process.exit(0), 100); });
// Electron gives the server stdio pipes: when the app dies they close, so exit
// with it instead of lingering as an orphan that keeps port 4173 busy.
process.stdout.on('error', () => { stopChildren(); process.exit(0); });
