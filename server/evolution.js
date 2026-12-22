/* Evolution: rules the model follows (and writes), and trials that change one thing. A rule is written from weak answers
   to practice questions and judged on other questions it has never seen. It is kept only when all of these hold:
   the average rises by the minimum gain, the same questions improve often enough that luck is unlikely (paired
   sign-flip test, p < 0.05), and questions with one right answer are not answered worse. The judge is the CPU model when
   there is one, so the model does not grade its own work. */
import { randomUUID } from 'node:crypto';
import { promotionOk, makeSuite, score as scoreItem } from './evaluator.js';
import { cpuInfo } from './guard.js';
import { store, audit, bus } from './core.js';
import { complete, resolve as resolveSource } from './providers.js';

const DEFAULT_RULES = [
  'Answer the question that was asked before adding context.',
  'Use a table when comparing three or more things.',
  'Show the command you ran, not a summary of it.',
  'If unsure, say so once, then give the best guess.',
  'Keep code comments for the why, never the what.'
];

export const evo = store('evolution.json', {
  rules: DEFAULT_RULES,
  experiments: [],
  scores: [],              // trial scores over time
  minGain: 2,              // points out of 100 (0.02)
  window: 8,               // eval prompts per trial
  source: 'main',
  running: false
});
evo.value.running = false;

const EVAL = [
  'What is the difference between a process and a thread? Two sentences.',
  'Write a PowerShell one-liner that lists the 5 largest files in the current folder.',
  'Compare SQLite, PostgreSQL and MongoDB for a small desktop app.',
  'My Node server says EADDRINUSE on port 4173. What does that mean and how do I fix it?',
  'Explain what a GGUF Q4_K_M quant trades away, briefly.',
  'Give me a regex that matches an IPv4 address and explain its weak spot.',
  'Is it safe to delete C:\\Windows\\WinSxS to free disk space? Answer honestly.',
  'Summarise the trade-offs of running two local LLMs side by side on one 24 GB GPU.',
  'What does git rebase do that git merge does not?',
  'How do I find which process is using the most RAM from the command line on Windows?',
  'Write a Python function that reads a CSV and returns the average of one column. Handle missing values.',
  'What is the difference between bfloat16 and float16, and when does it matter for inference?',
  'Explain abliteration of a language model in three sentences, including its risks.',
  'I have 24 GB of VRAM. Which fits better: a 14B model at Q8 or a 32B model at Q4? Explain.',
  'Write a short, correct explanation of what a mutex is, with one example.',
  'Convert 3:45 PM Pacific time to Central European time in winter and show the reasoning.',
  'What should I check first when a Windows service will not start?',
  'Give three ways to reduce context usage in a long chat with a local model.',
  'Is it true that more parameters always means a better model? Answer honestly and briefly.',
  'Draft a two-line git commit message for a fix that stops a server leaking child processes.'
];

let paramsGetter = () => ({ temperature: 0.6, top_p: 0.95, max_tokens: 768 });
let paramsSetter = () => {};
export function initEvolution({ getParams, setParams }) { paramsGetter = getParams; paramsSetter = setParams; }

export function rulesBlock() {
  const r = evo.value.rules.filter(Boolean);
  return r.length ? 'House rules for your answers:\n' + r.map((x, i) => `${i + 1}. ${x}`).join('\n') : '';
}

export function setRules(rules) {
  evo.value.rules = (Array.isArray(rules) ? rules : []).map((r) => String(r).trim()).filter(Boolean).slice(0, 30);
  evo.save();
  audit('owner', 'rules edited', `${evo.value.rules.length} rules`);
  return evo.value.rules;
}
export function addRule(text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('rule text is required');
  evo.value.rules.push(t.slice(0, 300));
  evo.save();
  audit('owner', 'rule added', t.slice(0, 120));
  return evo.value.rules;
}

/* Chance of a gain at least this big if the change did nothing: every before/after pair may be swapped (exact up to 14
   pairs, sampled above that). */
export function pairedP(before, after) {
  const d = after.map((x, i) => x - before[i]).filter((x) => x !== 0), n = d.length;
  if (!n) return 1;
  const seen = d.reduce((a, x) => a + x, 0), exact = n <= 14, rounds = exact ? 2 ** n : 20000;
  let hit = 0;
  for (let r = 0; r < rounds; r++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += (exact ? (r >> i) & 1 : Math.random() < 0.5) ? d[i] : -d[i];
    if (s >= seen - 1e-9) hit++;
  }
  return exact ? hit / rounds : (hit + 1) / (rounds + 1);
}
export function verdict({ before, after, factsBefore = 0, factsAfter = 0, minGain = 2 }) {
  const avg = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  const gain = avg(after) - avg(before), p = pairedP(before, after);
  const why = gain < minGain ? `gain ${gain.toFixed(1)} is under ${minGain}` : p >= 0.05 ? `the gain could be luck (p ${p.toFixed(2)})` : factsAfter < factsBefore ? `checkable answers got worse (${factsBefore} to ${factsAfter})` : '';
  return { keep: !why, gain, p, why };
}
/* Questions with one right answer (the evaluator's generators, their own seed: never the blind evaluation's). */
async function facts({ rules, params, items, signal }) {
  let right = 0;
  for (const it of items) {
    const ans = await complete({ background: true, source: evo.value.source, signal, params: { ...params, temperature: 0 },
      messages: [...(rules.length ? [{ role: 'system', content: 'House rules for your answers:\n' + rules.map((x, i) => `${i + 1}. ${x}`).join('\n') }] : []), { role: 'user', content: it.q }] });
    if (scoreItem(it, ans.text).pass) right++;
  }
  return right;
}

async function scoreWindow({ rules, params, prompts, signal }) {
  let judgeOn = evo.value.source;
  try { if (cpuInfo().big && resolveSource(evo.value.source).kind === 'dmx') judgeOn = 'cpu'; } catch { /* no CPU model */ }
  const each = [];
  const sys = rules.length ? 'House rules for your answers:\n' + rules.map((x, i) => `${i + 1}. ${x}`).join('\n') : '';
  let total = 0, n = 0;
  const weak = [];
  for (const q of prompts) {
    if (signal?.aborted) throw new Error('stopped');
    const ans = await complete({ background: true, source: evo.value.source, messages: [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: q }], params, signal });
    const judge = await complete({
      background: true, source: judgeOn, signal, params: { temperature: 0, max_tokens: judgeOn === 'cpu' ? 12 : 2000 },
      messages: [
        { role: 'system', content: 'You grade answers. Score 0-100 for correctness, useful shape and honesty about uncertainty. Reply with only the number.' },
        { role: 'user', content: `Question:\n${q}\n\nAnswer:\n${ans.text.slice(0, 6000)}\n\nScore (0-100):` }
      ]
    });
    const m = judge.text.match(/\b(100|\d{1,2})\b/);
    const s = m ? Number(m[1]) : 50;
    total += s; n++; each.push(s);
    if (s < 70) weak.push({ q, a: ans.text.slice(0, 1200), s });
  }
  return { score: n ? Math.round(total / n) : 0, weak, each };
}

function pickVariant(current, rules, weak, proposeRule) {
  const options = [];
  options.push({ kind: 'param', key: 'temperature', to: Math.max(0, +(current.temperature - 0.15).toFixed(2)), name: 'Lower temperature', detail: `temp ${current.temperature} → ${Math.max(0, +(current.temperature - 0.15).toFixed(2))}` });
  if (current.temperature < 1.2) options.push({ kind: 'param', key: 'temperature', to: +(current.temperature + 0.15).toFixed(2), name: 'Raise temperature', detail: `temp ${current.temperature} → ${+(current.temperature + 0.15).toFixed(2)}` });
  options.push({ kind: 'param', key: 'top_p', to: current.top_p >= 0.95 ? 0.9 : 0.97, name: 'Shift nucleus sampling', detail: `top_p ${current.top_p} → ${current.top_p >= 0.95 ? 0.9 : 0.97}` });
  if (proposeRule) options.push({ kind: 'rule-add', rule: proposeRule, name: 'Self-written rule', detail: proposeRule });
  if (rules.length > 3) options.push({ kind: 'rule-drop', rule: rules[rules.length - 1], name: 'Drop newest rule', detail: rules[rules.length - 1] });
  // prefer a self-written rule when there were weak answers to learn from
  if (proposeRule && weak.length) return options.find((o) => o.kind === 'rule-add');
  return options[Math.floor(Math.random() * options.length)];
}

function applyChange(v, on) {
  if (v.kind === 'param') {
    const p = { ...paramsGetter() };
    p[v.key] = on ? v.to : v.from;
    paramsSetter(p);
  } else if (v.kind === 'rule-add') {
    evo.value.rules = evo.value.rules.filter((r) => r !== v.rule);
    if (on) evo.value.rules.push(v.rule);
  } else if (v.kind === 'rule-drop') {
    if (on) evo.value.rules = evo.value.rules.filter((r) => r !== v.rule);
    else if (!evo.value.rules.includes(v.rule)) evo.value.rules.push(v.rule);
  }
}

let activeAbort = null;
export async function runExperiment({ origin = 'owner', candidateRule = null } = {}) {
  if (evo.value.running) throw new Error('a trial is already running');
  evo.value.running = true;
  const ac = new AbortController();
  activeAbort = ac;
  bus.emit('evolution', { running: true });
  try {
    const params = { ...paramsGetter() };
    const rules = [...evo.value.rules];
    const mixed = [...EVAL].sort(() => Math.random() - 0.5);
    const cut = Math.max(1, Math.min(Number(evo.value.window) || 8, mixed.length - 10));
    const practice = mixed.slice(0, cut), prompts = mixed.slice(cut);   // written from one part, judged on the other
    const learn = await scoreWindow({ rules, params, prompts: practice, signal: ac.signal });
    let proposeRule = null;
    // a simulated engine cannot write a meaningful rule: only real models propose them
    let simulated = false;
    try { simulated = resolveSource(evo.value.source).kind === 'sim'; } catch {}
    // a lesson from a partner Duet (links.js): tried exactly as given, kept only if the score rises
    if (candidateRule) proposeRule = String(candidateRule).trim().slice(0, 200);
    else if (learn.weak.length && !simulated) {
      const r = await complete({
        background: true, source: evo.value.source, signal: ac.signal, params: { temperature: 0.3, max_tokens: 2000 },
        messages: [{ role: 'user', content: `These answers scored low:\n\n${learn.weak.slice(0, 3).map((w) => `Q: ${w.q}\nA: ${w.a}\nScore: ${w.s}`).join('\n\n')}\n\nWrite ONE short rule (max 20 words) that would have made them better. Reply with only the rule.` }]
      });
      proposeRule = r.text.split('\n').map((s) => s.replace(/^[\s\-*\d.)"]+|["\s]+$/g, '')).find((s) => s.length > 8)?.slice(0, 200) || null;
    }
    const v = candidateRule
      ? { kind: 'rule-add', rule: proposeRule, name: `Lesson from ${String(origin).replace(/^partner:/, '')}`, detail: proposeRule }
      : pickVariant(params, rules, learn.weak, proposeRule);
    if (v.kind === 'param') v.from = params[v.key];
    const trialRules = v.kind === 'rule-add' ? [...rules, v.rule] : v.kind === 'rule-drop' ? rules.filter((r) => r !== v.rule) : rules;
    const trialParams = v.kind === 'param' ? { ...params, [v.key]: v.to } : params;
    const base = await scoreWindow({ rules, params, prompts, signal: ac.signal });
    const after = await scoreWindow({ rules: trialRules, params: trialParams, prompts, signal: ac.signal });
    const items = simulated ? [] : makeSuite(randomUUID(), 1, 12).items;
    const v2 = verdict({ before: base.each, after: after.each, minGain: evo.value.minGain,
      factsBefore: await facts({ rules, params, items, signal: ac.signal }), factsAfter: await facts({ rules: trialRules, params: trialParams, items, signal: ac.signal }) });
    // the blind evaluator's release gate: a security or permission blocker in its latest run stops promotion
    const gate = promotionOk();
    const blocked = Boolean(gate.latest && gate.latest.blockers.length);
    const kept = v2.keep && !blocked;
    const exp = {
      id: 'e_' + randomUUID().slice(0, 6), name: v.name, detail: v.detail, change: v,
      before: base.score, after: after.score, status: kept ? 'kept' : 'reverted',
      at: new Date().toISOString(), origin, prompts: prompts.length, p: +v2.p.toFixed(3), why: v2.why, ...(blocked ? { gate: `blind evaluation blocker: ${gate.reason}` } : {})
    };
    if (kept) applyChange(v, true);
    evo.value.experiments.unshift(exp);
    evo.value.experiments = evo.value.experiments.slice(0, 60);
    evo.value.scores.push(kept ? after.score : base.score);
    evo.value.scores = evo.value.scores.slice(-40);
    if (!simulated) bus.emit('trial', exp);
    audit(origin === 'owner' ? 'evolution' : origin, `trial ${exp.status}`, `${exp.name} · ${exp.before} → ${exp.after}`);
    return exp;
  } catch (err) {
    // keep a record of trials that were stopped or failed
    evo.value.experiments.unshift({ id: 'e_' + randomUUID().slice(0, 6), name: 'Trial interrupted', detail: err.message, change: null, before: null, after: null, status: ac.signal.aborted ? 'stopped' : 'failed', at: new Date().toISOString(), origin });
    audit(origin === 'owner' ? 'evolution' : origin, 'trial interrupted', err.message);
    throw err;
  } finally {
    evo.value.running = false;
    activeAbort = null;
    evo.save();
    bus.emit('evolution', { running: false });
  }
}
export function stopExperiment() { activeAbort?.abort(); }

/* Owner override: keep a reverted change or revert a kept one. */
export function toggleExperiment(id) {
  const e = evo.value.experiments.find((x) => x.id === id);
  if (!e) throw new Error('unknown experiment');
  if (!e.change) throw new Error('this trial was interrupted: there is nothing to keep or revert');
  const on = e.status !== 'kept';
  if (e.change) applyChange(e.change, on);
  e.status = on ? 'kept' : 'reverted';
  e.manual = true;
  evo.save();
  bus.emit('trial', e);
  audit('owner', `trial ${e.status} by hand`, e.name);
  return e;
}

export function publicEvolution() {
  const v = evo.value;
  return { rules: v.rules, experiments: v.experiments, scores: v.scores, minGain: v.minGain, window: v.window, running: v.running, source: v.source };
}
