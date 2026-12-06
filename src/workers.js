'use strict';
/**
 * Specialist workers (directive section 15): sub-agents run under a lease.
 *
 *   const w = new Workers({ dir, maxConcurrent = 2, maxPerTurn = 6, waitMs = 120000 });
 *   const lease = await w.acquire({ label, role, task, turnId, parent, tools, budget: { steps, minutes }, signal });
 *   if (lease.refused) → lease.reason
 *   … run with lease.signal (aborts on the parent's stop or when the time budget runs out) …
 *   lease.end({ ok, report, steps })
 *
 * Every worker has a responsibility, objective, budget, permissions, memory scope, lifecycle and end state
 * (running → done / failed / timed-out / cancelled; interrupted after a restart). Concurrency is shared by the whole
 * app (they share one engine); each answer may start at most maxPerTurn. Workers never get tools their parent lacks
 * (Workers.narrow), cannot start workers themselves (the agent scope has no agent tools), and their reports come
 * back marked unverified for the head to check.
 */
const fs = require('fs');
const path = require('path');

const MEMORY_SCOPE = 'shared memory (read), own mailbox';

class Workers {
  constructor({ dir = null, maxConcurrent = 2, maxPerTurn = 6, waitMs = 120000, now = () => Date.now() } = {}) {
    this.dir = dir; this.now = now; this.waitMs = waitMs;
    this.maxConcurrent = maxConcurrent; this.maxPerTurn = maxPerTurn;
    this.live = new Map(); this.waiting = []; this.perTurn = new Map(); this.seq = 0; this.reserved = 0;
    this.records = [];
    if (dir) {
      try { this.records = JSON.parse(fs.readFileSync(path.join(dir, 'workers.json'), 'utf8')).records || []; } catch { /* new */ }
      for (const r of this.records) if (r.state === 'running') { r.state = 'interrupted'; r.why = 'Duet restarted while it ran'; }
    }
  }
  setLimits({ maxConcurrent, maxPerTurn } = {}) {
    if (maxConcurrent > 0) this.maxConcurrent = Math.floor(maxConcurrent);
    if (maxPerTurn > 0) this.maxPerTurn = Math.floor(maxPerTurn);
    this.pump();
  }
  save() {
    if (!this.dir) return;
    if (this.records.length > 200) this.records = this.records.slice(-200);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const f = path.join(this.dir, 'workers.json');
      fs.writeFileSync(`${f}.tmp`, JSON.stringify({ records: this.records }));
      fs.renameSync(`${f}.tmp`, f);
    } catch { /* history only */ }
  }

  /** A worker gets the tools it asked for that its parent has, or the parent's when it asked for none. */
  static narrow(asked, parent) {
    const p = [].concat(parent || []);
    return asked ? [].concat(asked).filter((t) => p.includes(t)) : p;
  }
  reportText(label, text) {
    return `Report from worker ${label} (unverified: check what matters before relying on it):\n${text || '(no report)'}`;
  }

  running() { return [...this.live.values()].map((l) => this.get(l.id)); }
  queued() { return this.waiting.length; }
  get(id) { return this.records.find((r) => r.id === id) || null; }
  history(k = 50) { return this.records.slice(-k); }
  stats() {
    const out = {};
    for (const r of this.records) {
      if (r.state === 'running') continue;
      const s = (out[r.responsibility || 'general'] ||= { n: 0, ok: 0, ms: 0 });
      s.n++; if (r.state === 'done') s.ok++; s.ms += r.ms || 0;
    }
    for (const s of Object.values(out)) s.avgMs = Math.round(s.ms / Math.max(1, s.n));
    return out;
  }

  async acquire({ label = 'helper', role = '', task = '', turnId = null, parent = 'head', tools = null, budget = {}, signal = null } = {}) {
    if (turnId) {
      const used = this.perTurn.get(turnId) || 0;
      if (used >= this.maxPerTurn) return { refused: true, reason: `this answer already started ${used} workers (limit ${this.maxPerTurn} workers per answer); use their reports or do the rest yourself` };
      this.perTurn.set(turnId, used + 1);
      if (this.perTurn.size > 200) this.perTurn.delete(this.perTurn.keys().next().value);
    }
    if (signal?.aborted) return { refused: true, reason: 'stopped' };
    if (this.live.size + this.reserved >= this.maxConcurrent) {
      const got = await new Promise((resolve) => {
        const slot = { resolve, timer: setTimeout(() => { this.waiting = this.waiting.filter((x) => x !== slot); resolve(false); }, this.waitMs) };
        this.waiting.push(slot);
        signal?.addEventListener?.('abort', () => { clearTimeout(slot.timer); this.waiting = this.waiting.filter((x) => x !== slot); resolve(false); }, { once: true });
      });
      if (!got) {
        if (turnId) this.perTurn.set(turnId, Math.max(0, (this.perTurn.get(turnId) || 1) - 1));
        return { refused: true, reason: signal?.aborted ? 'stopped' : `all ${this.maxConcurrent} worker slots are busy; try again later or do it yourself` };
      }
      this.reserved = Math.max(0, this.reserved - 1); // the slot pump() reserved for this waiter
    }
    return this.start({ label, role, task, turnId, parent, tools, budget, signal });
  }

  start({ label, role, task, turnId, parent, tools, budget, signal }) {
    const id = `w-${this.now().toString(36)}-${++this.seq}`;
    const rec = {
      id, label: String(label).slice(0, 60), responsibility: String(role || 'general').slice(0, 120), objective: String(task).slice(0, 300),
      parent, turnId, budget: { steps: budget.steps ?? null, minutes: budget.minutes ?? null }, permissions: tools ? [].concat(tools) : ['(parent\'s tools)'],
      memory: MEMORY_SCOPE, state: 'running', started: this.now(),
    };
    this.records.push(rec);
    const ac = new AbortController();
    const finish = (state, why) => {
      if (rec.state !== 'running') return;
      rec.state = state; if (why) rec.why = why; rec.ms = this.now() - rec.started;
      clearTimeout(timer); this.live.delete(id); this.save(); this.pump();
    };
    const timer = budget.minutes > 0 ? setTimeout(() => { finish('timed-out', `time budget of ${budget.minutes} min used`); ac.abort(); }, budget.minutes * 60000) : null;
    const onParent = () => { finish('cancelled', 'its parent stopped'); ac.abort(); };
    if (signal) signal.addEventListener?.('abort', onParent, { once: true });
    const lease = {
      id, signal: ac.signal,
      end: ({ ok = true, report = '', steps = null } = {}) => {
        if (rec.state === 'running') { rec.steps = steps; rec.result = String(report || '').slice(0, 300); }
        finish(ok ? 'done' : 'failed', ok ? null : String(report || '').slice(0, 200));
        signal?.removeEventListener?.('abort', onParent);
      },
      cancel: (why = 'cancelled') => { finish('cancelled', why); ac.abort(); },
    };
    this.live.set(id, lease);
    this.save();
    return lease;
  }
  pump() {
    while (this.waiting.length && this.live.size + this.reserved < this.maxConcurrent) {
      const slot = this.waiting.shift();
      clearTimeout(slot.timer);
      // Reserved until the waiter starts, so a newcomer cannot take the freed slot first.
      this.reserved++;
      slot.resolve(true);
    }
  }
  cancelTurn(turnId) { for (const l of [...this.live.values()]) if (this.get(l.id)?.turnId === turnId) l.cancel('the answer was stopped'); }
}

module.exports = { Workers };
