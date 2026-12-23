/* The engine improvement loop (Matrix: SERAVEX autopilot = tune). Both models take part, neither is the judge:

     the GPU model proposes ONE engine setting to try, the CPU model reviews it, and this code measures and decides.

   A change is kept only when, on the same fixed prompts, every greedy answer is byte-identical to before AND the goal
   speed is up by more than the drift of the old setting, measured before and after (at least 3%). Anything else is put back and the model reloaded. What was
   learned becomes a tool-verified memory and a journal entry, which both models read before the next proposal, so the
   same thing is never tried twice. It runs only when nobody has talked to the models for a while, stops as soon as
   somebody does, and puts the old settings back first. Settings only: code ideas go to the journal for the owner. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { store, audit, knobs, ROOT, reserved, MIN_VRAM_RESERVE } from './core.js';
export { MIN_VRAM_RESERVE };
import { complete, streamChat, idleMs, localLoad } from './providers.js';
import { hostStatus, loadModel } from './host.js';
import { settings as mindSettings, saveSettings } from './mind.js';
import { addMemory } from './memory.js';
import { liveCount } from './agents.js';
import { gov } from './governance.js';
import { addEntry } from './seravex.js';

/* What may be tried, with every allowed value. The VRAM reserve is not here on purpose (the owner's rule: 2.5 GB or more). */
export const KNOBS = {
  core_cpu_experts: ['auto', 'off', 'on'],
  core_mtp_drafts: ['0', '1', '2', '3'],
  core_draft_vocab: [16384, 32768, 49152, 65536],
  core_chunk: [0, 1024, 4096],
  core_adapt_every: [32, 64, 128, 256],
  core_adapt_swaps: [4, 8, 16, 32],
  core_adapt_decay: [0.8, 0.9, 0.95],
  core_attn_split: [1024, 2048, 4096],
  core_stage_min: [32, 64, 128],
  core_lookup: [true, false],
  core_expert_profile: [true, false]
};

const IM = store('improve.json', { tried: {}, pending: null, last: null, runs: 0, kept: 0 });
const modelKey = (m) => String(m || '').split(/[\\/]/).pop();
const same = (a, b) => String(a) === String(b);

/* What is left to try on this model from where the settings stand now. */
export function untried(model, current) {
  const t = IM.value.tried[modelKey(model)] || {};
  const out = [];
  for (const [k, vals] of Object.entries(KNOBS)) for (const v of vals) if (k === 'core_mtp_drafts' && same(current[k] ?? 0, 0)) continue;      // auto measures this itself, on every text: a trial only costs two reloads
    else if (!same(v, current[k]) && !t[`${k}=${v}`]) out.push({ setting: k, value: v });
  return out;
}

/* A model's proposal, or null: must be an untried pair from the list (never anything else it may invent). */
export function parseProposal(text, options) {
  const m = String(text || '').match(/\{[\s\S]*?\}/);
  if (!m) return null;
  let j; try { j = JSON.parse(m[0]); } catch { return null; }
  const hit = options.find((o) => o.setting === j.setting && same(o.value, j.value));
  return hit ? { ...hit, why: String(j.why || '').replace(/\s+/g, ' ').slice(0, 240) } : null;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
/* How much faster b is than a, prompt by prompt (0.05 = 5%): the median ratio, so one odd run decides nothing. */
export const gain = (a, b) => (a.length && a.length === b.length && a.every((v) => v > 0) ? median(b.map((v, i) => v / a[i])) - 1 : 0);

/* Keep or put back. before / next / after: { answers: [hash], decode: [tok/s per prompt], prompt: [tok/s] }.
   `after` is the old setting measured again once the new one is unloaded: speed drifts (warm-up, other apps on the
   card), so the new setting must beat the old one on both sides, by more than the old one differs from itself. */
export function judge(before, next, after = before) {
  const both = (k) => ({ low: Math.min(gain(before[k], next[k]), gain(after[k], next[k])), drift: Math.abs(gain(before[k], after[k])) });
  const d = both('decode'), p = both('prompt');
  const numbers = `decode ${Math.round(median(before.decode))} -> ${Math.round(median(next.decode))} tok/s (old setting again: ${Math.round(median(after.decode))}), prompt ${Math.round(median(before.prompt))} -> ${Math.round(median(next.prompt))} tok/s`;
  if (!before.answers.length || before.answers.join() !== next.answers.join()) return { keep: false, why: 'the answers changed', numbers };
  if (d.low > Math.max(0.03, d.drift) && p.low > -0.05) return { keep: true, why: `decode +${(d.low * 100).toFixed(1)}%`, numbers };
  if (p.low > Math.max(0.05, p.drift) && d.low > -0.02) return { keep: true, why: `prompt reading +${(p.low * 100).toFixed(1)}%`, numbers };
  return { keep: false, why: 'not faster beyond the noise', numbers };
}

/* ------------------------------------------------------------ measuring */
const FIXED = [
  'Explain in about 150 words how a refrigerator moves heat from the inside to the outside.',
  'Write a JavaScript function that merges two sorted arrays into one sorted array, then explain its running time in two sentences.',
  'A train leaves at 14:20 and travels 210 km at 84 km/h. When does it arrive? Show the steps.'
];
class Interrupted extends Error {}
let started = 0;
const checkOwner = () => { if (idleMs() < Date.now() - started) throw new Interrupted('somebody is using the models'); };

async function lastStats() {
  const st = hostStatus();
  const h = await (await fetch(`http://127.0.0.1:${st.port}/health`, { signal: AbortSignal.timeout(3000) })).json();
  return h.core?.last || {};
}
async function ask(prompt, max) {
  checkOwner();
  let text = '';
  for await (const ev of streamChat({ source: 'host', background: true, messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: max, think: false } })) if (ev.delta) text += ev.delta;
  checkOwner();
  return { text, last: await lastStats() };
}
/* One engine state: a warm-up pass (the first replies after a load are slow), then three passes over the fixed prompts;
   the speed of a prompt is its median. stable = every pass gave the same answers. */
export async function measure() {
  for (const q of FIXED) await ask(q, 220);
  const passes = [];
  for (let n = 0; n < 3; n++) {
    const row = [];
    for (const q of FIXED) { const r = await ask(q, 220); row.push({ hash: createHash('sha1').update(r.text).digest('hex').slice(0, 12), tps: Number(r.last.decode_tps) || 0 }); }
    passes.push(row);
  }
  const reads = [];
  for (let i = 0; i < 3; i++) {
    const tag = Math.random().toString(36).slice(2, 9);   // a fresh start each time, so nothing is reused from the state cache
    const log = Array.from({ length: 150 }, (_, n) => `(${tag}) unit ${['A', 'B', 'C', 'D'][n % 4]}${n % 13} read ${(n * 37) % 900} at step ${n * 7}.`).join('\n');
    reads.push(Number((await ask(`${log}\n\nReply with the word done.`, 4)).last.prompt_tps) || 0);
  }
  return {
    answers: passes[0].map((r) => r.hash), stable: passes.every((row) => row.every((r, i) => r.hash === passes[0][i].hash)),
    decode: FIXED.map((_, i) => median(passes.map((row) => row[i].tps))), prompt: [median(reads)]
  };
}
async function reload() {
  const st = hostStatus();
  await loadModel({ model: st.model, kind: st.kind || 'auto' });
  for (let i = 0; i < 300; i++) { await new Promise((r) => setTimeout(r, 1000)); const s = hostStatus(); if (s.state === 'ready') return true; if (s.state === 'failed' || s.state === 'idle') return false; }
  return false;
}

/* ---------------------------------------------------------- the two models */
const doc = (f, n) => { try { return fs.readFileSync(path.join(ROOT, 'docs', f), 'utf8').slice(0, n); } catch { return ''; } };
const history = (model) => Object.entries(IM.value.tried[modelKey(model)] || {}).slice(-20).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '(nothing tried yet)';

async function propose(model, current, options) {
  const allowed = {}; for (const o of options) (allowed[o.setting] ||= []).push(o.value);
  const prompt = `You tune your own inference engine. Pick ONE setting change most likely to make it faster without changing any answer.

HOW THE ENGINE IS BUILT:
${doc('SYSTEM-MAP.md', 3500)}

CURRENT SETTINGS: ${JSON.stringify(Object.fromEntries(Object.keys(KNOBS).map((k) => [k, current[k]])))}
RESULTS SO FAR ON THIS MODEL:
${history(model)}

ALLOWED CHANGES (setting: values not tried yet): ${JSON.stringify(allowed)}

Answer with JSON only: {"setting": "...", "value": ..., "why": "one sentence"}`;
  const r = await complete({ background: true, source: 'host', params: { temperature: 0.3, max_tokens: 160, think: false }, messages: [{ role: 'user', content: prompt }] });
  // an answer outside the list falls back to the first untried pair: the loop never stalls on a bad proposal
  return parseProposal(r.text, options) || { ...options[0], why: 'next on the list' };
}
async function review(model, p, current) {
  try {
    const { helperRun } = await import('./guard.js');
    const t = await helperRun([{ role: 'user', content: `You review engine changes for another model. Results so far:\n${history(model)}\n\nProposal: change ${p.setting} from ${current[p.setting]} to ${p.value}. Reason given: ${p.why}\nIt will be measured and undone if it does not help. In one sentence: what do you expect, and what is the risk?` }], 90);
    return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch { return ''; }
}

/* ------------------------------------------------------------- one cycle */
let running = false;
export const improveStatus = () => ({ running, ...IM.value, left: hostStatus().model ? untried(hostStatus().model, mindSettings()).length : null });

/* Put back what an interrupted or crashed cycle left behind (also at start-up). */
export function restorePending() {
  const p = IM.value.pending;
  if (!p) return false;
  saveSettings({ [p.setting]: p.from });
  IM.value.pending = null; IM.save();
  addEntry({ kind: 'result', note: `${p.setting} put back to ${p.from} (the cycle did not finish)`, outcome: 'rolled back' });
  return true;
}

export async function improveOnce() {
  if (running) return { skipped: 'already running' };
  const st = hostStatus();
  if (st.state !== 'ready' || !st.model) return { skipped: 'no model is loaded' };
  if (gov.value.estop) return { skipped: 'emergency stop is on' };
  running = true; started = Date.now();
  const model = st.model;
  try {
    restorePending();
    const current = mindSettings();
    const options = untried(model, current);
    if (!options.length) return (IM.value.last = { at: new Date().toISOString(), note: 'every setting has been measured on this model' });
    const base = await measure();
    if (!base.stable) {
      // the same prompt gave two different greedy answers with nothing changed: no measurement can be trusted
      addEntry({ kind: 'note', note: 'the same prompts gave different answers twice with nothing changed, tuning paused. Causes seen: the CPU expert tier (it rounds differently from the GPU: core_cpu_experts auto or off) or memory errors on this PC' });
      return (IM.value.last = { at: new Date().toISOString(), note: 'answers are not repeatable: tuning paused' });
    }
    const p = await propose(model, current, options);
    const opinion = await review(model, p, current);
    checkOwner();
    const from = current[p.setting];
    IM.value.pending = { setting: p.setting, from, to: p.value, at: new Date().toISOString() }; IM.save();
    saveSettings({ [p.setting]: p.value });
    if (Number(mindSettings().vram_reserve_gb) < MIN_VRAM_RESERVE) saveSettings({ vram_reserve_gb: MIN_VRAM_RESERVE });
    let verdict;
    if (!(await reload())) verdict = { keep: false, why: 'the model did not load with it', numbers: '' };
    else {
      const next = await measure();
      verdict = next.stable ? judge(base, next) : { keep: false, why: 'answers not repeatable with it', numbers: '' };
      if (verdict.keep) {
        // it looks better: measure the old setting once more, so drift can not pass for a gain
        saveSettings({ [p.setting]: from });
        verdict = (await reload()) ? judge(base, next, await measure()) : { keep: false, why: 'could not re-check the old setting', numbers: '' };
        if (verdict.keep) { saveSettings({ [p.setting]: p.value }); await reload(); }
      } else { saveSettings({ [p.setting]: from }); await reload(); }
    }
    if (!verdict.keep && !same(mindSettings()[p.setting], from)) { saveSettings({ [p.setting]: from }); await reload(); }
    const outcome = verdict.keep ? 'kept' : 'rolled back';
    IM.value.pending = null; IM.value.runs += 1; if (verdict.keep) IM.value.kept += 1;
    (IM.value.tried[modelKey(model)] ||= {})[`${p.setting}=${p.value}`] = `${outcome}: ${verdict.why}${verdict.numbers ? ` (${verdict.numbers})` : ''}`;
    IM.value.last = { at: new Date().toISOString(), ...p, from, outcome, ...verdict, review: opinion };
    IM.save();
    addEntry({ kind: 'result', note: `${p.setting} ${from} -> ${p.value} · ${verdict.numbers} · ${verdict.why}${opinion ? ` · CPU model expected: ${opinion.slice(0, 160)}` : ''}`, outcome });
    try { addMemory('procedural', `Engine tuning on ${modelKey(model)}: ${p.setting} ${from} -> ${p.value} was ${outcome}: ${verdict.why}${verdict.numbers ? ` (${verdict.numbers})` : ''}.`, 'mind', { source: 'tool result', verification: 'tool_verified', confidence: 0.95 }); } catch { /* memory is best effort */ }
    audit('seravex', 'engine tuning', `${p.setting} ${from} -> ${p.value} · ${outcome}`);
    return IM.value.last;
  } catch (err) {
    if (restorePending()) {
      // back to the proven settings once the conversation has paused for a minute, never in the middle of it
      for (let i = 0; i < 720 && idleMs() < 60_000; i++) await new Promise((r) => setTimeout(r, 5000));
      await reload().catch(() => {});
    }
    if (err instanceof Interrupted) return (IM.value.last = { at: new Date().toISOString(), note: `stopped: ${err.message}` });
    addEntry({ kind: 'note', note: `tuning cycle failed: ${err.message}`.slice(0, 300) });
    return { error: err.message };
  } finally { running = false; IM.save(); }
}

/* Autopilot "tune": one change at a time, after 20 quiet minutes, every seravex_every_h hours. */
export function startImproveLoop() {
  restorePending();
  setInterval(() => {
    const s = knobs.settings || {};
    if (s.seravex_autopilot !== 'tune' || running || reserved()) return;
    if (idleMs() < 20 * 60_000 || liveCount() > 0 || localLoad() > 0) return;
    const last = Date.parse(IM.value.last?.at || 0) || 0;
    if (Date.now() - last < Math.max(1, Number(s.seravex_every_h) || 6) * 3600_000) return;
    improveOnce().catch(() => {});
  }, 60_000).unref();
}
