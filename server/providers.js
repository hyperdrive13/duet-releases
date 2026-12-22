/* Model sources. Every place that talks to a model (chat lanes, agents,
   schedules, evolution, the prompt matrix) goes through here.

   Source ids:
     main          the engine set in Models → Connection (sim or an engine adapter)
     seravex       the bundled SERAVEX core (DMX/1 on 127.0.0.1:8090)
     ep:<id>       one of the local endpoints (PolyStrata, llama.cpp, LM Studio, vLLM, …)
     bay:<id>      a Station bay: claude (Anthropic API), chatgpt, gemini, grok, local
     peer:<id>     another Duet Matrix on the network, paired with its code (DMX/1)

   Connection kinds: sim · dmx (Duet's own protocol) · anthropic (Anthropic
   SDK) · relay (internal adapter for outside engines and vendor APIs that use
   the chat-completions wire; Duet never serves that format itself).        */
import { AsyncLocalStorage } from 'node:async_hooks';
import { dmxEngines, dmxExchange } from './dmx.js';
import Anthropic from '@anthropic-ai/sdk';
import { store, recordUsage, usedToday, audit, knobs } from './core.js';
import { replyFor, chunksOf, countTokens } from './mock.js';
import { cpuStream, cpuInfo } from './guard.js';
import { hostStatus, waitReady as hostWait, cameBack, HOST_PORT } from './host.js';
import { whereTo, forCpu } from './engines.js';
import { fitResult, fold } from './workcare.js';
import { CLI, cliReady, cliStream } from './premium.js';

const DEFAULT_BAYS = [
  { id: 'claude', name: 'Claude', role: 'reasoner · anthropic', color: 'var(--yellow)', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', apiKey: '', budget: 300000, gears: ['files', 'cmd', 'web'], on: true },
  { id: 'gemini', name: 'Gemini', role: 'critic · google', color: 'var(--cyan)', kind: 'relay', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', apiKey: '', budget: 300000, gears: ['web', 'files'], on: true },
  { id: 'chatgpt', name: 'ChatGPT', role: 'builder · chatgpt', color: 'var(--green)', kind: 'relay', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', apiKey: '', budget: 300000, gears: ['files', 'cmd'], on: true },
  { id: 'grok', name: 'Grok', role: 'wildcard · xai', color: 'var(--violet)', kind: 'relay', baseUrl: 'https://api.x.ai/v1', model: 'grok-4', apiKey: '', budget: 300000, gears: ['web'], on: true },
  { id: 'local', name: 'Local', role: 'core · this pc', color: 'var(--magenta)', kind: 'main', baseUrl: '', model: '', apiKey: '', budget: 600000, gears: ['files', 'cmd', 'web', 'forge'], on: true }
];

export const bays = store('bays.json', { items: DEFAULT_BAYS });
// add bays introduced by newer builds, keep the owner's settings for existing ones
for (const d of DEFAULT_BAYS) if (!bays.value.items.some((b) => b.id === d.id)) bays.value.items.push(structuredClone(d));
for (const b of bays.value.items) { if (b.kind === 'openai') b.kind = 'relay'; if (b.role === 'builder · openai') b.role = 'builder · chatgpt'; } // older bays.json

let getState = () => ({ provider: 'sim', baseUrl: '', apiKey: '', endpoints: [], lanes: {} });
let peerResolver = () => null;
export function initProviders(opts) {
  getState = opts.getState;
  if (opts.peerResolver) peerResolver = opts.peerResolver;
}
export function setPeerResolver(fn) { peerResolver = fn; }

/* Compute nodes. `auto` runs on this PC while it is free; when its engine is
   already generating, the job goes to the least busy paired node that has a
   model loaded (network.js pickNode), so two jobs run at once on two GPUs. */
let nodePicker = () => null;
let pathFailed = () => {};
export function setNodeHooks({ pick, failed }) { if (pick) nodePicker = pick; if (failed) pathFailed = failed; }
let localJobs = 0;
export const localLoad = () => localJobs;
const isLocalSource = (id) => ['main', 'host', 'bay:local'].includes(String(id || 'main'));
export function autoSource() {
  const s = knobs.settings || {};
  const mode = s.node_offload || 'busy';                 // off | busy | prefer
  if (mode === 'off') return 'main';
  const n = nodePicker();
  if (!n) return 'main';
  if (mode === 'prefer' || localJobs > 0) return `peer:${n.id}`;
  return 'main';
}

const HOST_URL = `http://127.0.0.1:${HOST_PORT}`;
const trimUrl = (u) => String(u || '').replace(/\/+$/, '');
function localSampling(params) {
  const s = knobs.settings || {};
  const pick = (k, v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? { [k]: Number(v) } : {});
  return { ...pick('top_k', params.top_k ?? s.top_k), ...pick('min_p', params.min_p ?? s.min_p), ...pick('repeat_penalty', params.repeat_penalty ?? s.repeat_penalty), ...((params.seed ?? s.seed) >= 0 ? { seed: Number(params.seed ?? s.seed) } : {}) };
}

/* A bay without an API key runs over the subscription CLI on this PC, when there is one (premium.js). */
export const viaCli = (b) => Boolean(b && !b.apiKey && CLI[b.id] && cliReady(b.id));
const cliModel = (b) => (CLI[b.id].models.includes(b.model) ? b.model : CLI[b.id].model);
/* A bay is "ready" when it can actually be called. */
export function bayReady(b) {
  if (!b || b.on === false) return false;
  if (b.kind === 'main' || viaCli(b)) return true;
  return Boolean(b.apiKey && b.baseUrl && b.model);
}

/* Resolves a source id (+ optional model) to a concrete connection. */
export function resolve(sourceId = 'main', model) {
  const st = getState();
  let id = String(sourceId || 'main');
  if (id === 'auto') id = autoSource();
  if (id === 'main' || id === 'bay:local') {
    const lane = st.lanes?.A || {};
    if (st.provider === 'sim') return { kind: 'sim', label: 'Local · sim', usageKey: 'Local', model: model || lane.model || 'sim' };
    if (st.provider === 'host') return { kind: 'dmx', baseUrl: HOST_URL, token: '', model: model || '', label: 'Local · Duet host', usageKey: 'Local', autoModel: true };
    return { kind: 'relay', baseUrl: trimUrl(st.baseUrl), apiKey: st.apiKey || '', model: model || lane.model || '', label: 'Local', usageKey: 'Local', autoModel: true, local: true };
  }
  if (id === 'cpu') {
    const c = cpuInfo();
    if (!c.model) throw new Error('no CPU model set · Settings → Network guard');
    return { kind: 'cpu', model: c.model, label: 'CPU model', usageKey: 'CPU' };
  }
  if (id === 'host') return { kind: 'dmx', baseUrl: HOST_URL, token: '', model: model || '', label: 'Duet host', usageKey: 'Local', autoModel: true };
  if (id === 'seravex') return { kind: 'dmx', baseUrl: 'http://127.0.0.1:8090', token: '', model: model || 'seravex-seed', label: 'SERAVEX', usageKey: 'SERAVEX', autoModel: true };
  if (id.startsWith('ep:')) {
    const ep = (st.endpoints || []).find((e) => e.id === id.slice(3));
    if (!ep) throw new Error(`unknown endpoint ${id}`);
    return { kind: 'relay', baseUrl: trimUrl(ep.url), apiKey: ep.apiKey || '', model: model || ep.model || '', label: ep.label, usageKey: `Local · ${ep.label}`, autoModel: true, local: true };
  }
  if (id.startsWith('bay:')) {
    const b = bays.value.items.find((x) => x.id === id.slice(4));
    if (!b) throw new Error(`unknown bay ${id}`);
    if (b.on === false) throw new Error(`${b.name} bay is dark`);
    if (viaCli(b)) return { kind: 'cli', who: b.id, model: CLI[b.id].models.includes(model) ? model : cliModel(b), label: b.name, usageKey: b.name, bay: b };
    if (!b.apiKey) throw new Error(`${b.name} has no API key · add it in Station → Bays`);
    return { kind: b.kind === 'anthropic' ? 'anthropic' : 'relay', baseUrl: trimUrl(b.baseUrl), apiKey: b.apiKey, model: model || b.model, label: b.name, usageKey: b.name, bay: b };
  }
  if (id.startsWith('peer:')) {
    const p = peerResolver(id.slice(5));
    if (!p) throw new Error('that network peer is not paired or not reachable');
    return { kind: 'dmx', baseUrl: trimUrl(p.baseUrl), token: p.token, model: model || '', label: `Peer · ${p.name}`, usageKey: `Peer · ${p.name}`, autoModel: true, peerId: id.slice(5) };
  }
  throw new Error(`unknown source ${id}`);
}

/* ---------------------------------------------------------- model listing */
const modelCache = new Map();
export async function listModels(conn, { fresh = false } = {}) {
  if (conn.kind === 'sim') return [];
  if (conn.kind === 'cli') return CLI[conn.who].models;
  const key = `${conn.kind}|${conn.baseUrl}|${conn.apiKey || conn.token || ''}`;
  const hit = modelCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.ids;
  let ids = [];
  try {
    if (conn.kind === 'dmx') {
      ids = await dmxEngines(conn.baseUrl, conn.token);
    } else if (conn.kind === 'anthropic') {
      const client = new Anthropic({ apiKey: conn.apiKey, timeout: 8000, maxRetries: 0 });
      for await (const m of client.models.list()) { ids.push(m.id); if (ids.length > 60) break; }
    } else {
      const r = await fetch(`${conn.baseUrl}/models`, { headers: conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}, signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = await r.json();
        ids = (Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : []).map((m) => m && (m.id || m.name)).filter(Boolean).map(String);
      }
    }
  } catch { /* unreachable: no list */ }
  modelCache.set(key, { at: Date.now(), ids });
  return ids;
}

/* Local servers that check the model name answer 404 for an id they do not
   serve. When the server lists its models, fall back to the first one. */
async function pickModel(conn) {
  if (!conn.autoModel) return conn.model;
  const ids = await listModels(conn);
  if (!ids.length || ids.includes(conn.model)) return conn.model || ids[0] || 'default';
  return ids[0];
}

/* ------------------------------------------------------- anthropic client */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
function anthropicRequest(conn, body) {
  const req = { ...body, model: conn.model };
  // refusal fallbacks: server-side re-run on a fallback model, routed by category
  if (FALLBACK_MODELS.has(conn.model)) { req.betas = ['server-side-fallback-2026-07-01']; req.fallbacks = 'default'; }
  return req;
}
const anthropicClients = new Map();
function anthropicClient(apiKey) {
  if (!anthropicClients.has(apiKey)) anthropicClients.set(apiKey, new Anthropic({ apiKey }));
  return anthropicClients.get(apiKey);
}

/* Splits Duet's internal role/content messages into Anthropic's system + messages. */
function toAnthropic(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + m.content; // roles must alternate
    else out.push({ role: m.role, content: String(m.content) });
  }
  if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: '(continue)' });
  return { system, messages: out };
}

/* ------------------------------------------------------------ text stream */
/* Streams a plain chat reply: yields {delta} pieces then one {usage}. */
/* Foreground first. Background jobs (memory summaries, Evolution trials, nightly reviews, evaluations) on the local
   model wait while a person is waiting for a reply, and one that is running when a reply is asked for is stopped
   at once (it starts over later): a reply never queues behind housekeeping on the one GPU. DUET_PREEMPT=0: off. */
/* Three lanes on the local model: a person's chat, then the crew (agents at work, asCrew), then housekeeping. A chat
   that comes in while a crew member writes stops that reply; it starts over as soon as the chat's reply is out (the
   engine keeps the agent's state, so only the words written so far are lost). After three such stops in a row a crew
   reply is left to finish, so a busy chat cannot keep the crew from ever getting on. */
const laneOf = new AsyncLocalStorage();
export const asCrew = (fn) => laneOf.run('crew', fn), asChat = (fn) => laneOf.run('chat', fn);
let chatActive = 0;
const crewRunning = new Set();

let fgActive = 0, fgLast = 0;
const bgRunning = new Set();   // AbortControllers of running background local jobs
const preemptOn = () => process.env.DUET_PREEMPT !== '0';
const bootAt = Date.now();
/* How long nobody has been waiting for a reply (0 = somebody is now). */
export const idleMs = () => (fgActive > 0 ? 0 : Date.now() - Math.max(fgLast, bootAt));
export const foregroundBusy = () => fgActive > 0 || Date.now() - fgLast < 3000;
class Preempted extends Error { constructor() { super('preempted by a reply'); this.preempted = true; } }

export async function* streamChat({ source = 'main', model, messages, params = {}, signal, background = false, anyEngine = false, lane = '' }) {
  const src = String(source || 'main') === 'auto' ? autoSource() : source;
  // One engine system (engines.js): only plain "main" on Duet's own host is routed; 'host' always means the GPU engine
  // (benchmarks, tuning), and 'cpu' always the CPU engine.
  if (['main', 'bay:local'].includes(String(src || 'main')) && getState().provider === 'host'
    && whereTo({ background, anyEngine, busy: foregroundBusy(), chars: messages.reduce((a, m) => a + String(m.content).length, 0) }) === 'cpu') {
    const small = background ? messages : forCpu(messages);
    if (!background) { fgActive++; audit('system', 'engine', 'no GPU model is loaded: the CPU model answers'); }
    try { yield* streamChatOn({ source: 'cpu', messages: small, params: { ...params, max_tokens: Math.min(Number(params.max_tokens) || 700, background ? 1200 : 700) }, signal }); }
    finally { if (!background) { fgActive--; fgLast = Date.now(); } }
    return;
  }
  const local = isLocalSource(src);
  if (!local || !preemptOn()) {
    if (local) localJobs++;
    try { yield* streamChatOn({ source: src, model, messages, params, signal }); } finally { if (local) localJobs--; }
    return;
  }
  if (!background && (lane || laneOf.getStore()) === 'crew') {
    for (let stops = 0; ; stops++) {
      while (chatActive > 0) {
        if (signal?.aborted) throw new Error('stopped');
        await new Promise((r) => setTimeout(r, 25));
      }
      for (const ac of bgRunning) ac.abort(new Preempted());
      const ac = new AbortController(), onOuter = () => ac.abort(signal.reason);
      if (signal?.aborted) onOuter(); else signal?.addEventListener('abort', onOuter, { once: true });
      if (stops < 3) crewRunning.add(ac);
      fgActive++; localJobs++;
      try { yield* streamChatOn({ source: src, model, messages, params, signal: ac.signal }); return; }
      catch (err) { if (!(ac.signal.reason instanceof Preempted)) throw err; }
      finally { crewRunning.delete(ac); localJobs--; fgActive--; fgLast = Date.now(); signal?.removeEventListener('abort', onOuter); }
      yield { restart: true };                                 // what was written so far does not count
    }
  }
  if (!background) {
    fgActive++; chatActive++;
    for (const ac of [...bgRunning, ...crewRunning]) ac.abort(new Preempted());   // the reply goes first
    localJobs++;
    try { yield* streamChatOn({ source: src, model, messages, params, signal }); } finally { localJobs--; fgActive--; chatActive--; fgLast = Date.now(); }
    return;
  }
  // background: wait for a quiet moment; stopped by a reply means start over later (nothing was shown to anyone)
  for (let attempt = 0; ; attempt++) {
    while (foregroundBusy()) {
      if (signal?.aborted) throw new Error('stopped');
      await new Promise((r) => setTimeout(r, 250));
    }
    const ac = new AbortController();
    const onOuter = () => ac.abort(signal.reason);
    signal?.addEventListener('abort', onOuter, { once: true });
    bgRunning.add(ac);
    localJobs++;
    const pieces = [];
    try {
      for await (const ev of streamChatOn({ source: src, model, messages, params, signal: ac.signal })) pieces.push(ev);
      for (const ev of pieces) yield ev;
      return;
    } catch (err) {
      if (!(ac.signal.reason instanceof Preempted) || attempt >= 20) throw err;
    } finally { bgRunning.delete(ac); localJobs--; signal?.removeEventListener('abort', onOuter); }
  }
}

async function* streamChatOn({ source, model, messages, params, signal }) {
  let conn = resolve(source, model);
  // the model is being loaded right now (a switch, or a tuning cycle): the reply waits for it instead of failing
  if (conn.kind === 'dmx' && conn.baseUrl === HOST_URL && hostStatus().state === 'loading') await hostWait(180_000);
  // a node on two ports: if the chosen path fails before any text arrives, retry once on the other path
  if (conn.kind === 'dmx' && conn.peerId) {
    let text = '', usage = null;
    const tries = 1 + Math.max(0, Math.min(5, Number(knobs.settings?.retries ?? 1)));   // Matrix: Stream retries
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        const engine = await pickModel(conn);
        for await (const ev of dmxExchange(conn.baseUrl, conn.token, { engine, messages, params, signal })) {
          if (ev.delta) { text += ev.delta; yield ev; }
          if (ev.usage) usage = ev.usage;
        }
        break;
      } catch (err) {
        if (text || signal?.aborted || attempt === tries - 1 || !/fetch failed|ECONN|socket|network|timeout/i.test(String(err.message || err.cause))) throw err;
        pathFailed(conn.baseUrl);
        conn = resolve(source, model);
      }
    }
    usage ||= { prompt_tokens: countTokens(messages.map((m) => m.content).join(' ')), completion_tokens: countTokens(text) };
    recordUsage(conn.usageKey, usage);
    yield { usage };
    return;
  }
  if (conn.kind === 'sim') {
    const prompt = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    const text = replyFor({ model: conn.model, messages, prompt, seed: Math.floor(Math.random() * 1000) });
    for (const piece of chunksOf(text)) {
      if (signal?.aborted) return;
      if (piece.trim()) { yield { delta: piece }; await new Promise((r) => setTimeout(r, 8 + Math.random() * 26)); }
    }
    const usage = { prompt_tokens: countTokens(prompt), completion_tokens: countTokens(text) };
    recordUsage(conn.usageKey, usage);
    yield { usage };
    return;
  }
  if (conn.kind === 'cli') {
    for await (const ev of cliStream({ who: conn.who, model: conn.model, messages, signal })) { if (ev.usage) recordUsage(conn.usageKey, ev.usage); yield ev; }
    return;
  }
  if (conn.kind === 'cpu') {
    let text = '';
    for await (const piece of cpuStream({ messages, params, signal })) { text += piece; yield { delta: piece }; }
    const usage = { prompt_tokens: countTokens(messages.map((m) => m.content).join(' ')), completion_tokens: countTokens(text) };
    recordUsage(conn.usageKey, usage);
    yield { usage };
    return;
  }
  if (conn.kind === 'dmx') {
    const engine = await pickModel(conn);
    let usage = null, text = '';
    for (let attempt = 0; ; attempt++) {
      try {
        for await (const ev of dmxExchange(conn.baseUrl, conn.token, { engine, messages, params, signal })) {
          if (ev.delta) { text += ev.delta; yield ev; }
          if (ev.usage) usage = ev.usage;
        }
        break;
      } catch (err) {
        // the engine lost the card and restarts itself (host.js): the reply is written again, once. Agents take back
        // what they had so far; for anyone else only a reply that had not begun can be repeated.
        const own = laneOf.getStore();
        if (attempt || signal?.aborted || conn.baseUrl !== HOST_URL || (text && !own)
          || !/illegal|misaligned|program counter|stack error|launch|ecc|gpu is lost|context is destroyed|fetch failed|terminated|ECONN|socket/i.test(`${err.message} ${err.cause?.message || ''}`) || !(await cameBack())) throw err;
        if (text) { text = ''; yield { restart: true }; }
      }
    }
    usage ||= { prompt_tokens: countTokens(messages.map((m) => m.content).join(' ')), completion_tokens: countTokens(text) };
    recordUsage(conn.usageKey, usage);
    yield { usage };
    return;
  }
  if (conn.kind === 'anthropic') {
    const { system, messages: msgs } = toAnthropic(messages);
    const client = anthropicClient(conn.apiKey);
    const stream = client.beta.messages.stream(anthropicRequest(conn, {
      max_tokens: Math.max(1024, Number(params.max_tokens) || 16000),
      ...(system ? { system } : {}),
      messages: msgs
    }), { signal });
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') yield { delta: ev.delta.text };
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') yield { delta: '\n\n> declined by the model' };
    const usage = { prompt_tokens: final.usage?.input_tokens || 0, completion_tokens: final.usage?.output_tokens || 0 };
    recordUsage(conn.usageKey, usage);
    yield { usage };
    return;
  }
  const useModel = await pickModel(conn);
  const headers = { 'content-type': 'application/json' };
  if (conn.apiKey) headers.authorization = `Bearer ${conn.apiKey}`;
  const send = (withUsage) => fetch(`${conn.baseUrl}/chat/completions`, {
    method: 'POST', headers, signal,
    body: JSON.stringify({
      model: useModel, messages, stream: true,
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.top_p !== undefined ? { top_p: params.top_p } : {}),
      ...(params.max_tokens ? { max_tokens: params.max_tokens } : {}),
      // the Matrix sampling knobs local engines understand (vendor APIs reject them)
      ...(conn.local ? localSampling(params) : {}),
      ...(withUsage ? { stream_options: { include_usage: true } } : {})
    })
  });
  // ask for usage in the stream; servers that do not know the field get a plain retry
  let res = await send(true);
  if (res.status === 400 || res.status === 422) res = await send(false);
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new Error(`${conn.label} ${res.status}: ${body.slice(0, 300) || res.statusText}`);
  }
  const decoder = new TextDecoder();
  let buffer = '', usage = null, text = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        const d = j.choices?.[0]?.delta?.content || '';
        if (d) { text += d; yield { delta: d }; }
        if (j.usage) usage = j.usage;
      } catch { /* skip malformed frame */ }
    }
  }
  if (!usage) usage = { prompt_tokens: countTokens(messages.map((m) => m.content).join(' ')), completion_tokens: countTokens(text) };
  recordUsage(conn.usageKey, usage);
  yield { usage };
}

/* One-shot completion without tools. */
export async function complete({ source = 'main', model, messages, params = {}, signal, background = false, anyEngine = false }) {
  let text = '', usage = null;
  for await (const ev of streamChat({ source, model, messages, params, signal, background, anyEngine })) {
    if (ev.restart) text = '';
    if (ev.delta) text += ev.delta;
    if (ev.usage) usage = ev.usage;
  }
  return { text, usage };
}

/* ----------------------------------------------------- tool conversations */
/* An agent conversation that keeps the provider's own message format, so
   Anthropic thinking blocks and relay tool_call ids go back unchanged.

   const convo = conversation({ source, model, system, tools })
   convo.user(text)
   const { text, calls, done } = await convo.step(signal)
   convo.results([{ id, content, isError }])
   convo.add(text)          joins the message the model reads next
   convo.step(signal, onText, { last })   last: no tools any more, whatever it writes is the answer
   onFold: what must be read again after the conversation was shortened   */
/* Local models write tool-call JSON by hand: Windows paths with single backslashes, trailing commas, smart quotes or
   a code fence around it. Strict JSON first, then a repaired copy. */
export function looseJSON(raw) {
  try { return JSON.parse(raw); } catch { /* repair below */ }
  let t = String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g, '').replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'");
  t = t.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g, (m) => (m.length > 1 ? m : '\\\\'));      // lone backslashes (D:\path, D:\users) -> escaped, pairs stay
  t = t.replace(/,\s*([}\]])/g, '$1');                     // trailing commas
  try { return JSON.parse(t); } catch { /* last try: unescaped quotes are not repairable safely */ }
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i >= 0 && j > i) return JSON.parse(t.slice(i, j + 1));
  throw new Error('not JSON');
}

/* Where the JSON object that starts at `from` ends (texts in it may hold braces and tags), or -1. */
export function jsonEnd(s, from) {
  let depth = 0, inText = false, esc = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (inText) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inText = false; continue; }
    if (c === '"') inText = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}
const FILES = new Set(['write_file', 'edit_file', 'artifact', 'save_memory', 'write_skill']);

/* A call whose text has quotes inside quotes (node -e "..." in a command) is no JSON any more, but it is clear what was
   meant: the known arguments of that tool, one after the other, each from its key to the next one. */
export function looseCall(raw, tools) {
  const name = raw.match(/"name"\s*:\s*"([\w.-]+)"/)?.[1], tool = tools.find((t) => t.name === name);
  const at = raw.search(/"(?:arguments|parameters)"\s*:\s*\{/);
  if (!tool || at < 0) return null;
  const keys = Object.keys(tool.parameters?.properties || {});
  if (!keys.length) return { name, args: {} };
  const body = raw.slice(raw.indexOf('{', at) + 1).replace(/[\s}]*$/, ''), marks = [];
  for (const m of body.matchAll(new RegExp(`(?:^|,)\\s*"(${keys.join('|')})"\\s*:\\s*`, 'g'))) if (!marks.some((x) => x.key === m[1])) marks.push({ key: m[1], from: m.index, to: m.index + m[0].length });
  if (!marks.length) return null;
  const args = {};
  marks.forEach((m, i) => {
    let v = body.slice(m.to, marks[i + 1]?.from).trim();
    if (v.startsWith('"')) {
      v = v.slice(1).replace(/"$/, '').replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (all, c) => (c[0] === 'u' && c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' }[c] ?? all));
    } else { try { v = JSON.parse(v); } catch { /* as it is */ } }
    args[m.key] = v;
  });
  return (tool.parameters.required || []).every((k) => args[k] !== undefined) ? { name, args } : null;
}

export function conversation({ source = 'main', model, system = '', tools = [], think = false, thinkBudget = 768, onFold }) {
  const sourceId = source;
  const conn = resolve(source, model);
  const label = conn.label;
  let usageTotal = { prompt_tokens: 0, completion_tokens: 0 };
  const addUsage = (u) => {
    if (!u) return;
    usageTotal.prompt_tokens += u.prompt_tokens || 0;
    usageTotal.completion_tokens += u.completion_tokens || 0;
    recordUsage(conn.usageKey, u);
  };

  if (conn.kind === 'dmx' || conn.kind === 'cpu' || conn.kind === 'cli') {
    // DMX/1 engines (and the CPU model) get tools through the prompt: the model calls them with <tool_call>{json}</tool_call>
    // (the format Qwen and most open models are trained on) and reads results back as <tool_response>.
    const toolBlock = tools.length ? [
      '# Tools',
      'You can call tools. To call one, write exactly:',
      '<tool_call>\n{"name": "<tool name>", "arguments": {<arguments as JSON>}}\n</tool_call>',
      'You may make several calls in one reply. After your calls, stop and wait: the results come back in <tool_response> blocks. When the work is finished, answer normally without any tool call.',
      'Available tools · name(arguments): what it does · arguments marked ? are optional:',
      ...tools.map((t) => { const pr = t.parameters?.properties || {}; const req = new Set(t.parameters?.required || []); return `- ${t.name}(${Object.keys(pr).map((k) => `${k}${req.has(k) ? '' : '?'}${pr[k].enum ? `: ${pr[k].enum.join('|')}` : ''}`).join(', ')}): ${t.description}`; })
    ].join('\n') : '';
    const msgs = [{ role: 'system', content: [toolBlock, system].filter(Boolean).join('\n\n') }].filter((m) => m.content);
    let pending = [], trouble = false;
    const cid = () => 'dc_' + Math.random().toString(36).slice(2, 10);
    const add = (text) => { const m = msgs.at(-1); if (m?.role === 'user') m.content += `\n\n${text}`; else msgs.push({ role: 'user', content: text }); };
    const parseCalls = (text) => {
      const calls = [];
      // a call without its closing tag counts too: the model ended it its own way, or the reply was cut in the middle
      const rx = /<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|(?=<tool_call>)|$)/g;
      let m;
      while ((m = rx.exec(text))) {
        // a complete call first: its texts may speak of tool calls themselves
        const at = text.indexOf('{', m.index + 11);
        if (at >= 0 && /^\s*(?:```(?:json)?\s*)?$/.test(text.slice(m.index + 11, at))) {
          const end = jsonEnd(text, at);
          let j = null; if (end > 0) { try { j = JSON.parse(text.slice(at, end)); } catch { /* the ways below */ } }
          if (j?.name) {
            const args = typeof j.arguments === 'string' ? (() => { try { return looseJSON(j.arguments); } catch { return {}; } })() : (j.arguments || j.parameters || {});
            calls.push({ id: cid(), name: String(j.name), args });
            const close = /^\s*(?:```\s*)?<\/tool_call>/.exec(text.slice(end));
            rx.lastIndex = end + (close ? close[0].length : 0);
            continue;
          }
        }
        // no closing tag of any kind: the reply ended in the middle of the call (length, a full window)
        const wrongEnd = !m[2] && /<\/(?:arg|invoke|antml|parameters?|arguments|tool)\b[^>]*>?\s*$/.test(m[1]);
        const cut = !m[2] && !wrongEnd;
        const raw = m[1].trim().replace(/^```(?:json)?\s*|\s*```$/g, '').replace(/(?:\s*<\/?(?:arg|invoke|antml|parameters?|arguments|tool)\b[^>]*>?)+\s*$/, '');
        if (!raw) { if (!m[0]) rx.lastIndex++; continue; }
        // Qwen's XML call style: <function=name><parameter=key>value</parameter>...</function>
        const fx = raw.match(/^<function=([\w.-]+)>([\s\S]*?)(?:<\/function>)?$/);
        if (fx) {
          const args = {};
          for (const pm of fx[2].matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*<\/parameter>/g)) {
            let v = pm[2];
            try { v = JSON.parse(v); } catch { /* plain text value */ }
            args[pm[1]] = v;
          }
          calls.push({ id: cid(), name: fx[1], args });
          continue;
        }
        try {
          const j = looseJSON(raw);
          const args = typeof j.arguments === 'string' ? looseJSON(j.arguments) : (j.arguments || j.parameters || {});
          if (j.name) calls.push({ id: cid(), name: String(j.name), args });
        } catch {
          let c = cut ? null : looseCall(raw, tools);
          if (c && wrongEnd && FILES.has(c.name)) c = null;          // half a file is worse than another try
          if (c) { calls.push({ id: cid(), ...c }); continue; }
          calls.push({ id: cid(), name: '__bad_call', args: { raw: raw.slice(0, 300), cut } });
          audit('agent', 'bad tool call', raw.slice(0, 300));
        }
      }
      if (calls.length) return calls;
      // hosts that drop special tokens lose the <tool_call> tags: accept bare {"name": .., "arguments": ..} objects
      const names = new Set(tools.map((t) => t.name));
      for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
        let depth = 0, inStr = false, esc = false, end = -1;
        for (let j = i; j < text.length; j++) {
          const ch = text[j];
          if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
          if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}' && --depth === 0) { end = j; break; }
        }
        if (end < 0) break;
        try {
          const j = JSON.parse(text.slice(i, end + 1));
          if (j && names.has(j.name) && (j.arguments || j.parameters)) {
            const args = typeof j.arguments === 'string' ? JSON.parse(j.arguments) : (j.arguments || j.parameters || {});
            calls.push({ id: cid(), name: j.name, args, span: [i, end + 1] });
            i = end;
          }
        } catch { /* not a call */ }
      }
      return calls;
    };
    return {
      label, conn, get usage() { return usageTotal; },
      user(text) { msgs.push({ role: 'user', content: text }); }, add,
      async step(signal, onText, { warm = false, last: closing = false } = {}) {
        let text = '', u = null, last = 0;
        // Qwen3 family (the 35B on the GPU, the 30B on the CPU), no thinking: temperature 0.7, top_p 0.8, top_k 20 is
        // the trained setting; a little cooler keeps tool-call JSON exact. The Matrix settings still win.
        const s = knobs.settings || {};
        // a run that outgrew its window is folded instead of failing (about 3.2 characters a token; the CPU engine holds 16K)
        const limit = conn.kind === 'cpu' ? 30000 : conn.kind === 'cli' ? 400000 : Math.max(24000, Math.min(Number(s.agent_window) || 60000, Math.floor((Number(s.ctx_size) || 32768) * 0.8)) * 3.2);
        const folded = fold(msgs, limit);
        if (folded) { audit('system', 'conversation folded', `${msgs.length} messages`); msgs.splice(0, msgs.length, ...folded); const again = onFold?.(); if (again) add(again); }
        // thinking first, and again when something went wrong; the plain steps in between do not need it
        const thinkNow = Boolean(think) && !closing && (!msgs.some((m) => m.role === 'assistant') || trouble);
        const params = { temperature: Number(s.agent_temp ?? 0.6), top_p: 0.8, ...(s.top_k == null || s.top_k === '' ? { top_k: 20 } : {}), max_tokens: Number(s.agent_max_tokens) || 8192, think: thinkNow, ...(thinkNow ? { think_budget: thinkBudget } : {}) };
        if (warm) { params.max_tokens = 1; params.think = false; }
        for await (const ev of streamChat({ source: sourceId, model, messages: msgs, params, signal, background: warm })) {
          if (ev.restart) text = '';
          if (ev.delta) {
            if (!text && onText?.raw) onText.raw(Date.now(), msgs.map((m) => m.content.length), msgs[msgs.length - 1].content);
            text += ev.delta;
            // live text for the chat window: what comes before any tool call (a half-written tag is held back)
            if (onText && Date.now() - last > 120) {
              const cut = text.indexOf('<tool_call>');
              const shown = (cut >= 0 ? text.slice(0, cut) : text).replace(/<[a-z_]*$/, '');
              last = Date.now(); onText(shown);
            }
          }
          if (ev.usage) u = ev.usage;
        }
        usageTotal.prompt_tokens += u?.prompt_tokens || 0;
        usageTotal.completion_tokens += u?.completion_tokens || 0;
        msgs.push({ role: 'assistant', content: text });
        const calls = tools.length && !closing ? parseCalls(text) : [];
        let visible = text.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|(?=<tool_call>)|$)/g, '');
        for (const c of [...calls].reverse()) if (c.span) visible = visible.slice(0, c.span[0]) + visible.slice(c.span[1]);
        visible = visible.trim();
        if (!calls.length) return { text: visible || (closing ? '' : text), calls: [], done: true };
        pending = calls;
        const good = calls.filter((c) => c.name !== '__bad_call');
        return { text: visible, calls: good, done: false };
      },
      results(results) {
        const byId = new Map(pending.map((c) => [c.id, c]));
        const parts = results.map((r) => `<tool_response>\n${byId.get(r.id)?.name || 'tool'}${r.isError ? ' (error)' : ''}: ${fitResult(byId.get(r.id)?.name || 'tool', r.content, conn.kind === 'cpu' ? 5000 : conn.kind === 'cli' ? 60000 : 12000)}\n</tool_response>`);
        trouble = results.some((r) => r.isError) || pending.some((c) => c.name === '__bad_call');
        for (const c of pending) if (c.name === '__bad_call' && c.args.cut) parts.push('<tool_response>\nerror: your reply ended in the middle of the last call (length limit), so that call was NOT run. Make it again on its own. For a long file: write_file with the first part, then edit_file to add the rest piece by piece.\n</tool_response>');
          else if (c.name === '__bad_call') parts.push(`<tool_response>\nerror: that tool call was not valid JSON (${c.args.raw}) · write {"name": ..., "arguments": {...}}\n</tool_response>`);
        pending = [];
        msgs.push({ role: 'user', content: parts.join('\n') || '<tool_response>\n(no result)\n</tool_response>' });
      }
    };
  }

  if (conn.kind === 'sim') {
    const msgs = [];
    return {
      label, conn, get usage() { return usageTotal; },
      user(text) { msgs.push({ role: 'user', content: text }); }, add(text) { msgs.push({ role: 'user', content: text }); },
      async step() {
        const prompt = msgs.filter((m) => m.role === 'user').pop()?.content || '';
        const text = replyFor({ model: 'sim', messages: msgs, prompt, seed: msgs.length });
        addUsage({ prompt_tokens: countTokens(prompt), completion_tokens: countTokens(text) });
        msgs.push({ role: 'assistant', content: text });
        return { text, calls: [], done: true };
      },
      results() {}
    };
  }

  if (conn.kind === 'anthropic') {
    const client = anthropicClient(conn.apiKey);
    const msgs = [];
    const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters, eager_input_streaming: true }));
    return {
      label, conn, get usage() { return usageTotal; },
      user(text) { msgs.push({ role: 'user', content: text }); },
      add(text) { const m = msgs.at(-1); if (m?.role !== 'user') msgs.push({ role: 'user', content: text }); else if (typeof m.content === 'string') m.content += `\n\n${text}`; else m.content.push({ type: 'text', text }); },
      async step(signal, _onText, { last = false } = {}) {
        const stream = client.beta.messages.stream(anthropicRequest(conn, {
          max_tokens: 64000,
          ...(system ? { system } : {}),
          output_config: { effort: 'high' },
          ...(toolDefs.length ? { tools: toolDefs, ...(last ? { tool_choice: { type: 'none' } } : {}) } : {}),
          messages: msgs
        }), { signal });
        const msg = await stream.finalMessage();
        addUsage({ prompt_tokens: msg.usage?.input_tokens || 0, completion_tokens: msg.usage?.output_tokens || 0 });
        msgs.push({ role: 'assistant', content: msg.content }); // unchanged, thinking blocks included
        const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (msg.stop_reason === 'refusal') return { text: text || 'The model declined this task.', calls: [], done: true, refused: true };
        if (msg.stop_reason === 'pause_turn') return { text, calls: [], done: false };
        const calls = msg.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input && typeof b.input === 'object' ? b.input : {} }));
        if (msg.stop_reason === 'max_tokens' && calls.length) {
          // a tool call cut off by max_tokens may carry partial input: do not run it
          msgs.push({ role: 'user', content: calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: 'Your tool call was cut off by the output limit. Retry with a smaller input.', is_error: true })) });
          return { text, calls: [], done: false };
        }
        return { text, calls, done: !calls.length };
      },
      results(list) {
        // all results for one turn go back in a single user message
        msgs.push({ role: 'user', content: list.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: fitResult('tool', r.content, 60000), ...(r.isError ? { is_error: true } : {}) })) });
      }
    };
  }

  // relay adapter (outside engines and vendor APIs)
  const msgs = system ? [{ role: 'system', content: system }] : [];
  const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  let toolsSupported = toolDefs.length > 0;
  let useModel = null;
  return {
    label, conn, get usage() { return usageTotal; },
    user(text) { msgs.push({ role: 'user', content: text }); },
    add(text) { const m = msgs.at(-1); if (m?.role === 'user') m.content += `\n\n${text}`; else msgs.push({ role: 'user', content: text }); },
    async step(signal, _onText, { last = false } = {}) {
      if (!useModel) useModel = await pickModel(conn);
      const headers = { 'content-type': 'application/json' };
      if (conn.apiKey) headers.authorization = `Bearer ${conn.apiKey}`;
      const send = (withTools) => fetch(`${conn.baseUrl}/chat/completions`, {
        method: 'POST', headers, signal,
        body: JSON.stringify({ model: useModel, messages: msgs, ...(withTools ? { tools: toolDefs, tool_choice: last ? 'none' : 'auto' } : {}) })
      });
      let res = await send(toolsSupported);
      if (!res.ok && toolsSupported && res.status >= 400 && res.status < 500) {
        // servers without tool support reject the field: continue as plain chat
        const body = await res.text().catch(() => '');
        if (/tool|function/i.test(body)) { toolsSupported = false; res = await send(false); }
        else throw new Error(`${label} ${res.status}: ${body.slice(0, 300)}`);
      }
      if (!res.ok) throw new Error(`${label} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
      const j = await res.json();
      addUsage(j.usage);
      const m = j.choices?.[0]?.message || { role: 'assistant', content: '' };
      msgs.push({ role: 'assistant', content: m.content ?? '', ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) });
      const calls = (m.tool_calls || []).map((tc) => {
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = { __invalid: tc.function?.arguments }; }
        return { id: tc.id, name: tc.function?.name, args };
      });
      return last ? { text: m.content || '', calls: [], done: true } : { text: m.content || '', calls, done: !calls.length };
    },
    results(list) {
      for (const r of list) msgs.push({ role: 'tool', tool_call_id: r.id, content: fitResult('tool', r.content, 60000) });
    }
  };
}

/* ------------------------------------------------------------- bay admin */
export function publicBays() {
  return bays.value.items.map((b) => ({
    id: b.id, name: b.name, role: b.role, color: b.color, kind: b.kind, baseUrl: b.baseUrl, model: b.model,
    hasKey: Boolean(b.apiKey), keyHint: b.apiKey ? `…${b.apiKey.slice(-4)}` : '', budget: b.budget, gears: b.gears,
    cli: viaCli(b) ? { via: CLI[b.id].via, models: CLI[b.id].models, model: cliModel(b) } : null,
    on: b.on !== false, ready: bayReady(b), usedToday: usedToday(b.kind === 'main' ? 'Local' : b.name)
  }));
}

export function updateBay(id, patch) {
  const b = bays.value.items.find((x) => x.id === id);
  if (!b) throw new Error('unknown bay');
  if (patch.on !== undefined) b.on = Boolean(patch.on);
  if (patch.model !== undefined) b.model = String(patch.model).trim();
  if (patch.baseUrl !== undefined && b.kind !== 'main') {
    const u = new URL(String(patch.baseUrl).trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error('base URL must be http(s)');
    b.baseUrl = trimUrl(u.toString());
  }
  if (patch.apiKey !== undefined && b.kind !== 'main') b.apiKey = String(patch.apiKey).trim();
  if (patch.budget !== undefined) b.budget = Math.max(0, Number(patch.budget) || 0);
  bays.save();
  audit('owner', 'bay update', `${b.name}${patch.apiKey !== undefined ? ' · key changed' : ''}${patch.on !== undefined ? ` · ${b.on ? 'lit' : 'dark'}` : ''}`);
  return b;
}

/* True when the bay is over its daily token budget (background work stops). */
export function overBudget(sourceId) {
  if (!String(sourceId).startsWith('bay:') && sourceId !== 'main') return false;
  const id = sourceId === 'main' ? 'local' : sourceId.slice(4);
  const b = bays.value.items.find((x) => x.id === id);
  if (!b || !b.budget) return false;
  return usedToday(b.kind === 'main' ? 'Local' : b.name) >= b.budget;
}
