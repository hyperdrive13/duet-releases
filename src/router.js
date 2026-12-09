'use strict';
/**
 * The local model router: which model does a piece of work, why, and what happens when the helper can't do it.
 *
 *   const r = new Router({ helper, main, admit, mainLimit, queueLimit, statsFile, now })
 *   await r.run(task, { signal })  → { ok, via, output, value, route, escalated, cancelled, ms, attempts }
 *   r.route(task)                  → { model: 'helper' | 'main', reasons: [] }   (the decision alone)
 *   r.status()                     → { queue, running, decisions: last 50, stats per kind }
 *
 *   helper / main: { ask(messages, { signal, maxTokens }) → text, usable?() → bool, fits?(messages, maxTokens) → bool }
 *   task: { kind, messages, maxTokens, tools?, risk?: 'low' | 'high', background?, validate?(text) → { ok, value, reason } }
 *
 * Routing (each rule records its reason): tools, a heavy kind (planning, code, debugging, design, security), high risk,
 * a prompt too long for the helper, the helper not running, or the helper's measured success on this kind below
 * minHelperSuccess (after minSamples) send work to the main model; light kinds (classify, summarize, extract, judge,
 * dedupe, title) go to the helper. The helper is not trusted as a reviewer: its output passes validate() or the task
 * escalates to the main model, with the reason. An answer of UNSURE, or JSON with confidence below minConfidence,
 * escalates too. Main-model work is bounded: mainLimit at once, queueLimit waiting, anything beyond is refused at
 * once (backpressure) instead of piling up. Background tasks first ask admit() (src/resources.js), which can refuse.
 * A signal stops a task wherever it is (waiting, on the helper, on the main model) and nothing escalates after it.
 */
const fs = require('fs');

const LIGHT = new Set(['classify', 'summarize', 'extract', 'judge', 'dedupe', 'title', 'index']);
const HEAVY = new Set(['plan', 'code', 'debug', 'design', 'security', 'orchestrate', 'remediate']);

class Router {
  constructor({ helper, main, admit = null, mainLimit = 1, queueLimit = 4, minConfidence = 0.7, minHelperSuccess = 0.6, minSamples = 5, statsFile = null, now = () => Date.now() } = {}) {
    Object.assign(this, { helper, main, admit, mainLimit, queueLimit, minConfidence, minHelperSuccess, minSamples, statsFile, now });
    this.running = 0;
    this.waiting = [];
    this.decisions = [];
    this.stats = {};
    try { if (statsFile) this.stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')) || {}; } catch { /* first run */ }
  }

  route(task) {
    const reasons = [];
    const kind = String(task.kind || 'general');
    const h = this.helper;
    if (task.tools) reasons.push('needs tools (the helper runs without tools)');
    if (HEAVY.has(kind)) reasons.push(`${kind} is complex work`);
    if (!LIGHT.has(kind) && !HEAVY.has(kind)) reasons.push(`${kind} is not a known light kind`);
    if (task.risk === 'high') reasons.push('high risk');
    if (!h || (h.usable && !h.usable())) reasons.push('the helper is not running');
    else if (h.fits && !h.fits(task.messages, task.maxTokens)) reasons.push('too long for the helper');
    const s = this.stats[kind];
    if (s && s.helper >= this.minSamples && s.helperOk / s.helper < this.minHelperSuccess) reasons.push(`the helper succeeded on ${Math.round((100 * s.helperOk) / s.helper)}% of ${kind} tasks`);
    if (reasons.length) return { model: 'main', reasons };
    return { model: 'helper', reasons: [`${kind} is light work, fits the helper, helper available`] };
  }

  /** Checks a helper answer: the task's own validate(), then UNSURE and low confidence. */
  check(task, text) {
    const t = String(text || '').trim();
    if (!t) return { ok: false, reason: 'empty answer' };
    if (/^\s*UNSURE\b/i.test(t)) return { ok: false, reason: 'the helper said it is unsure' };
    let v = { ok: true, value: t };
    if (task.validate) { try { v = task.validate(t) || { ok: false, reason: 'no verdict' }; } catch (e) { v = { ok: false, reason: `validation failed: ${e.message}` }; } }
    if (!v.ok) return v;
    const c = Number(v.value && typeof v.value === 'object' ? v.value.confidence : NaN);
    if (Number.isFinite(c) && c < this.minConfidence) return { ok: false, reason: `confidence ${c} below ${this.minConfidence}`, value: v.value };
    return v;
  }

  note(kind, model, ok) {
    const s = (this.stats[kind] ||= { helper: 0, helperOk: 0, main: 0, mainOk: 0 });
    s[model]++; if (ok) s[`${model}Ok`]++;
    if (this.statsFile) { try { fs.writeFileSync(this.statsFile, JSON.stringify(this.stats)); } catch { /* stats only */ } }
  }

  /** A permit for the main model: runs now, waits (bounded), or is refused when the queue is full. */
  acquire(signal) {
    if (signal?.aborted) return Promise.reject(stopped());
    if (this.running < this.mainLimit && !this.waiting.length) { this.running++; return Promise.resolve(this.releaser()); }
    if (this.waiting.length >= this.queueLimit) return Promise.reject(Object.assign(new Error(`The main model is busy: ${this.running} running, ${this.waiting.length} waiting (limit ${this.queueLimit}).`), { code: 'queue-full' }));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, signal, onAbort: null };
      if (signal) { w.onAbort = () => { const i = this.waiting.indexOf(w); if (i >= 0) this.waiting.splice(i, 1); reject(stopped()); }; signal.addEventListener('abort', w.onAbort, { once: true }); }
      this.waiting.push(w);
    });
  }
  releaser() {
    let done = false;
    return () => {
      if (done) return; done = true; this.running--;
      while (this.waiting.length && this.running < this.mainLimit) {
        const w = this.waiting.shift();
        if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
        this.running++; w.resolve(this.releaser());
      }
    };
  }

  async run(task, { signal } = {}) {
    const t0 = this.now();
    const kind = String(task.kind || 'general');
    const route = this.route(task);
    const attempts = [];
    const done = (r) => { const out = { kind, route, attempts, ms: this.now() - t0, escalated: null, cancelled: false, ...r }; this.decisions.push({ at: t0, kind, model: route.model, reasons: route.reasons, via: out.via, escalated: out.escalated, ok: out.ok, ms: out.ms, cancelled: out.cancelled }); if (this.decisions.length > 200) this.decisions.shift(); return out; };
    const cancelled = () => done({ ok: false, cancelled: true, via: attempts.at(-1)?.model || null, error: 'Stopped.' });
    if (task.background && this.admit) {
      const a = await this.admit(kind);
      if (a && a.ok === false) return done({ ok: false, via: null, deferred: true, error: `Deferred: ${a.reason}` });
    }
    let escalated = null;
    if (route.model === 'helper') {
      const a0 = this.now();
      try {
        const text = await this.helper.ask(task.messages, { signal, maxTokens: task.maxTokens });
        const v = this.check(task, text);
        attempts.push({ model: 'helper', ms: this.now() - a0, ok: v.ok, reason: v.reason || null });
        this.note(kind, 'helper', v.ok);
        if (v.ok) return done({ ok: true, via: 'helper', output: text, value: v.value });
        escalated = { from: 'helper', reason: v.reason };
      } catch (e) {
        if (signal?.aborted) return cancelled();
        attempts.push({ model: 'helper', ms: this.now() - a0, ok: false, reason: String(e.message || e).slice(0, 200) });
        this.note(kind, 'helper', false);
        escalated = { from: 'helper', reason: `the helper failed: ${String(e.message || e).slice(0, 160)}` };
      }
    }
    if (signal?.aborted) return cancelled();
    let release;
    try { release = await this.acquire(signal); } catch (e) {
      if (signal?.aborted) return cancelled();
      return done({ ok: false, via: null, escalated, refused: e.code === 'queue-full', error: e.message });
    }
    const a1 = this.now();
    try {
      const text = await this.main.ask(task.messages, { signal, maxTokens: task.maxTokens });
      const v = task.validate ? this.check({ ...task }, text) : { ok: !!String(text || '').trim(), value: text, reason: 'empty answer' };
      attempts.push({ model: 'main', ms: this.now() - a1, ok: v.ok, reason: v.ok ? null : v.reason });
      this.note(kind, 'main', v.ok);
      return done({ ok: v.ok, via: 'main', output: text, value: v.value, escalated, error: v.ok ? undefined : v.reason });
    } catch (e) {
      if (signal?.aborted) return cancelled();
      attempts.push({ model: 'main', ms: this.now() - a1, ok: false, reason: String(e.message || e).slice(0, 200) });
      this.note(kind, 'main', false);
      return done({ ok: false, via: 'main', escalated, error: String(e.message || e) });
    } finally { release(); }
  }

  status() { return { running: this.running, waiting: this.waiting.length, mainLimit: this.mainLimit, queueLimit: this.queueLimit, stats: this.stats, decisions: this.decisions.slice(-50) }; }
}

function stopped() { return Object.assign(new Error('Stopped.'), { code: 'aborted' }); }

/** A JSON answer checker: parses the first {...} in the text and checks the given fields. */
function jsonValidator(check) {
  return (text) => {
    const m = String(text).replace(/<think>[\s\S]*?<\/think>/g, '').match(/\{[\s\S]*\}/);
    if (!m) return { ok: false, reason: 'no JSON in the answer' };
    let v; try { v = JSON.parse(m[0]); } catch { return { ok: false, reason: 'the JSON does not parse' }; }
    const why = check ? check(v) : null;
    return why ? { ok: false, reason: why, value: v } : { ok: true, value: v };
  };
}

module.exports = { Router, jsonValidator, LIGHT, HEAVY };
