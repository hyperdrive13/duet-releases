'use strict';
/**
 * Metacognition (directive section 11): which strategies produce measured results.
 *
 *   const s = new Strategies({ dir });
 *   s.record(domain, strategy, { ok, ms, calls, unseen, by })      one outcome
 *   s.recordMany(domain, strategy, { n, ok, ms, calls, unseen })   an aggregate (an evaluator run)
 *   s.stats(domain) → { strategy: { n, ok, rate, lo, hi, avgMs, callsPerTry, unseen, by } }
 *   s.choose(domain, candidates, { fallback, minN = 20 }) → { pick, why }
 *   s.shouldStop(domain, strategy) → { stop, why }      the last outcomes mostly fail: stop or defer
 *   s.advice(domain) · s.domains() · s.provider()        the model's "strategy" tool
 *
 * Choosing: a strategy whose success rate is higher than another's beyond chance (two-proportion test, 95%) is better; with no measurable difference the
 * cheaper (time, then calls) wins; a strategy measured worse is never picked. Without enough evidence: the fallback.
 * Outcomes the model reports itself are kept apart (by: 'model') from those Duet measured.
 */
const fs = require('fs');
const path = require('path');

function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** b beats a beyond chance: two-proportion z-test (z > 1.96). */
function better(b, a) {
  const p = (a.ok + b.ok) / (a.n + b.n);
  const se = Math.sqrt(p * (1 - p) * (1 / a.n + 1 / b.n));
  return se > 0 && (b.ok / b.n - a.ok / a.n) / se > 1.96;
}

class Strategies {
  constructor({ dir = null } = {}) {
    this.dir = dir; this.data = {};
    if (dir) { try { this.data = JSON.parse(fs.readFileSync(path.join(dir, 'strategies.json'), 'utf8')).data || {}; } catch { /* new */ } }
  }
  save() {
    if (!this.dir) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const f = path.join(this.dir, 'strategies.json');
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ data: this.data }));
    fs.renameSync(`${f}.tmp`, f);
  }
  slot(domain, strategy, by) {
    const d = (this.data[String(domain)] ||= {});
    return (d[String(strategy)] ||= { n: 0, ok: 0, ms: 0, calls: 0, unseen: 0, recent: [], by: by || 'duet' });
  }
  recordMany(domain, strategy, { n = 0, ok = 0, ms = 0, calls = 0, unseen = false, by = 'duet' } = {}) {
    const s = this.slot(domain, strategy, by);
    s.n += n; s.ok += ok; s.ms += ms; s.calls += calls; if (unseen) s.unseen += n;
    if (by === 'model') s.by = 'model';
    // Recent outcomes: an aggregate adds its successes and failures (order unknown, failures last to stay cautious).
    s.recent.push(...Array(ok).fill(1), ...Array(Math.max(0, n - ok)).fill(0));
    s.recent = s.recent.slice(-20);
    s.at = Date.now();
    this.save();
    return s;
  }
  record(domain, strategy, { ok, ms = 0, calls = 0, unseen = false, by = 'duet' } = {}) {
    return this.recordMany(domain, strategy, { n: 1, ok: ok ? 1 : 0, ms, calls, unseen, by });
  }
  stats(domain) {
    const out = {};
    for (const [name, s] of Object.entries(this.data[domain] || {})) {
      const [lo, hi] = wilson(s.ok, s.n);
      out[name] = { n: s.n, ok: s.ok, rate: s.n ? s.ok / s.n : null, lo, hi, avgMs: s.n ? Math.round(s.ms / s.n) : null, callsPerTry: s.n ? Math.round((s.calls / s.n) * 10) / 10 : null, unseen: s.unseen, by: s.by };
    }
    return out;
  }
  choose(domain, candidates, { fallback = candidates[0], minN = 20 } = {}) {
    const st = this.stats(domain);
    const have = candidates.filter((c) => st[c] && st[c].n >= minN);
    // Anything measured clearly worse than another candidate is out.
    const worse = new Set(have.filter((a) => have.some((b) => b !== a && better(st[b], st[a]))));
    const left = have.filter((c) => !worse.has(c));
    if (have.length < 2) {
      const fb = worse.has(fallback) ? left[0] || fallback : fallback;
      return { pick: fb, why: `not enough evidence yet (needs ${minN} measured tries of each); using ${fb}` };
    }
    if (left.length === 1) return { pick: left[0], why: `${left[0]} is measurably better (${this.fmt(st[left[0]])} vs ${[...worse].map((w) => `${w} ${this.fmt(st[w])}`).join(', ')})` };
    const cost = (c) => [st[c].avgMs ?? Infinity, st[c].callsPerTry ?? Infinity];
    left.sort((a, b) => cost(a)[0] - cost(b)[0] || cost(a)[1] - cost(b)[1]);
    return { pick: left[0], why: `no measurable difference in success (${left.map((c) => `${c} ${this.fmt(st[c])}`).join(', ')}); ${left[0]} is cheaper` };
  }
  fmt(s) { return `${s.ok}/${s.n}`; }
  shouldStop(domain, strategy, { minN = 5, floor = 0.25 } = {}) {
    const s = this.data[domain]?.[strategy];
    if (!s || s.recent.length < minN) return { stop: false, why: 'not enough recent tries' };
    const ok = s.recent.reduce((a, b) => a + b, 0);
    const rate = ok / s.recent.length;
    return rate < floor ? { stop: true, why: `${strategy} succeeded ${ok}/${s.recent.length} recent times in ${domain}: stop or defer until something changes` } : { stop: false, why: `${ok}/${s.recent.length} recent successes` };
  }
  advice(domain) {
    const st = this.stats(domain);
    const names = Object.keys(st);
    if (!names.length) return `No measurements for ${domain} yet.`;
    const c = this.choose(domain, names, { fallback: names[0] });
    return `${domain}: ${names.map((n) => `${n} ${this.fmt(st[n])} (${Math.round(st[n].lo * 100)}–${Math.round(st[n].hi * 100)}%${st[n].avgMs != null ? `, ${Math.round(st[n].avgMs / 100) / 10} s each` : ''}${st[n].by === 'model' ? ', self-reported' : ''})`).join('; ')}. ${c.why}.`;
  }
  domains() { return Object.keys(this.data).sort(); }

  provider() {
    const self = this;
    const def = {
      name: 'strategy',
      description: 'What has measurably worked: success rates of strategies per kind of task (answering directly vs the Möbius cycle, workers by role, and anything you record). stats shows a domain; choose picks between candidates by evidence (clearly better wins, otherwise the cheaper); record adds an outcome you observed (kept as self-reported); domains lists them. Check before repeating an approach that has kept failing.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['stats', 'choose', 'record', 'domains'] },
        domain: { type: 'string' }, strategy: { type: 'string' }, candidates: { type: 'array', items: { type: 'string' } },
        ok: { type: 'boolean' }, ms: { type: 'number' },
      }, required: ['action'] },
    };
    return {
      id: 'strategies',
      defs: () => [def],
      run(name, a) {
        if (a.action === 'stats') return { output: self.advice(a.domain) };
        if (a.action === 'choose') { const c = self.choose(a.domain, [].concat(a.candidates || [])); return { output: `${c.pick}: ${c.why}` }; }
        if (a.action === 'record') {
          if (!a.domain || !a.strategy || typeof a.ok !== 'boolean') return { output: 'record needs domain, strategy and ok.', exitCode: -1 };
          self.record(a.domain, a.strategy, { ok: a.ok, ms: a.ms || 0, by: 'model' });
          return { output: `Recorded ${a.strategy} in ${a.domain}: ${a.ok ? 'worked' : 'failed'}.` };
        }
        return { output: self.domains().join(', ') || 'Nothing measured yet.' };
      },
    };
  }
}

module.exports = { Strategies, wilson };
