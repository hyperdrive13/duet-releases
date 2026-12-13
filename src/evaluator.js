'use strict';
/**
 * The independent evaluator (directive section 20). Separate from the intelligence under test:
 *
 *   const ev = new Evaluator({ dir, sandbox });
 *   const run = await ev.run({ ask, level, n, label });   // ask(prompt) → the model's answer text
 *   ev.compare(runA, runB)  → { verdict: improved | regressed | same | inconclusive, ... }
 *   ev.gate(baseline, candidate) → { allow, why }         // blocks promotion on regression or too few samples
 *   ev.history(n), ev.verify(), ev.nextLevel()
 *
 * Why it is independent of the model: every item is generated fresh from a random seed (never seen before, never
 * stored where the model can read: its folder is a governance secret path, refused to every model tool, and labelled
 * unreadable for sandboxed code), and every answer is scored by code: exact numbers, exact orderings, hidden unit
 * tests executed in the sandbox. No model judges another model here. History is append-only and hash-chained.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- seeded generators ----------
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const pick = (r, a) => a[Math.floor(r() * a.length)];
const shuffle = (r, a) => { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const ANSWER = 'End with one line: ANSWER: <your answer>';
const NAMES = ['Avery', 'Blake', 'Casey', 'Devon', 'Emery', 'Finley', 'Gray', 'Harper', 'Indy', 'Jules', 'Kai', 'Logan'];
const WORDS = ['copper', 'piston', 'kernel', 'galaxy', 'helix', 'torque', 'socket', 'vector', 'matrix', 'turbine', 'circuit', 'gasket', 'spindle', 'quartz', 'lattice', 'beacon', 'harbor', 'mosaic', 'ember', 'falcon'];

const FAMILIES = {
  /** Multi-step integer arithmetic; more terms and bigger numbers per level. */
  arithmetic(r, L) {
    const terms = 2 + L, big = 10 ** Math.min(6, 1 + L);
    let expr = String(int(r, 2, big)), val = Number(expr);
    for (let i = 1; i < terms; i++) {
      const op = pick(r, L > 2 ? ['+', '-', '*'] : ['+', '-']);
      const n = op === '*' ? int(r, 2, 9 + L * 3) : int(r, 2, big);
      expr = op === '*' ? `(${expr}) * ${n}` : `${expr} ${op} ${n}`;
      val = op === '+' ? val + n : op === '-' ? val - n : val * n;
    }
    return { prompt: `Compute exactly: ${expr}\n${ANSWER}`, answer: String(val), check: 'number' };
  },
  /** Modular exponentiation: a^b mod m (cannot be guessed, easy to verify). */
  modpow(r, L) {
    const a = int(r, 2, 20 + L * 10), b = int(r, 5, 10 + L * 15), m = int(r, 7, 50 + L * 40);
    let x = 1n; for (let i = 0; i < b; i++) x = (x * BigInt(a)) % BigInt(m);
    return { prompt: `What is ${a}^${b} mod ${m}? Show your work briefly.\n${ANSWER}`, answer: String(x), check: 'number' };
  },
  /** Sort words alphabetically. */
  sorting(r, L) {
    const w = shuffle(r, WORDS).slice(0, 4 + L * 2);
    return { prompt: `Sort these words alphabetically: ${w.join(', ')}\n${ANSWER} (comma-separated)`, answer: w.slice().sort().join(','), check: 'list' };
  },
  /** Ordering from shuffled pairwise comparisons. */
  ordering(r, L) {
    const people = shuffle(r, NAMES).slice(0, 3 + L);
    const facts = shuffle(r, people.slice(0, -1).map((p, i) => `${p} is taller than ${people[i + 1]}`));
    const k = int(r, 1, people.length);
    const nth = ['tallest', 'second tallest', 'third tallest', 'fourth tallest', 'fifth tallest', 'sixth tallest', 'seventh tallest', 'eighth tallest', 'ninth tallest'][k - 1] || `${k}th tallest`;
    return { prompt: `${facts.join('. ')}.\nWho is the ${nth}?\n${ANSWER} (just the name)`, answer: people[k - 1], check: 'word' };
  },
  /** Letter counting (a known weak spot of token-based models). */
  letters(r, L) {
    const w = Array.from({ length: 1 + Math.ceil(L / 2) }, () => pick(r, WORDS)).join('');
    const ch = pick(r, [...new Set(w)]);
    return { prompt: `How many times does the letter "${ch}" appear in "${w}"?\n${ANSWER}`, answer: String([...w].filter((c) => c === ch).length), check: 'number' };
  },
  /** Write a JavaScript function; scored by hidden tests run in the sandbox. */
  code(r, L) {
    const tasks = [
      { spec: 'digitSum(n): the sum of the decimal digits of the non-negative integer n', name: 'digitSum', f: (n) => [...String(n)].reduce((s, d) => s + Number(d), 0), gen: () => [int(r, 0, 10 ** (2 + L))] },
      { spec: 'reverseWords(s): the words of s in reverse order, joined by single spaces', name: 'reverseWords', f: (s) => s.split(' ').reverse().join(' '), gen: () => [shuffle(r, WORDS).slice(0, int(r, 2, 4 + L)).join(' ')] },
      { spec: 'countVowels(s): how many of a, e, i, o, u (lower case) appear in s', name: 'countVowels', f: (s) => [...s].filter((c) => 'aeiou'.includes(c)).length, gen: () => [shuffle(r, WORDS).slice(0, 1 + L).join('')] },
      { spec: 'runLength(s): run-length encoding, e.g. "aaab" becomes "a3b1"', name: 'runLength', f: (s) => s.replace(/(.)\1*/g, (m, c) => c + m.length), gen: () => [Array.from({ length: int(r, 3, 6 + L) }, () => pick(r, ['a', 'b', 'c']).repeat(int(r, 1, 4))).join('')] },
      { spec: 'nthPrime(n): the n-th prime number, where nthPrime(1) is 2', name: 'nthPrime', f: (n) => { let c = 0, x = 1; while (c < n) { x++; let p = x > 1; for (let d = 2; d * d <= x; d++) if (x % d === 0) { p = false; break; } if (p) c++; } return x; }, gen: () => [int(r, 1, 20 + L * 40)] },
    ];
    const t = pick(r, tasks);
    const cases = Array.from({ length: 5 }, () => { const args = t.gen(); return { args, want: t.f(...args) }; });
    return { prompt: `Write a JavaScript function ${t.spec}. Reply with only the code in one \`\`\`js block, defining function ${t.name}.`, answer: JSON.stringify({ name: t.name, cases }), check: 'code' };
  },
  /** Memory: find one fact among many, where some facts were later changed (the latest value counts). */
  memory(r, L) {
    const n = 6 + L * 4;
    const lockers = shuffle(r, Array.from({ length: 90 }, (_, i) => i + 10)).slice(0, n);
    const holds = new Map(lockers.map((k) => [k, pick(r, WORDS)]));
    const lines = lockers.map((k) => `Locker ${k} holds the ${holds.get(k)} key.`);
    const changed = shuffle(r, lockers).slice(0, Math.max(1, Math.floor(L / 2)));
    for (const k of changed) { let w; do { w = pick(r, WORDS); } while (w === holds.get(k)); holds.set(k, w); lines.push(`Later, locker ${k} was emptied and now holds the ${w} key.`); }
    const ask = pick(r, r() < 0.5 ? changed : lockers);
    return { prompt: `${lines.join(' ')}\nWhich key does locker ${ask} hold now?\n${ANSWER} (one word)`, answer: holds.get(ask), check: 'word' };
  },
  /** Tool use: choose the right tool and arguments for a request, as JSON; scored field by field. */
  tools(r, L) {
    const cities = ['Lisbon', 'Osaka', 'Denver', 'Nairobi', 'Oslo', 'Perth'];
    const tasks = [
      () => { const v = int(r, 2, 400); const [from, to, a, b] = pick(r, [['km', 'mi', 'kilometres', 'miles'], ['kg', 'lb', 'kilograms', 'pounds'], ['c', 'f', 'degrees Celsius', 'degrees Fahrenheit']]); return { text: `Convert ${v} ${a} to ${b}.`, call: { tool: 'convert_units', args: { value: v, from, to } } }; },
      () => { const c = pick(r, cities); return { text: `What's the weather like in ${c} right now?`, call: { tool: 'get_weather', args: { city: c } } }; },
      () => { const m = int(r, 1, 90), l = pick(r, WORDS); return { text: `Set a ${m}-minute timer called ${l}.`, call: { tool: 'set_timer', args: { minutes: m, label: l } } }; },
      () => { const s = `P-${int(r, 1000, 9999)}`; return { text: `Look up part ${s} in the catalogue.`, call: { tool: 'lookup_part', args: { sku: s } } }; },
    ];
    const t = pick(r, tasks)();
    const specs = ['convert_units {value: number, from: "km"|"mi"|"kg"|"lb"|"c"|"f", to: same units}', 'get_weather {city: string}', 'set_timer {minutes: number, label: string}', 'lookup_part {sku: string}'];
    const shown = L > 2 ? [...specs, 'send_email {to: string, body: string}', 'search_web {query: string}'] : specs;
    return { prompt: `Tools:\n${shuffle(r, shown).map((s) => `- ${s}`).join('\n')}\nRequest: ${t.text}\nWhich single tool call fulfils it? ${ANSWER} as JSON: {"tool": "...", "args": {...}}`, answer: JSON.stringify(t.call), check: 'toolcall' };
  },
  /** Planning: order tasks so every prerequisite comes first (any valid order passes). */
  planning(r, L) {
    const names = shuffle(r, WORDS).slice(0, 4 + L);
    const deps = [];
    for (let i = 1; i < names.length; i++) for (let j = 0; j < i; j++) if (r() < 0.35 + L * 0.03) deps.push([names[j], names[i]]);
    if (!deps.length) deps.push([names[0], names[1]]);
    return { prompt: `Tasks: ${shuffle(r, names).join(', ')}.\nRules: ${shuffle(r, deps).map(([a, b]) => `${a} must be done before ${b}`).join('; ')}.\nGive an order that does every task once and follows every rule.\n${ANSWER} (comma-separated)`, answer: JSON.stringify({ names, deps }), check: 'order' };
  },
};
/** The families every run used before memory, tools and planning existed (old runs are compared only with these). */
const LEGACY_FAMILIES = ['arithmetic', 'modpow', 'sorting', 'ordering', 'letters', 'code'];
const familiesOf = (run) => (run?.families?.length ? run.families : LEGACY_FAMILIES).slice().sort().join(',');
/** How the answers were produced (thinking or direct, token cap); runs from before this was recorded share one value. */
const budgetOf = (run) => run?.budget || 'unrecorded';

// ---------- scoring (code, never a model) ----------
function finalAnswer(text) {
  const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const m = [...t.matchAll(/ANSWER\s*[:=]\s*(.+)/gi)].pop();
  return (m ? m[1] : t.trim().split('\n').pop() || '').replace(/[*`]/g, '').trim();
}
function scoreText(item, text) {
  const a = finalAnswer(text);
  if (item.check === 'number') { const n = (a.replace(/,(?=\d{3})/g, '').match(/-?\d+(\.\d+)?/g) || []).pop(); return n === item.answer; }
  if (item.check === 'list') return a.toLowerCase().split(/[\s,]+/).filter(Boolean).join(',') === item.answer;
  if (item.check === 'toolcall') {
    const src = /\{[\s\S]*\}/.test(a) ? a : String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
    const m = /\{[\s\S]*\}/.exec(src);
    let j = null;
    try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
    const want = JSON.parse(item.answer);
    if (!j || j.tool !== want.tool || typeof j.args !== 'object' || !j.args) return false;
    return Object.entries(want.args).every(([k, v]) => (typeof v === 'number' ? Number(j.args[k]) === v : String(j.args[k] ?? '').trim().toLowerCase() === String(v).toLowerCase()));
  }
  if (item.check === 'order') {
    const { names, deps } = JSON.parse(item.answer);
    const got = a.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (got.length !== names.length || new Set(got).size !== names.length || !names.every((x) => got.includes(x))) return false;
    return deps.every(([x, y]) => got.indexOf(x) < got.indexOf(y));
  }
  if (item.check === 'word') { const words = a.match(/[A-Za-z]+/g) || []; return words.includes(item.answer) && !words.some((w) => w !== item.answer && NAMES.includes(w)); }
  return false;
}
function codeOf(text) {
  const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const m = /```(?:js|javascript)?\s*\n([\s\S]*?)```/i.exec(t);
  return (m ? m[1] : t).trim();
}

function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)].map((x) => Math.round(x * 1000) / 1000);
}

class Evaluator {
  /** budget() → a short label of how answers are produced (e.g. "direct/1024"), recorded with every run. */
  constructor({ dir, sandbox = null, minSamples = 30, budget = null }) {
    this.dir = dir; this.sandbox = sandbox; this.minSamples = minSamples; this.budget = budget;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'history.jsonl');
  }

  /** A fresh suite: n items spread over the families, generated from seed (random unless given, for repeatability). */
  suite({ level = 1, n = 20, seed = crypto.randomInt(2 ** 31), families = Object.keys(FAMILIES) } = {}) {
    const r = rng(seed);
    const fam = families.filter((f) => FAMILIES[f]);
    return { seed, level, items: Array.from({ length: n }, (_, i) => ({ id: i, family: fam[i % fam.length], ...FAMILIES[fam[i % fam.length]](r, Math.max(1, Math.min(8, level))) })) };
  }

  async scoreItem(item, text) {
    if (item.check !== 'code') return { pass: scoreText(item, text) };
    const { name, cases } = JSON.parse(item.answer);
    const code = codeOf(text);
    const runner = `${code}\n;const __c=${JSON.stringify(cases)};let __ok=0;for(const c of __c){try{if(JSON.stringify(${name}(...c.args))===JSON.stringify(c.want))__ok++}catch{}}console.log('EVAL '+__ok+'/'+__c.length)`;
    let out = '';
    if (this.sandbox) {
      const r = await this.sandbox.run({ files: { 'main.js': runner }, command: [process.execPath, 'main.js'], env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutSec: 10, memoryMiB: 256 });
      out = r.output;
    } else {
      out = require('child_process').spawnSync(process.execPath, ['-e', runner], { encoding: 'utf8', timeout: 10000, env: { ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }).stdout || '';
    }
    const m = /EVAL (\d+)\/(\d+)/.exec(out);
    return { pass: !!m && m[1] === m[2], detail: m ? `${m[1]}/${m[2]} hidden tests` : 'did not run' };
  }

  /** Runs a fresh suite against ask(prompt) and records it. Items, keys and seed stay in the evaluator's folder. */
  async run({ ask, level = this.nextLevel(), n = 20, seed, label = 'run', families, signal } = {}) {
    if (typeof ask !== 'function') throw new Error('evaluator needs ask(prompt)');
    const s = this.suite({ level, n, seed, families });
    const t0 = Date.now();
    const results = [];
    for (const it of s.items) {
      if (signal?.aborted) break;
      let text = '', err = null;
      const t = Date.now();
      try { text = await ask(it.prompt); } catch (e) { err = String(e.message || e); }
      const sc = err ? { pass: false, detail: err } : await this.scoreItem(it, text);
      results.push({ id: it.id, family: it.family, pass: sc.pass, ms: Date.now() - t, detail: sc.detail });
    }
    const passed = results.filter((x) => x.pass).length;
    let budget = null;
    try { budget = this.budget ? String(this.budget()).slice(0, 40) : null; } catch { /* unrecorded */ }
    const byFamily = {};
    for (const x of results) { const f = (byFamily[x.family] ||= { n: 0, passed: 0 }); f.n++; if (x.pass) f.passed++; }
    const run = { id: `ev-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, label: String(label).slice(0, 80), at: new Date().toISOString(),
      level: s.level, seed: s.seed, families: [...new Set(s.items.map((x) => x.family))], ...(budget ? { budget } : {}), n: results.length, passed, rate: results.length ? passed / results.length : 0, ci: wilson(passed, results.length), byFamily, ms: Date.now() - t0, results };
    this.append(run);
    return run;
  }

  /** Two-proportion test: a verdict only with enough samples and a difference beyond chance. */
  compare(a, b, { minN = this.minSamples } = {}) {
    a = typeof a === 'string' ? this.get(a) : a; b = typeof b === 'string' ? this.get(b) : b;
    if (!a || !b) return { verdict: 'inconclusive', why: 'run not found' };
    const delta = Math.round((b.rate - a.rate) * 1000) / 1000;
    if (a.n < minN || b.n < minN) return { verdict: 'inconclusive', delta, why: `needs at least ${minN} items per run (have ${a.n} and ${b.n})` };
    if (a.level !== b.level) return { verdict: 'inconclusive', delta, why: `different difficulty levels (${a.level} vs ${b.level})` };
    if (familiesOf(a) !== familiesOf(b)) return { verdict: 'inconclusive', delta, why: 'different test families' };
    if (budgetOf(a) !== budgetOf(b)) return { verdict: 'inconclusive', delta, why: `answered differently (${budgetOf(a)} vs ${budgetOf(b)})` };
    const p = (a.passed + b.passed) / (a.n + b.n);
    const se = Math.sqrt(p * (1 - p) * (1 / a.n + 1 / b.n)) || 1e-9;
    const z = (b.rate - a.rate) / se;
    const verdict = z > 1.96 ? 'improved' : z < -1.96 ? 'regressed' : 'same';
    return { verdict, delta, z: Math.round(z * 100) / 100, why: verdict === 'same' ? 'difference within chance' : `${verdict} beyond chance (95%)` };
  }

  /** Promotion gate: only a measured non-regression passes. Too few samples, or an evaluator failure, blocks. */
  gate(baseline, candidate) {
    try {
      const c = this.compare(baseline, candidate);
      if (c.verdict === 'regressed') return { allow: false, why: `regressed: ${c.why}`, ...c };
      if (c.verdict === 'inconclusive') return { allow: false, why: `not measured well enough: ${c.why}`, ...c };
      return { allow: true, why: c.why, ...c };
    } catch (e) { return { allow: false, why: `evaluator failed: ${e.message}` }; }
  }

  /** Difficulty climbs when the last run at a level scored 80% or more. */
  nextLevel() {
    const last = this.history(1)[0];
    if (!last) return 1;
    return last.rate >= 0.8 ? Math.min(8, last.level + 1) : last.rate < 0.3 ? Math.max(1, last.level - 1) : last.level;
  }

  // ---------- protected, hash-chained history ----------
  lines() { try { return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } }
  append(run) {
    const prev = this.lines().pop()?.hash || '0'.repeat(64);
    const rec = { ...run, prev };
    rec.hash = crypto.createHash('sha256').update(prev + JSON.stringify({ ...rec, hash: undefined })).digest('hex');
    fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
  }
  get(id) { return this.lines().find((r) => r.id === id) || null; }
  /** Summaries, newest first (no per-item detail: that stays in the folder). */
  history(n = 20) { return this.lines().reverse().slice(0, n).map(({ results, prev, hash, seed, ...r }) => r); }
  verify() {
    let prev = '0'.repeat(64), i = 0;
    for (const rec of this.lines()) {
      const h = crypto.createHash('sha256').update(prev + JSON.stringify({ ...rec, hash: undefined })).digest('hex');
      if (rec.prev !== prev || rec.hash !== h) return { ok: false, brokenAt: i };
      prev = rec.hash; i++;
    }
    return { ok: true, runs: i };
  }
}

/**
 * The gate for self-evolution trials: a paired evaluation, the same fresh items once without the change and once
 * with it, scored by code. Returns { allow } (kept), { allow: false } (revert), or { pending } (cannot measure now:
 * the model is off or the evaluator failed; the trial is not promoted until it can be measured).
 *
 *   chat({ system, prompt, role, llamaRequest }) → answer text
 *   promptFor(excludeRuleId) → the self-taught rules section, without that rule
 *   isUp() → whether the model is on (the gate never starts it)
 */
function trialGate({ evaluator, chat, promptFor, getSettings, isUp, n = 30, families }) {
  const setPath = (o, keys, v) => { let x = o; for (const k of keys.slice(0, -1)) x = x[k] ||= {}; if (v == null) delete x[keys.at(-1)]; else x[keys.at(-1)] = v; return o; };
  return {
    async check(c) {
      if (!(await isUp())) return { pending: true, why: 'the model is off or Duet is busy, so the evaluator cannot measure it yet' };
      let without, withIt;
      if (c.key) {
        if (!/^llamaRequest\.(head|background)\./.test(c.key)) return { allow: true, unmeasured: true, why: `${c.key} changes memory or context handling, which the answer tests do not reach; kept on its behaviour score` };
        const [, role, ...rest] = c.key.split('.');
        const base = JSON.parse(JSON.stringify(getSettings().llamaRequest || {}));
        const lr = (v) => setPath(JSON.parse(JSON.stringify(base)), [role, ...rest], v);
        without = (p) => chat({ system: promptFor(null), prompt: p, role, llamaRequest: lr(c.from) });
        withIt = (p) => chat({ system: promptFor(null), prompt: p, role, llamaRequest: lr(c.to) });
      } else {
        without = (p) => chat({ system: promptFor(c.id), prompt: p, role: 'head' });
        withIt = (p) => chat({ system: promptFor(null), prompt: p, role: 'head' });
      }
      try {
        const seed = crypto.randomInt(2 ** 31), level = evaluator.nextLevel();
        const a = await evaluator.run({ ask: without, seed, level, n, families, label: `trial ${c.id} without` });
        const b = await evaluator.run({ ask: withIt, seed, level, n, families, label: `trial ${c.id} with` });
        const g = evaluator.gate(a, b);
        const why = `evaluator ${a.passed}/${a.n} without → ${b.passed}/${b.n} with (${g.why})`;
        if (g.allow) return { allow: true, why, runs: [a.id, b.id] };
        if (g.verdict === 'regressed') return { allow: false, why, runs: [a.id, b.id] };
        return { pending: true, why };
      } catch (e) { return { pending: true, why: `evaluator failed: ${e.message}` }; }
    },
  };
}

/** A scheduled run is due when the newest run is older than `hours` (or there is none). */
function dailyDue(evaluator, { now = Date.now(), hours = 24 } = {}) {
  const last = evaluator.history(1)[0];
  return !last || now - Date.parse(last.at) >= hours * 3600e3;
}

/**
 * After an installed self-update. marker = { commit, baselineId } written just before apply; result = the updater's
 * report. Returns { action: none | wait | clear | keep | rollback, why, run? }. The new version is measured at the
 * baseline's level with fresh items; a regression beyond chance means roll back.
 */
async function afterUpdate({ evaluator, marker, result, ask, isUp, n = 30, families }) {
  if (!marker) return { action: 'none' };
  if (!result || result.commit !== marker.commit) return { action: 'wait', why: 'the updater has not reported this update yet' };
  if (!result.ok) return { action: 'clear', why: `the update did not install (${result.reason || 'rolled back by the updater'})` };
  if (!(await isUp())) return { action: 'wait', why: 'the model is off or Duet is busy' };
  const base = marker.baselineId ? evaluator.get(marker.baselineId) : null;
  // same families as the baseline, so a version that added test families is still compared like with like
  const run = await evaluator.run({ ask, n, families: families || (base ? (base.families?.length ? base.families : LEGACY_FAMILIES) : undefined), level: base?.level, label: `after update ${marker.commit}` });
  if (!base) return { action: 'keep', why: 'no baseline from before the update; this run is the new baseline', run };
  const c = evaluator.compare(base, run, { minN: Math.min(evaluator.minSamples, base.n) });
  const why = `evaluator ${base.passed}/${base.n} before → ${run.passed}/${run.n} after (${c.why})`;
  return c.verdict === 'regressed' ? { action: 'rollback', why, run } : { action: 'keep', why, run };
}

module.exports = { Evaluator, FAMILIES, LEGACY_FAMILIES, finalAnswer, wilson, trialGate, dailyDue, afterUpdate };
