'use strict';
/**
 * Failure intelligence (directive section 19).
 *
 *   const f = new Failures({ dir, remember, maxRepeat = 2, coolMin = 30 });
 *   f.record({ source, name, args, output, exitCode, intended, assumptions })   classified, signed (tool + arguments)
 *   f.guard(name, args)        refuses the same call after maxRepeat failures in a row, until something changed:
 *                              a success, different arguments, or the cool-down (the environment may have changed)
 *   f.lesson(id, { rootCause, verified, lesson, prevention, recovery, category })
 *   f.patterns() · f.consolidate()   recurring failures (tool + category) become one memory note each
 *   f.attach(box) · f.provider()     toolbox observer + guard; the model's "failure" tool
 *
 * Categories (section 19): model, reasoning, knowledge, retrieval, tool, resource, application, engine, environment,
 * configuration, integration. The error text decides the first guess; a verified root cause may correct it.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CATEGORIES = ['model', 'reasoning', 'knowledge', 'retrieval', 'tool', 'resource', 'application', 'engine', 'environment', 'configuration', 'integration'];
const RULES = [
  ['resource', /out of memory|ENOMEM|ENOSPC|disk (is )?full|not enough (memory|space)|VRAM|timed? ?out|timeout|killed at/i],
  ['engine', /llama|engine (is )?(off|not|stopped)|model (is )?not loaded|ECONNREFUSED 127\.0\.0\.1|ECONNREFUSED localhost/i],
  ['integration', /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|fetch failed|HTTP [45]\d\d|status [45]\d\d|network|DNS|certificate/i],
  ['environment', /ENOENT|no such file|not recognized|not found|cannot find|could not find|EACCES|EPERM|permission denied|access is denied/i],
  ['configuration', /setting|config|invalid value|not configured|missing (key|option)/i],
  ['application', /TypeError|ReferenceError|SyntaxError|RangeError|is not a function|undefined \(reading/],
];
function classify(text, name = '') {
  const s = String(text || '');
  for (const [cat, re] of RULES) if (re.test(s)) return cat;
  if (/memory|recall|search_memory/.test(name) && /nothing|no (memories|results)/i.test(s)) return 'retrieval';
  return 'tool';
}
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? v.map(stable) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))) : v);
const sigOf = (name, args) => crypto.createHash('sha256').update(`${name}\n${JSON.stringify(stable(args || {}))}`).digest('hex').slice(0, 16);
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };

class Failures {
  constructor({ dir, remember = null, now = () => Date.now(), maxRepeat = 2, coolMin = 30 }) {
    this.dir = dir; this.remember = remember; this.now = now; this.maxRepeat = maxRepeat; this.coolMs = coolMin * 60000;
    this.file = path.join(dir, 'failures.json');
    let d = {};
    d = require('./jsonstore').loadJson(this.file, {}) || {};
    this.records = d.records || []; this.streaks = d.streaks || {}; this.noted = d.noted || {};
  }
  save() {
    if (this.records.length > 1000) this.records = this.records.slice(-1000);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ records: this.records, streaks: this.streaks, noted: this.noted }));
    fs.renameSync(tmp, this.file);
  }

  record({ source = 'tool', name, args = {}, output = '', exitCode = null, intended = '', assumptions = '', env = '' }) {
    const at = this.now();
    const sig = sigOf(name, args);
    const rec = { id: `f-${at.toString(36)}-${crypto.randomBytes(3).toString('hex')}`, at, source, name, sig, args: clip(JSON.stringify(args), 600), error: clip(output, 800), exitCode,
      category: classify(output, name), intended: clip(intended, 300), assumptions: clip(assumptions, 300), env: clip(env, 200), status: 'open' };
    this.records.push(rec);
    const s = this.streaks[sig] || { count: 0 };
    this.streaks[sig] = { count: s.count + 1, last: at, name };
    this.save();
    return rec;
  }
  succeeded(name, args) {
    const sig = sigOf(name, args);
    if (this.streaks[sig]) { delete this.streaks[sig]; this.save(); }
  }
  /** Something materially changed (a file written, a command run, a tool forged): every failed call may be retried. */
  changed() {
    if (Object.keys(this.streaks).length) { this.streaks = {}; this.save(); }
  }

  guard(name, args) {
    const sig = sigOf(name, args);
    const s = this.streaks[sig];
    if (!s || s.count < this.maxRepeat || this.now() - s.last >= this.coolMs) return { allow: true };
    const last = [...this.records].reverse().find((r) => r.sig === sig);
    const lesson = this.records.filter((r) => r.sig === sig && r.lesson).map((r) => r.lesson).at(-1);
    return { allow: false, reason: `${name} with these arguments failed ${s.count} times in a row (last: ${last?.category}: ${clip(last?.error, 160)}). Do not repeat it unchanged: change the approach or the arguments, or change something first (a successful edit or command clears this), or record the cause with the failure tool${lesson ? `. Known lesson: ${lesson}` : ''}` };
  }

  get(id) { return this.records.find((r) => r.id === id) || null; }
  list({ open = false, name = null, k = 0 } = {}) {
    let l = this.records.filter((r) => (!open || r.status === 'open') && (!name || r.name === name));
    if (k) l = l.slice(-k);
    return l;
  }
  lesson(id, { rootCause, verified, lesson, prevention, recovery, category, by = 'owner' } = {}) {
    const r = this.get(id);
    if (!r) throw new Error(`No failure ${id}.`);
    if (category) { if (!CATEGORIES.includes(category)) throw new Error(`Category must be one of ${CATEGORIES.join(', ')}.`); r.category = category; }
    for (const [k, v] of Object.entries({ rootCause, lesson, prevention, recovery })) if (v) r[k] = clip(v, 600);
    if (verified != null) r.verified = !!verified;
    if (rootCause || lesson) { r.status = 'understood'; r.by = by; r.understoodAt = this.now(); }
    this.save();
    return r;
  }

  /** Lessons from failures that match a message, for the context compiler: [{ text, source, at }]. */
  relevant(query, k = 3) {
    const q = new Set(String(query || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    if (!q.size) return [];
    const best = new Map();
    for (const r of this.records) {
      if (!r.lesson) continue;
      const w = new Set(`${r.name} ${r.args} ${r.error} ${r.rootCause || ''}`.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
      const score = [...q].filter((x) => w.has(x)).length;
      if (score && (!best.has(r.sig) || best.get(r.sig).at < r.at)) best.set(r.sig, { score, at: r.at, text: `${r.name} failed before (${r.category}${r.rootCause ? `: ${r.rootCause}` : ''}). Lesson: ${r.lesson}${r.prevention ? ` Prevention: ${r.prevention}` : ''}`, source: 'failure record' });
    }
    return [...best.values()].sort((a, b) => b.score - a.score || b.at - a.at).slice(0, k).map(({ text, source, at }) => ({ text, source, at }));
  }

  /** Failures that recur (same tool and category), with what has been learned about them. */
  patterns(min = 3) {
    const groups = new Map();
    for (const r of this.records) {
      const key = `${r.name}\n${r.category}`;
      const g = groups.get(key) || { name: r.name, category: r.category, count: 0, sigs: new Set(), samples: [], first: r.at, last: r.at };
      g.count++; g.sigs.add(r.sig); g.last = r.at;
      if (g.samples.length < 3) g.samples.push(r.error);
      groups.set(key, g);
    }
    return [...groups.values()].filter((g) => g.count >= min).map((g) => ({
      name: g.name, category: g.category, count: g.count, first: g.first, last: g.last, samples: g.samples,
      lessons: [...new Set(this.records.filter((r) => g.sigs.has(r.sig) && r.lesson).map((r) => r.lesson))],
    })).sort((a, b) => b.count - a.count);
  }
  /** Writes one memory note per pattern that is new or has new lessons since its last note. Returns how many. */
  consolidate() {
    let n = 0;
    for (const p of this.patterns()) {
      const key = `${p.name}:${p.category}`;
      const mark = `${p.lessons.length}`;
      if (this.noted[key] === mark) continue;
      const body = `Recurring failure: ${p.name} (${p.category}), ${p.count} times.\nTypical errors:\n${p.samples.map((s) => `- ${clip(s, 200)}`).join('\n')}\n${p.lessons.length ? `Lessons:\n${p.lessons.map((l) => `- ${l}`).join('\n')}` : 'No lesson recorded yet: find the cause before trying the same thing again.'}`;
      try { this.remember?.({ name: `failure-${p.name}-${p.category}`.replace(/[^a-z0-9-]+/gi, '-').toLowerCase(), type: 'lesson', description: `Recurring ${p.category} failure of ${p.name}`, body }); } catch { continue; }
      this.noted[key] = mark; n++;
    }
    if (n) this.save();
    return n;
  }

  /** Records every failed tool call, clears a streak on success, refuses identical repeats. */
  attach(box) {
    const { kindOf } = require('./governance');
    const CHANGES = new Set(['write', 'exec', 'forge', 'self', 'agents']);
    box.observe((e) => {
      try {
        if (!e.ok) return void this.record({ source: 'tool', name: e.name, args: e.args, output: e.output, exitCode: e.exitCode });
        if (CHANGES.has(kindOf(e.name, e.provider, e.args))) this.changed(); else this.succeeded(e.name, e.args);
      } catch { /* never break a call */ }
    });
    box.addGuard((name, args) => (name === 'failure' ? { allow: true } : this.guard(name, args)));
    return this;
  }

  provider() {
    const self = this;
    const def = {
      name: 'failure',
      description: 'Failure records: every failed tool call is kept with its category. list shows recent ones (open: only those without a cause); get shows one; lesson records the root cause, lesson, prevention and recovery (and may correct the category); patterns shows failures that recur. Before retrying something that failed, find what changed.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'get', 'lesson', 'patterns'] },
        id: { type: 'string' }, open: { type: 'boolean' },
        rootCause: { type: 'string' }, verified: { type: 'boolean' }, lesson: { type: 'string' }, prevention: { type: 'string' }, recovery: { type: 'string' },
        category: { type: 'string', enum: CATEGORIES },
      }, required: ['action'] },
    };
    const line = (r) => `${r.id} ${new Date(r.at).toISOString().slice(0, 16)} ${r.name} [${r.category}] ${r.status}: ${clip(r.error, 140)}${r.lesson ? ` → lesson: ${r.lesson}` : ''}`;
    return {
      id: 'failures',
      defs: () => [def],
      run(name, a) {
        if (a.action === 'get') { const r = self.get(a.id); return r ? { output: JSON.stringify(r, null, 1) } : { output: `No failure ${a.id}.`, exitCode: -1 }; }
        if (a.action === 'lesson') { try { const r = self.lesson(a.id, { ...a, by: 'model' }); return { output: `Recorded: ${line(r)}` }; } catch (e) { return { output: e.message, exitCode: -1 }; } }
        if (a.action === 'patterns') { const p = self.patterns(); return { output: p.map((x) => `${x.name} [${x.category}] ×${x.count}${x.lessons.length ? `; lessons: ${x.lessons.join(' | ')}` : '; no lesson yet'}`).join('\n') || 'No recurring failures.' }; }
        return { output: self.list({ open: !!a.open, k: 30 }).map(line).join('\n') || 'No failures recorded.' };
      },
    };
  }
}

module.exports = { Failures, classify, CATEGORIES };
