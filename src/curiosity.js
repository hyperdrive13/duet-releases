// Curiosity (directive section 14): finds gaps worth investigating in Duet's own records and ranks them.
//
//   const cu = new Curiosity({ dir, sources: defaultSources({ sh, brain }), creatorFocus, createObjective })
//   cu.scan()                          → ranked candidates [{ key, kind, title, why, score, parts, novelty, priority, … }]
//   cu.dismiss(key, { by, why })       a dismissed gap stays out of the list
//   cu.investigate(key, { by })        turns a gap into an objective (createObjective) and leaves the list while it is open
//   cu.auto({ mode, openCount, minScore })   'propose': at most one new objective a day, only while none is open
//   cu.status() · cu.get(key) · cu.provider()   (the head model's "curiosity" tool)
//
// No model call: every source reads records Duet already keeps (failures, memory contradictions, world facts,
// prediction scores, failed galaxy searches, strategies, tool reliability, objectives). Scoring:
//   usefulness · 0.35 + novelty · 0.2 + feasibility · 0.2 + creator priority · 0.25 − cost · 0.15
// where creator priority is how much the gap shares words with what the creators asked for (their objectives).
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonstore');

const DAY = 864e5;
const W = { usefulness: 0.35, novelty: 0.2, feasibility: 0.2, priority: 0.25, cost: 0.15 };
const STOP = new Set('a an and are as at be by for from has have in is it of on or the this that to was were with your you my our not no can do does how what when where which who why will would should could into onto about then than them they its'.split(' '));
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 2 && !STOP.has(w));
const clamp = (x) => Math.max(0, Math.min(1, Number(x) || 0));
const round = (x) => Math.round(x * 1000) / 1000;

/** Sources over the records Duet keeps. Each returns candidates; a broken one is reported, the rest still count. */
function defaultSources({ sh, brain }) {
  return [
    { id: 'failures', fn: () => (sh.failures.patterns(3) || []).filter((p) => !p.lessons?.length).map((p) => ({
      key: `failure:${p.name}:${p.category}`, kind: 'failure', title: `Why ${p.name} keeps failing (${p.category})`,
      why: `${p.name} failed ${p.count} times with no lesson recorded; e.g. ${String(p.samples?.[0] || '').slice(0, 120)}`,
      usefulness: Math.min(1, 0.4 + p.count / 20), feasibility: 0.7, cost: 0.3,
    })) },
    { id: 'contradictions', fn: () => (brain?.state?.immune?.contradictions || []).map((c) => ({
      key: `contradiction:${c.a}:${c.b}:${c.term}`, kind: 'contradiction', title: `Which is right about ${c.term}: ${c.a} or ${c.b}`,
      why: `memory ${c.a} says ${c.valueA}, ${c.b} says ${c.valueB}`, usefulness: 0.6, feasibility: 0.8, cost: 0.1,
    })) },
    { id: 'stale', fn: () => (sh.world.stale() || []).slice(0, 20).map((f) => ({
      key: `stale:${f.subject}:${f.attribute}`, kind: 'stale', title: `Re-check ${f.attribute} of ${f.subject}`,
      why: `last observed ${f.value} from ${f.source}, now past its lifetime`, usefulness: 0.3, feasibility: 0.9, cost: 0.05,
    })) },
    { id: 'predictions', fn: () => Object.entries(sh.world.accuracy()?.bySource || {}).filter(([, b]) => b.n >= 5 && b.hits / b.n < 0.6).map(([src, b]) => ({
      key: `prediction:${src}`, kind: 'prediction', title: `Why predictions from ${src} are often wrong`,
      why: `${b.hits} of ${b.n} predictions from ${src} came true`, usefulness: 0.6, feasibility: 0.5, cost: 0.3,
    })) },
    { id: 'misses', fn: () => {
      // failed galaxy searches: group searches that share most of their words
      const groups = [];
      for (const e of (sh.galaxy.data?.events || []).filter((x) => x.kind === 'miss' && x.query)) {
        const w = new Set(words(e.query));
        const g = groups.find((x) => { const inter = [...w].filter((t) => x.words.has(t)).length; return inter / Math.min(w.size, x.words.size) >= 0.6; });
        if (g) { g.n++; for (const t of w) g.words.add(t); } else groups.push({ n: 1, query: e.query, words: w });
      }
      return groups.filter((g) => g.n >= 2).map((g) => ({
        key: `missing:${[...words(g.query)].sort().join('-')}`, kind: 'missing-capability', title: `A capability for "${g.query}"`,
        why: `the galaxy had no tool for this ${g.n} times`, usefulness: Math.min(1, 0.4 + g.n / 10), feasibility: 0.5, cost: 0.5,
      }));
    } },
    { id: 'strategies', fn: () => {
      const out = [];
      for (const d of sh.strategies.domains() || []) for (const name of Object.keys(sh.strategies.stats(d) || {})) {
        const st = sh.strategies.shouldStop(d, name);
        if (st?.stop) out.push({ key: `strategy:${d}:${name}`, kind: 'strategy', title: `A better approach than ${name} for ${d}`, why: st.why, usefulness: 0.5, feasibility: 0.5, cost: 0.4 });
      }
      return out;
    } },
    { id: 'tools', fn: () => (sh.galaxy.reliability?.() || []).filter((t) => t.uses >= 10 && t.successRate < 70).map((t) => ({
      key: `tool:${t.name}`, kind: 'unreliable-tool', title: `Make ${t.name} reliable`, why: `${t.successRate}% of its last ${t.uses} calls succeeded`,
      usefulness: 0.6, feasibility: 0.6, cost: 0.3,
    })) },
    { id: 'objectives', fn: () => (sh.objectives.list() || []).filter((o) => o.state === 'failed').map((o) => ({
      key: `objective:${o.id}`, kind: 'failed-objective', title: `What went wrong with "${o.title}"`, why: `objective ${o.id} failed${o.why ? `: ${o.why}` : ''}`,
      usefulness: 0.5, feasibility: 0.6, cost: 0.3,
    })) },
  ];
}

class Curiosity {
  constructor({ dir, now = () => Date.now(), sources = [], creatorFocus = () => [], createObjective = null }) {
    this.dir = dir; this.now = now; this.sources = sources; this.creatorFocus = creatorFocus; this.createObjective = createObjective;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'curiosity.json');
    this.data = loadJson(this.file, { seen: {}, lastProposal: 0 });
    this.data.seen ||= {};
    this.errors = {}; this.last = []; this.lastAt = null;
  }
  save() { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.data, null, 1)); fs.renameSync(t, this.file); }
  get(key) { return this.data.seen[key] || null; }

  /** Collects candidates from every source, drops dismissed and investigated ones and ranks the rest. */
  scan() {
    const now = this.now();
    this.errors = {};
    const all = new Map();
    for (const s of this.sources) {
      try { for (const c of s.fn() || []) if (c?.key && !all.has(c.key)) all.set(c.key, c); } catch (e) { this.errors[s.id] = e.message; }
    }
    const focus = words((this.creatorFocus() || []).join(' '));
    const fset = new Set(focus);
    const out = [];
    for (const c of all.values()) {
      const rec = this.data.seen[c.key] ||= { first: now, scans: 0, title: c.title };
      rec.scans++; rec.last = now; rec.title = c.title;
      if (rec.dismissed || rec.objective) continue;
      // novelty: 1 the first time, falling towards 0.3 the longer it has been open
      const ageDays = (now - rec.first) / DAY;
      const novelty = rec.scans === 1 ? 1 : Math.max(0.3, 0.9 - ageDays / 30);
      const w = words(`${c.title} ${c.why}`);
      const shared = fset.size ? [...new Set(w)].filter((t) => fset.has(t)).length : 0;
      const priority = Math.min(1, shared / 3);
      const parts = { usefulness: clamp(c.usefulness), novelty, feasibility: clamp(c.feasibility), cost: clamp(c.cost), priority };
      const score = W.usefulness * parts.usefulness + W.novelty * parts.novelty + W.feasibility * parts.feasibility + W.priority * parts.priority - W.cost * parts.cost;
      out.push({ ...c, novelty: round(novelty), priority: round(priority), parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v)])), score: round(score) });
    }
    out.sort((a, b) => b.score - a.score);
    this.last = out; this.lastAt = now;
    this.save();
    return out;
  }

  dismiss(key, { by = 'model', why = '' } = {}) {
    const rec = this.data.seen[key];
    if (!rec) throw new Error(`No gap ${key}. curiosity list shows them.`);
    Object.assign(rec, { dismissed: { by, why: String(why).slice(0, 300), at: this.now() } });
    this.save();
    return rec;
  }

  investigate(key, { by = 'model' } = {}) {
    const rec = this.data.seen[key];
    if (!rec) throw new Error(`No gap ${key}. curiosity list shows them.`);
    if (rec.objective) throw new Error(`Already being investigated as objective ${rec.objective}.`);
    if (!this.createObjective) throw new Error('Objectives are unavailable.');
    const c = this.last.find((x) => x.key === key) || { title: rec.title, why: rec.title };
    const o = this.createObjective({
      title: `Investigate: ${c.title}`.slice(0, 160),
      purpose: `${c.why}. Find the cause or the missing piece, fix or build it if that is safe, and record what you learned (failure lesson, memory or creation).`,
      priority: Math.max(1, Math.min(9, Math.round(3 + (c.score || 0) * 5))),
      success: 'The cause is found and recorded, and the gap no longer appears (or a reason it cannot be closed is recorded).',
      stop: 'Stop after the budget, or if closing it needs an owner decision; report what was found.',
      budget: { sessions: 2, minutes: 30 }, by,
    });
    Object.assign(rec, { objective: o.id, investigatedBy: by, investigatedAt: this.now() });
    this.save();
    return { objective: o.id, state: o.state };
  }

  /** Background proposal: 'off' | 'propose'. One a day, only while no curiosity objective is still open. */
  auto({ mode = 'off', openCount = () => 0, minScore = 0.45 } = {}) {
    if (mode !== 'propose') return { skipped: 'curiosity proposals are off' };
    if (openCount() > 0) return { skipped: 'a curiosity objective is still open' };
    if (this.now() - (this.data.lastProposal || 0) < DAY) return { skipped: 'already proposed one in the last day' };
    const best = this.scan()[0];
    if (!best || best.score < minScore) return { skipped: `nothing scores ${minScore} or more` };
    const r = this.investigate(best.key, { by: 'model' });
    this.data.lastProposal = this.now(); this.save();
    return { ...r, key: best.key, title: best.title, score: best.score };
  }

  /** Keys whose objective is still open, given the objectives' current states. */
  openKeys(stateOf = () => null) {
    return Object.entries(this.data.seen).filter(([, r]) => r.objective && !['done', 'failed', 'cancelled'].includes(stateOf(r.objective))).map(([k]) => k);
  }

  status() {
    const seen = Object.values(this.data.seen);
    return { at: this.lastAt, open: this.last.length, top: this.last.slice(0, 5), dismissed: seen.filter((r) => r.dismissed).length, investigating: seen.filter((r) => r.objective).length, errors: this.errors, lastProposal: this.data.lastProposal || null };
  }

  provider() {
    const self = this;
    return {
      id: 'curiosity',
      defs: (scope) => (scope && scope !== 'head' ? [] : [{
        name: 'curiosity',
        description: 'Gaps worth investigating, found in your own records (repeated failures without a lesson, contradicting memories, stale facts, wrong predictions, tools you searched for and did not have, failing strategies, unreliable tools, failed objectives), ranked by usefulness, novelty, feasibility, cost and what the creators asked for. list; investigate {key} makes it an objective; dismiss {key, why}.',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'investigate', 'dismiss'] }, key: { type: 'string' }, why: { type: 'string' }, k: { type: 'number' } }, required: ['action'] },
      }]),
      async run(name, a = {}) {
        try {
          if (a.action === 'list') {
            const r = self.scan().slice(0, Math.max(1, Math.min(30, Number(a.k) || 10)));
            return { output: r.length ? `Gaps, best first (score = usefulness, novelty, feasibility, creator priority, minus cost):\n${r.map((c) => `- ${c.key} · score ${c.score} · ${c.title}\n  ${c.why}`).join('\n')}` : 'No open gaps found in the records.' };
          }
          if (a.action === 'investigate') { const r = self.investigate(String(a.key || '')); return { output: `Now objective ${r.objective} (${r.state}). It runs while the model is on and Duet is idle.` }; }
          if (a.action === 'dismiss') { self.dismiss(String(a.key || ''), { by: 'model', why: a.why }); return { output: `Dismissed ${a.key}.` }; }
          return { output: 'action: list, investigate or dismiss', exitCode: -1 };
        } catch (e) { return { output: e.message, exitCode: -1 }; }
      },
    };
  }
}

module.exports = { Curiosity, defaultSources };
