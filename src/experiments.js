// Experiments, release stages and promotion gates (directive section 18).
//
//   const ex = new Experiments({ dir, isOwner, remember, sandbox, threshold = 0.97, minRuns = 30 })
//   ex.create({ problem, memory, hypothesis, method, budget, expected, termination, recovery, flag, reversible, preauthorized, impact, by })
//   ex.step(id, step, { ok, note, by })        discover → investigate → design → simulate → build → functional → stress → compat → monitor → consolidate
//   ex.result(id, { ok, by, note })            one run; only results measured by code (not 'model') count towards the rate
//   ex.check(id, 'security'|'integrity'|'critical', { pass, by, detail })   mandatory; the model cannot pass one itself
//   ex.evaluate(id, { pass, by: 'evaluator' | owner, detail })               the independent evaluation
//   ex.setBackup(id, { ref, verified })        needed before stable
//   ex.canPromote(id, to, { by }) → { ok, why } · ex.promote(id, to, { by }) · ex.rollback(id, { by, why })
//   ex.conclude(id, { outcome: positive|negative|inconclusive, lesson, by })   negative results are kept
//   ex.flag(name, channel) → { enabled, stage }   channel stable sees stable; beta sees beta+stable; experimental sees all
//
// Gates are enforced here, independently of whoever asks: success ≥ threshold over ≥ minRuns measured runs, every
// mandatory check passed by code, an independent evaluation passed, and authorization: automatic only when the
// change is preauthorized (by an owner), reversible and not high-impact or protected; otherwise an owner must promote.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadJson } = require('./jsonstore');

const STAGES = ['experimental', 'beta', 'stable'];
const STEPS = ['discover', 'investigate', 'design', 'simulate', 'build', 'functional', 'stress', 'compat', 'monitor', 'consolidate'];
const GATED = ['evaluate', 'authorize', 'deploy'];
const CHECKS = ['security', 'integrity', 'critical'];
const OUTCOMES = ['positive', 'negative', 'inconclusive'];
const REQUIRED = ['problem', 'hypothesis', 'method', 'expected', 'termination', 'recovery'];
const MEASURED = (by) => by && by !== 'model';
const clip = (s, n = 600) => String(s ?? '').slice(0, n);

class Experiments {
  constructor({ dir, isOwner = () => false, remember = null, sandbox = null, threshold = 0.97, minRuns = 30, now = () => Date.now() }) {
    this.dir = dir; this.isOwner = isOwner; this.remember = remember; this.sandbox = sandbox; this.now = now;
    this.threshold = Number(threshold) || 0.97; this.minRuns = Math.max(1, Number(minRuns) || 30);
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'experiments.json');
    this.data = loadJson(this.file, { items: [] });
    this.data.items ||= [];
  }
  save() { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.data, null, 1)); fs.renameSync(t, this.file); }
  get(id) { return this.data.items.find((x) => x.id === id) || null; }
  must(id) { const e = this.get(id); if (!e) throw new Error(`No experiment ${id}.`); return e; }
  list({ state, outcome, stage } = {}) { return this.data.items.filter((e) => (!state || e.state === state) && (!outcome || e.outcome === outcome) && (!stage || e.stage === stage)); }
  active(flag) { return this.data.items.find((e) => e.flag === flag && e.state === 'open') || null; }

  create(spec = {}) {
    const missing = REQUIRED.filter((k) => !String(spec[k] ?? '').trim());
    if (missing.length) throw new Error(`An experiment needs ${missing.join(', ')}.`);
    const flag = spec.flag ? String(spec.flag).trim().slice(0, 80) : null;
    if (flag && this.active(flag)) throw new Error(`Flag ${flag} already belongs to open experiment ${this.active(flag).id}.`);
    const by = String(spec.by || 'model');
    const variant = spec.variant ? normVariant(spec.variant) : null;
    const e = {
      id: `exp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      ...Object.fromEntries(REQUIRED.map((k) => [k, clip(spec[k])])),
      memory: (spec.memory || []).map(String).slice(0, 20), budget: { ...(spec.budget || {}) },
      flag, variant, reversible: spec.reversible !== false,
      // only an owner can preauthorize; the model asking for it does not count
      preauthorized: !!spec.preauthorized && by !== 'model',
      impact: spec.impact === 'high' ? 'high' : 'low', protected: !!spec.protected,
      by, at: this.now(), stage: 'experimental', state: 'open', outcome: null,
      steps: [], results: [], checks: {}, evaluation: null, backup: null, promotions: [], rollbacks: [],
    };
    this.data.items.push(e); this.save();
    return e;
  }

  step(id, step, { ok = true, note = '', by = 'model' } = {}) {
    const e = this.must(id);
    if (GATED.includes(step)) throw new Error(`${step} is not recorded as a step: evaluation, authorization and deployment go through evaluate and promote (stage gates).`);
    if (!STEPS.includes(step)) throw new Error(`Unknown step ${step}. Steps: ${STEPS.join(', ')}.`);
    e.steps.push({ step, ok: !!ok, note: clip(note, 400), by, at: this.now() }); this.save();
    return e;
  }

  result(id, { ok, by = 'model', note = '' } = {}) {
    const e = this.must(id);
    e.results.push({ ok: !!ok, by, note: clip(note, 200), at: this.now() });
    if (e.results.length > 2000) e.results.splice(0, e.results.length - 2000);
    this.save();
    return this.stats(id);
  }
  stats(id) {
    const e = this.must(id);
    const m = e.results.filter((r) => MEASURED(r.by));
    const okN = m.filter((r) => r.ok).length;
    return { n: m.length, ok: okN, rate: m.length ? okN / m.length : null, selfReported: e.results.length - m.length };
  }

  check(id, kind, { pass, by = 'model', detail = '' } = {}) {
    const e = this.must(id);
    if (!CHECKS.includes(kind)) throw new Error(`Mandatory checks: ${CHECKS.join(', ')}.`);
    if (!MEASURED(by)) throw new Error('A mandatory check must be measured (run by Duet in the sandbox or recorded by an owner), not reported by the model.');
    e.checks[kind] = { pass: !!pass, by, detail: clip(detail, 300), at: this.now() }; this.save();
    return e.checks[kind];
  }

  evaluate(id, { pass, by, detail = '' } = {}) {
    const e = this.must(id);
    if (by !== 'evaluator' && !this.isOwner(by)) throw new Error('Only the independent evaluator or an owner records the evaluation.');
    e.evaluation = { pass: !!pass, by, detail: clip(detail, 300), at: this.now() }; this.save();
    return e.evaluation;
  }

  /** Open experiments the evaluator can measure by itself: they carry a variant and have no evaluation yet. */
  dueForEvaluation() { return this.data.items.filter((e) => e.state === 'open' && e.variant && !e.evaluation); }

  /**
   * The independent evaluation, by the evaluator: the same fresh items answered without and with the change
   * (askFor(false) / askFor(true) return ask(prompt)), scored by code. A regression fails it; a measured
   * non-regression passes it; too few items or an evaluator error records nothing ({ pending }).
   */
  async autoEvaluate(id, { evaluator, askFor, n = 30, families } = {}) {
    const e = this.must(id);
    if (!e.variant) return { pending: true, why: 'no variant to measure; an owner records the evaluation' };
    try {
      const seed = require('crypto').randomInt(2 ** 31), level = evaluator.nextLevel();
      const a = await evaluator.run({ ask: askFor(false), seed, level, n, families, label: `experiment ${e.id} without` });
      const b = await evaluator.run({ ask: askFor(true), seed, level, n, families, label: `experiment ${e.id} with` });
      const g = evaluator.gate(a, b);
      const detail = `evaluator ${a.passed}/${a.n} without → ${b.passed}/${b.n} with (${g.why})`;
      if (!g.allow && g.verdict !== 'regressed') return { pending: true, why: detail };
      e.evaluation = { pass: !!g.allow, by: 'evaluator', detail, runs: [a.id, b.id], at: this.now() }; this.save();
      return { pass: !!g.allow, why: detail };
    } catch (err) { return { pending: true, why: `evaluator failed: ${err.message}` }; }
  }

  /** An owner lets it promote by itself once every gate passes (still only if reversible and not high-impact). */
  preauthorize(id, { by } = {}) {
    const e = this.must(id);
    if (!this.isOwner(by)) throw new Error('Only an owner can preauthorize an experiment.');
    Object.assign(e, { preauthorized: true, preauthorizedBy: by, preauthorizedAt: this.now() }); this.save();
    return e;
  }

  setBackup(id, { ref, verified = false } = {}) {
    const e = this.must(id);
    e.backup = { ref: clip(ref, 300), verified: !!verified, at: this.now() }; this.save();
    return e.backup;
  }

  canPromote(id, to, { by = 'duet' } = {}) {
    const e = this.must(id);
    const from = STAGES.indexOf(e.stage), t = STAGES.indexOf(to);
    if (e.state !== 'open') return { ok: false, why: `it is ${e.state}` };
    if (t < 0) return { ok: false, why: `unknown stage ${to}` };
    if (t <= from) return { ok: false, why: `it is already ${e.stage}; going back is a rollback` };
    if (t !== from + 1) return { ok: false, why: `promote one stage at a time (${e.stage} → ${STAGES[from + 1]})` };
    const s = this.stats(id);
    if (s.n < this.minRuns) return { ok: false, why: `needs at least ${this.minRuns} measured runs (has ${s.n})` };
    const pct = Math.round(this.threshold * 1000) / 10;
    if (s.rate < this.threshold) return { ok: false, why: `success ${s.ok} of ${s.n} (${Math.round(s.rate * 1000) / 10}%) is below the ${pct}% threshold` };
    const missing = CHECKS.filter((k) => !e.checks[k]?.pass);
    if (missing.length) return { ok: false, why: `mandatory checks not passed: ${missing.join(', ')}` };
    if (!e.evaluation?.pass) return { ok: false, why: 'no passing independent evaluation yet' };
    if (to === 'stable') {
      if (!e.backup?.verified) return { ok: false, why: 'needs a verified backup of Duet first' };
      if (!e.recovery) return { ok: false, why: 'stable needs a recovery plan' };
    }
    const owner = this.isOwner(by);
    const auto = e.preauthorized && e.reversible && e.impact !== 'high' && !e.protected;
    if (!auto && !owner) return { ok: false, why: `an owner must authorize this (${!e.preauthorized ? 'not preauthorized' : !e.reversible ? 'not reversible' : 'high impact or protected'})` };
    return { ok: true, why: owner ? `authorized by ${by}` : 'preauthorized and reversible' };
  }

  promote(id, to, { by = 'duet' } = {}) {
    const e = this.must(id);
    const g = this.canPromote(id, to, { by });
    if (!g.ok) throw new Error(`Not promoted: ${g.why}.`);
    e.promotions.push({ from: e.stage, to, by, why: g.why, at: this.now() });
    e.stage = to; this.save();
    try { this.onEvent?.({ kind: 'promoted', id, to, by }, e); } catch { /* listener only */ }
    return e;
  }

  rollback(id, { by = 'duet', why = '' } = {}) {
    const e = this.must(id);
    const i = STAGES.indexOf(e.stage);
    if (i <= 0) throw new Error('Already experimental; conclude it to turn it off.');
    e.rollbacks.push({ from: e.stage, to: STAGES[i - 1], by, why: clip(why, 300), at: this.now() });
    e.stage = STAGES[i - 1]; this.save();
    try { this.onEvent?.({ kind: 'rolled back', id, to: e.stage, by, why }, e); } catch { /* listener only */ }
    return e;
  }

  conclude(id, { outcome, lesson = '', by = 'model' } = {}) {
    const e = this.must(id);
    if (!OUTCOMES.includes(outcome)) throw new Error(`outcome: ${OUTCOMES.join(', ')}`);
    Object.assign(e, { state: 'concluded', outcome, lesson: clip(lesson, 600), concludedBy: by, concludedAt: this.now() });
    this.save();
    const s = this.stats(id);
    try {
      this.remember?.({ name: `experiment-${(e.flag || e.id).replace(/[^a-z0-9-]+/gi, '-').toLowerCase()}`, body:
        `Experiment ${e.id} (${outcome}): ${e.problem}\nHypothesis: ${e.hypothesis}\nMethod: ${e.method}\nExpected: ${e.expected}\nResult: ${s.ok} of ${s.n} measured runs succeeded; stage reached ${e.stage}.\nLesson: ${e.lesson || '(none)'}`, tags: ['experiment', outcome] });
    } catch { /* memory unavailable */ }
    return e;
  }

  /** Feature flag state for a release channel. A concluded negative or inconclusive experiment is off everywhere. */
  flag(name, channel = 'stable') {
    const e = this.data.items.filter((x) => x.flag === name).filter((x) => x.state === 'open' || x.outcome === 'positive').at(-1);
    if (!e) return { enabled: false, stage: null };
    const need = { stable: 2, beta: 1, experimental: 0 }[channel] ?? 2;
    return { enabled: STAGES.indexOf(e.stage) >= need, stage: e.stage, id: e.id };
  }

  summary(e) {
    const s = this.stats(e.id);
    return `${e.id} [${e.stage}, ${e.state}${e.outcome ? ` ${e.outcome}` : ''}]${e.flag ? ` flag ${e.flag}` : ''}: ${clip(e.problem, 100)} · ${s.ok}/${s.n} measured · checks ${CHECKS.map((k) => `${k} ${e.checks[k] ? (e.checks[k].pass ? 'pass' : 'FAIL') : '–'}`).join(', ')} · evaluation ${e.evaluation ? (e.evaluation.pass ? 'pass' : 'FAIL') : '–'}`;
  }

  async measureRuns(id, { command, files = {}, runs = 1, timeoutSec = 120 }) {
    if (!this.sandbox?.run) throw new Error('No sandbox on this system, so nothing can be measured.');
    this.must(id);
    const n = Math.max(1, Math.min(50, Number(runs) || 1));
    let okN = 0;
    for (let i = 0; i < n; i++) {
      const r = await this.sandbox.run({ files, command, timeoutSec });
      const good = r.sandboxed !== false && r.exitCode === 0;
      if (good) okN++;
      this.result(id, { ok: good, by: 'sandbox', note: `exit ${r.exitCode}` });
    }
    return { n, ok: okN };
  }

  provider() {
    const self = this;
    const def = {
      name: 'experiment',
      description: `Experiments with a hypothesis, measured runs and release stages (experimental → beta → stable). create {problem, hypothesis, method, expected, termination, recovery, flag?, memory?, budget?}; step {id, step, ok, note} (${STEPS.join(', ')}); measure {id, command, files, runs} runs it in the sandbox and records exit codes; check {id, kind: security|integrity|critical, command, files} (exit 0 = pass); promote {id, to}; rollback {id, why}; conclude {id, outcome, lesson} (keep negative results); list; get {id}. Promotion needs ${Math.round(self.threshold * 100)}% success over ${self.minRuns}+ measured runs, every check, an independent evaluation and, unless an owner preauthorized it, an owner.`,
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['create', 'step', 'measure', 'check', 'promote', 'rollback', 'conclude', 'list', 'get'] },
        id: { type: 'string' }, problem: { type: 'string' }, hypothesis: { type: 'string' }, method: { type: 'string' }, expected: { type: 'string' }, termination: { type: 'string' }, recovery: { type: 'string' },
        flag: { type: 'string' }, variant: { type: 'object', description: 'what the change is, so the evaluator can measure it by itself: {kind: "setting", key: "llamaRequest.head.<field>", value} or {kind: "prompt", text}' }, memory: { type: 'array', items: { type: 'string' } }, budget: { type: 'object' }, reversible: { type: 'boolean' },
        step: { type: 'string' }, ok: { type: 'boolean' }, note: { type: 'string' },
        command: { type: 'string' }, files: { type: 'object' }, runs: { type: 'number' }, kind: { type: 'string', enum: CHECKS },
        to: { type: 'string', enum: STAGES }, why: { type: 'string' }, outcome: { type: 'string', enum: OUTCOMES }, lesson: { type: 'string' },
      }, required: ['action'] },
    };
    return {
      id: 'experiments',
      defs: (scope) => (scope && scope !== 'head' ? [] : [def]),
      async run(name, a = {}) {
        try {
          if (a.action === 'create') { const e = self.create({ ...a, by: 'model', preauthorized: false }); return { output: `Created ${e.id} (experimental${e.flag ? `, flag ${e.flag}` : ''}).` }; }
          if (a.action === 'step') { self.step(a.id, a.step, { ok: a.ok !== false, note: a.note, by: 'model' }); return { output: `Recorded ${a.step} for ${a.id}.` }; }
          if (a.action === 'measure') { const r = await self.measureRuns(a.id, { command: a.command, files: a.files || {}, runs: a.runs }); const s = self.stats(a.id); return { output: `${r.ok} of ${r.n} runs succeeded (exit 0). Measured total: ${s.ok} of ${s.n}.` }; }
          if (a.action === 'check') {
            if (!self.sandbox?.run) throw new Error('No sandbox on this system, so nothing can be checked.');
            const r = await self.sandbox.run({ files: a.files || {}, command: a.command, timeoutSec: 300 });
            const pass = r.sandboxed !== false && r.exitCode === 0;
            self.check(a.id, a.kind, { pass, by: 'sandbox', detail: `${a.command} → exit ${r.exitCode}` });
            return { output: `${a.kind} check ${pass ? 'passed' : 'FAILED'} (exit ${r.exitCode}).\n${String(r.output || '').slice(-1500)}` };
          }
          if (a.action === 'promote') { const e = self.promote(a.id, a.to, { by: 'duet' }); return { output: `${e.id} is now ${e.stage}.` }; }
          if (a.action === 'rollback') { const e = self.rollback(a.id, { by: 'model', why: a.why }); return { output: `${e.id} rolled back to ${e.stage}.` }; }
          if (a.action === 'conclude') { const e = self.conclude(a.id, { outcome: a.outcome, lesson: a.lesson, by: 'model' }); return { output: `${e.id} concluded ${e.outcome}; kept with its lesson.` }; }
          if (a.action === 'get') { const e = self.must(a.id); return { output: `${self.summary(e)}\nhypothesis: ${e.hypothesis}\nmethod: ${e.method}\nexpected: ${e.expected}\nsteps: ${e.steps.map((s) => `${s.step}${s.ok ? '' : ' (failed)'}`).join(' → ') || 'none'}\ngate: ${STAGES[STAGES.indexOf(e.stage) + 1] ? self.canPromote(e.id, STAGES[STAGES.indexOf(e.stage) + 1]).why : 'stable'}` }; }
          if (a.action === 'list') { const l = self.list().slice(-30); return { output: l.length ? l.map((e) => self.summary(e)).join('\n') : 'No experiments yet.' }; }
          return { output: 'Unknown action.', exitCode: -1 };
        } catch (e) { return { output: e.message, exitCode: -1 }; }
      },
    };
  }
}

/** What an experiment changes, in a form the evaluator can apply: a setting (llamaRequest.*) or a prompt rule. */
function normVariant(v) {
  if (v.kind === 'setting' && /^llamaRequest.(head|background).[A-Za-z_]+$/.test(String(v.key || '')) && v.value !== undefined) return { kind: 'setting', key: String(v.key), value: v.value };
  if (v.kind === 'prompt' && String(v.text || '').trim()) return { kind: 'prompt', text: String(v.text).trim().slice(0, 600) };
  throw new Error('A variant is {kind: "setting", key: "llamaRequest.head.<field>", value} or {kind: "prompt", text}.');
}

module.exports = { Experiments, STAGES, STEPS, CHECKS };
