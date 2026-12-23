/* The Matrix: Duet's thought-process settings, kept on the server so every
   model that runs through Duet (chat lanes, agents, schedules, peers) is
   driven by the same sampling, roles, memory, evolution and limits. */
import { store, audit, bus, knobs } from './core.js';
import { DEFAULT_SETTINGS } from '../public/js/seed.js';
import { addMemory, graphNode, graphLink, growBranches, unconsolidated, markConsolidated, needAlt, setAlt } from './memory.js';
import { localLoad, idleMs, resolve as resolveSource } from './providers.js';
import { complete, bays } from './providers.js';
import { gov } from './governance.js';
import { evo } from './evolution.js';
import { schedules } from './scheduler.js';

export const mind = store('mind.json', { settings: { ...DEFAULT_SETTINGS } });
mind.value.settings = { ...DEFAULT_SETTINGS, ...mind.value.settings };
if (mind.value.settings.engine === 'openai') mind.value.settings.engine = 'duet-host';
/* The keys that protect: only the owner changes them (routes.js), and they are kept with the governance as well, so an edit
   of mind.json behind Duet's back changes nothing. */
export const OWNER_KEYS = new Set(['self_lab', 'self_modify', 'admin_tools', 'node_remote_load', 'peer_agent_tasks', 'seravex_autopilot', 'internet', 'gear_web', 'gear_files', 'gear_cmd', 'memory_sync', 'memory_sync_private', 'privacy', 'premium_helpers']);
{
  const s = mind.value.settings, kept = gov.value.kept ||= {}, moved = [];
  for (const k of OWNER_KEYS) if (!(k in kept)) kept[k] = s[k]; else if (s[k] !== kept[k]) { moved.push(k); s[k] = kept[k]; }
  if (moved.length) { mind.save(); audit('system', 'settings put back', `mind.json was changed from outside: ${moved.join(', ')}`); }
}
/* Would this patch change one of them? */
export const ownerPatch = (patch) => Object.entries(patch || {}).some(([k, v]) => { const was = mind.value.settings[k]; return OWNER_KEYS.has(k) && (typeof was === 'boolean' ? Boolean(v) !== was : String(v) !== String(was)); });
// a headless compute node (DUET_NODE=1) has no window to tick the box: its paired main PC may load models on it
if (process.env.DUET_NODE === '1' && !mind.value.settings.node_remote_load) { mind.value.settings.node_remote_load = gov.value.kept.node_remote_load = true; gov.save(); mind.save(); }
// 0.4.1: prompt chunk 0 = auto (2048 on tensor-core cards); the old default 256 moves to auto once
if (!mind.value.migr_chunk) { if (mind.value.settings.core_chunk === 256) mind.value.settings.core_chunk = 0; mind.value.migr_chunk = 1; mind.save(); }
knobs.settings = mind.value.settings;

// learn a skill from every finished agent task
bus.on('task-done', (t) => { if (t.status === 'done' && !String(t.origin).startsWith('schedule')) storeSkill(t).catch(() => {}); });

let setParams = () => {};
export function initMind(opts) { setParams = opts.setParams; applySideEffects(mind.value.settings, true); }

export const settings = () => mind.value.settings;

/* Sampling for a role: base sampling plus the role override temperature. */
export function tune(role = 'base') {
  const s = mind.value.settings;
  const t = { temperature: Number(s.temperature), top_p: Number(s.top_p), max_tokens: Number(s.max_tokens), top_k: Number(s.top_k), min_p: Number(s.min_p), repeat_penalty: Number(s.repeat_penalty), seed: Number(s.seed) };
  const roleTemp = { builder: s.role_builder_temp, critic: s.role_critic_temp, judge: s.role_judge_temp }[role];
  if (roleTemp !== undefined) t.temperature = Number(roleTemp);
  return t;
}

function applySideEffects(s, boot = false) {
  // sampling defaults used by chat and the peer endpoint
  setParams({ temperature: Number(s.temperature), top_p: Number(s.top_p), max_tokens: Number(s.max_tokens) });
  // crew gears mirror Security → Autonomy
  gov.value.perms.network = Boolean(s.gear_web);
  gov.value.perms.writes = Boolean(s.gear_files);
  gov.value.perms.commands = Boolean(s.gear_cmd);
  gov.save();
  // local daily budget
  const local = bays.value.items.find((b) => b.id === 'local');
  if (local) { local.budget = Number(s.daily_budget) || 0; bays.save(); }
  // evolution
  evo.value.window = Math.max(2, Math.min(40, Number(s.eval_window) || 8));
  evo.value.minGain = Math.max(0, Number(s.min_gain) || 0) * 100;
  evo.save();
  const nightly = schedules.value.items.find((x) => x.action === 'evolve');
  if (nightly && !boot) { nightly.active = Boolean(s.auto_evolve) && Boolean(s.schedules); }
  schedules.value.enabled = Boolean(s.schedules);
  schedules.save();
}

export function saveSettings(patch) {
  const s = mind.value.settings;
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    const def = DEFAULT_SETTINGS[k];
    s[k] = typeof def === 'number' ? (Number.isFinite(Number(v)) ? Number(v) : def) : typeof def === 'boolean' ? Boolean(v) : String(v);
    if (OWNER_KEYS.has(k)) gov.value.kept[k] = s[k];
  }
  mind.save();
  applySideEffects(s);      // saves the governance, too
  audit('owner', 'matrix saved', `${Object.keys(patch || {}).length} keys`);
  return s;
}

/* Short background writing: the small CPU helper (guard.js) when it runs, else the main model at background priority
   (it waits for, and gives way to, replies). Returns { text, helper }. */
async function helperOrBackground(source, prompt, max_tokens) {
  if (source === 'main' || source === 'host') {
    try {
      const { helperAsk } = await import('./guard.js');
      const t = await helperAsk([{ role: 'user', content: prompt }], 80);
      if (t && t.trim()) return { text: t, helper: true };
    } catch { /* no helper */ }
  }
  const r = await complete({ background: true, source, params: { temperature: 0.2, max_tokens, think: false }, messages: [{ role: 'user', content: prompt }] });
  return { text: r.text, helper: false };
}

/* END SESSION: fold a chat into one episode memory. */
export async function storeEpisode(thread, source = 'main') {
  if (!mind.value.settings.episodes) return null;
  const text = (thread || []).filter((t) => t.text).slice(-16).map((t) => `${t.role === 'user' ? 'Owner' : t.model || 'Duet'}: ${String(t.text).slice(0, 800)}`).join('\n');
  if (!text.trim()) return null;
  const ask = `Summarise this session as ONE memory sentence (max 30 words): what was asked, what was decided or built.\n\n${text}`;
  const r = await helperOrBackground(source, ask, 2000);
  const line = r.text.split('\n').map((x) => x.trim()).find((x) => x.length > 10);
  if (!line) return null;
  // grounded or nothing: a summary must share real words with the session (a broken model's gibberish never becomes memory)
  const words = (x) => new Set(String(x).toLowerCase().match(/[a-z]{4,}/g) || []);
  const src = words(text), got = [...words(line)];
  if (got.length < 3 || got.filter((w) => src.has(w)).length < 2) return null;
  const m = addMemory('episode', line.slice(0, 300), 'mind', { source: 'conversation' });
  graphNode('chat', 'owner', 'Owner conversations'); graphLink('chat', 'owner', 'recorded', 'memory', m.id, 'mind');
  return m;
}

/* After an agent task: keep the reusable how-to as a skill memory. */
export async function storeSkill(task, source = 'main') {
  if (!mind.value.settings.skills || !task?.output || (task.toolCalls || 0) < 2) return null;
  const r = await helperOrBackground(source, `Task: ${task.text}\nResult: ${String(task.output).slice(0, 2000)}\n\nIf this shows a reusable way of doing something, write it as ONE skill sentence (max 30 words) starting with the topic and a colon. If nothing reusable, reply NONE.`, 2000);
  const line = r.text.trim().split('\n')[0];
  if (!line || /^none/i.test(line)) return null;
  if (r.helper) {   // the small model's note must be grounded in the task like a summary (no invented skills)
    const words = (x) => new Set(String(x).toLowerCase().match(/[a-z]{4,}/g) || []);
    const src = words(`${task.text} ${task.output}`), got = [...words(line)];
    if (got.length < 3 || got.filter((w) => src.has(w)).length < 2) return null;
  }
  const m = addMemory('skill', line.slice(0, 300), 'mind', { source: 'tool result', ref: task.id });
  graphLink('task', task.id, 'learned', 'memory', m.id, 'mind');
  return m;
}

/* ---- the Moebius loop, run while the PC is idle ----
   Galaxy growth: memories re-settle into their branches (spiral arms) around the owner nucleus.
   Inversion: lived episodes are consolidated into durable semantic knowledge, linked back to the episodes that
   prove it (spec §6 step 12). Only when nothing is generating, and only with a model on this PC. */
let consolidating = false;
export async function mobiusCycle(force = false) {
  try { (await import('./skills.js')).tidySkills(); } catch { /* next time */ }
  const s = mind.value.settings;
  const out = { branches: 0, consolidated: 0, facts: 0 };
  if (s.memory_branches !== false) { try { out.branches = growBranches(); } catch { /* best effort */ } }
  if ((s.memory_consolidate === false && !force) || consolidating || (!force && localLoad() > 0)) return out;
  const eps = unconsolidated(10);
  if (eps.length < (force ? 1 : 4)) return out;
  consolidating = true;
  try {
    const r = await complete({ background: true, source: 'main', params: { temperature: 0.1, max_tokens: 600, think: false }, messages: [{ role: 'user', content:
      `These are short records of past sessions with the owner. Write the durable knowledge they prove: facts about the owner, their projects, machines, preferences or decisions that will still be true later. One per line, at most 6 lines, each under 30 words, no numbering. Do not guess. If nothing durable, reply NONE.\n\n${eps.map((e) => '- ' + e.content).join('\n')}` }] });
    const lines = String(r.text || '').split('\n').map((x) => x.replace(/^[\s\-*\d.)]+/, '').trim()).filter((x) => x.length > 12 && x.length < 300 && !/^none/i.test(x)).slice(0, 6);
    const ids = [];
    for (const line of lines) {
      try {
        const m = addMemory('semantic', line, 'consolidator', { source: 'consolidation', ref: eps.map((e) => e.id).join(','), verification: 'corroborated' });
        ids.push(m.id);
      } catch { /* secrets filter etc. */ }
    }
    markConsolidated(eps.map((e) => e.id), ids);
    out.consolidated = eps.length; out.facts = ids.length;
  } catch { /* no model loaded: try again later */ } finally { consolidating = false; }
  return out;
}
setInterval(() => { mobiusCycle().catch(() => {}); }, 20 * 60_000).unref();

/* Idle: other words for memories that have none yet (memory.js setAlt), a few at a time. */
let wording = false;
export async function wordMemories(n = 6) {
  const rows = needAlt(n);
  if (!rows.length) return 0;
  const { text } = await complete({ background: true, source: 'main', params: { temperature: 0.2, max_tokens: 60 * rows.length + 60, think: false }, messages: [{ role: 'user', content: `For each numbered note write one line: its number, a colon, then 10 to 14 other single words someone might search with to find it: synonyms, the wider topic, the everyday word for a technical one. Not words already in the note. Nothing else.\n\n${rows.map((r, i) => `${i + 1}: ${r.content.slice(0, 500).replace(/\s+/g, ' ')}`).join('\n')}` }] });
  let done = 0;
  for (const m of text.matchAll(/^\s*(\d+)\s*[:.)]\s*(.+)$/gm)) { const r = rows[Number(m[1]) - 1]; if (r && setAlt(r.id, m[2])) done++; }
  return done;
}
setInterval(async () => {
  if (wording || idleMs() < 60_000 || process.env.DUET_DATA?.includes('duet-') || resolveSource('main').kind === 'sim') return;
  wording = true;
  try { await wordMemories(); } catch { /* no model just now */ } finally { wording = false; }
}, 45_000).unref();
setTimeout(() => { mobiusCycle().catch(() => {}); }, 90_000).unref();

