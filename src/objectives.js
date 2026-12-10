'use strict';
/**
 * Durable objectives (directive section 15): goals that outlive a chat and a restart, worked on in sessions.
 *
 *   const o = new Objectives({ dir });
 *   o.create(spec) · o.approve / pause / resume / cancel(id, by) · o.next() · o.begin(id, { chatId })
 *   o.checkpoint(id, { milestone, note }) · o.endSession(id) · o.finish(id, { ok, why })
 *   o.effect(id, key, fn, { reconcile })   side effect at most once per key
 *   o.attach(box)                          replays side-effecting tool calls already done in an earlier session
 *   o.brief(id)                            the prompt that resumes it from its checkpoints
 *   o.provider()                           the model's "objective" tool
 *
 * States: proposed → queued → running → done | failed | cancelled; running ↔ paused | blocked. A restart turns a
 * running objective back into queued (interrupted), keeping every checkpoint. Stored as one JSON file, written
 * atomically, plus an append-only journal of events.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TRANS = {
  proposed: ['queued', 'cancelled'],
  queued: ['running', 'paused', 'blocked', 'cancelled'],
  running: ['queued', 'paused', 'blocked', 'done', 'failed', 'cancelled'],
  paused: ['queued', 'cancelled'],
  blocked: ['queued', 'failed', 'cancelled'],
  failed: ['queued'],
  done: [],
  cancelled: [],
};
const OWNERS = /^creator-|^owner|^you$|^user$/;
const SIDE_EFFECT_TOOLS = new Set(['run_command', 'job', 'write_file', 'edit_file', 'duet_self_update', 'fetch_url', 'artifact']);
const iso = () => new Date().toISOString();

class Objectives {
  constructor({ dir, isOwner = (by) => OWNERS.test(String(by)) }) {
    this.dir = dir; this.isOwner = isOwner;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'objectives.json');
    this.journal = path.join(dir, 'journal.jsonl');
    this.data = { items: [] };
    this.data = require('./jsonstore').loadJson(this.file, { items: [] });
    if (!Array.isArray(this.data?.items)) this.data = { items: [] };
    // Recovery: whatever was running when Duet stopped resumes from its last checkpoint.
    for (const o of this.data.items) {
      if (o.state === 'running') {
        o.state = 'queued';
        o.checkpoints.push({ at: iso(), note: `interrupted (Duet stopped during session ${o.sessions}); resuming from the last checkpoint` });
      }
      // A side-effecting call that had started but not finished when Duet stopped may or may not have happened.
      for (const c of Object.values(o.calls || {})) if (c.state === 'intent') { c.state = 'uncertain'; c.at = iso(); }
    }
    this.save();
  }

  save() { const tmp = `${this.file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1)); fs.renameSync(tmp, this.file); }
  log(ev) { try { fs.appendFileSync(this.journal, JSON.stringify({ at: iso(), ...ev }) + '\n'); } catch { /* journal only */ } try { this.onEvent?.(ev, this.get(ev.id)); } catch { /* listener only */ } }
  get(id) { return this.data.items.find((o) => o.id === id) || null; }
  must(id) { const o = this.get(id); if (!o) throw new Error(`no objective ${id}`); return o; }
  list({ states } = {}) { return this.data.items.filter((o) => !states || states.includes(o.state)); }
  forChat(chatId) { return chatId ? this.data.items.find((o) => o.chatId === chatId && o.state === 'running') || null : null; }

  create({ title, purpose = '', priority = 5, dependsOn = [], budget = {}, success = '', stop = '', milestones = [], by = 'model', approved, maxRetries = 2 } = {}) {
    title = String(title || '').trim().slice(0, 160);
    if (!title) throw new Error('an objective needs a title');
    const o = {
      id: `obj-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, title, purpose: String(purpose).slice(0, 1200),
      priority: Math.max(1, Math.min(10, Number(priority) || 5)), dependsOn: [].concat(dependsOn).filter((d) => this.get(d)),
      budget: { sessions: Math.max(1, Number(budget.sessions) || 20), minutes: Math.max(1, Number(budget.minutes) || 240) },
      success: String(success).slice(0, 600), stop: String(stop).slice(0, 600),
      milestones: [].concat(milestones).map((t) => ({ text: String(t).slice(0, 200), done: false })).slice(0, 30),
      by: String(by), created: iso(), state: (approved ?? this.isOwner(by)) ? 'queued' : 'proposed',
      sessions: 0, minutes: 0, retries: 0, maxRetries: Math.max(0, Number(maxRetries) || 0), checkpoints: [], effects: {}, calls: {}, chatId: null,
    };
    this.data.items.push(o); this.save(); this.log({ id: o.id, event: 'created', by, state: o.state });
    return o;
  }

  transition(id, to, { by = 'duet', why = '' } = {}) {
    const o = this.must(id);
    if (!TRANS[o.state]?.includes(to)) throw new Error(`${o.title}: cannot go from ${o.state} to ${to}`);
    if (o.state === 'running' && o.startedAt) { o.minutes += (Date.now() - o.startedAt) / 60e3; o.startedAt = null; }
    const from = o.state;
    o.state = to;
    if (to === 'blocked') o.blockedWhy = why; else if (to === 'queued') o.blockedWhy = null;
    this.save(); this.log({ id, event: 'state', from, to, by, why });
    return o;
  }
  ownerOnly(by) { if (!this.isOwner(by)) throw new Error('only an owner can do that'); }
  approve(id, by) { this.ownerOnly(by); this.must(id).approvedBy = by; return this.transition(id, 'queued', { by, why: 'approved' }); }
  /** An objective an owner created or approved stays theirs: a model can pause, resume or cancel only its own. */
  mayControl(id, by) { const o = this.must(id); if (!this.isOwner(by) && (this.isOwner(o.by) || o.approvedBy)) throw new Error(`"${o.title}" belongs to an owner; only an owner can pause, resume or cancel it`); }
  pause(id, by) { this.mayControl(id, by); return this.transition(id, 'paused', { by }); }
  resume(id, by) { this.mayControl(id, by); return this.transition(id, 'queued', { by }); }
  cancel(id, by) { this.mayControl(id, by); return this.transition(id, 'cancelled', { by }); }

  /** The runnable objective with the highest priority (oldest first on ties). Dependencies that failed block it. */
  next() {
    const done = (d) => this.get(d)?.state === 'done';
    const dead = (d) => ['failed', 'cancelled'].includes(this.get(d)?.state);
    for (const o of this.list({ states: ['queued'] })) {
      const bad = o.dependsOn.find(dead);
      if (bad) this.transition(o.id, 'blocked', { why: `depends on "${this.get(bad).title}", which ${this.get(bad).state}` });
    }
    return this.list({ states: ['queued'] }).filter((o) => o.dependsOn.every(done))
      .sort((a, b) => b.priority - a.priority || a.created.localeCompare(b.created))[0] || null;
  }

  begin(id, { chatId = null } = {}) {
    const o = this.must(id);
    if (o.sessions >= o.budget.sessions || o.minutes >= o.budget.minutes) {
      if (o.state !== 'blocked') this.transition(id, 'blocked', { why: `budget used up (${o.sessions}/${o.budget.sessions} sessions, ${Math.round(o.minutes)}/${o.budget.minutes} min); an owner can raise it` });
      throw new Error(`${o.title}: budget used up`);
    }
    this.transition(id, 'running');
    o.sessions++; o.startedAt = Date.now(); if (chatId) o.chatId = chatId;
    this.save(); this.log({ id, event: 'session', n: o.sessions });
    return o;
  }
  /** A session ended without done/fail: back in the queue for the next one. */
  endSession(id) { const o = this.must(id); if (o.state === 'running') this.transition(id, 'queued', { why: 'session ended' }); return o; }

  checkpoint(id, { milestone, note = '', data } = {}) {
    const o = this.must(id);
    if (milestone) {
      let ms = o.milestones.find((x) => x.text.toLowerCase() === String(milestone).toLowerCase());
      if (!ms) { ms = { text: String(milestone).slice(0, 200), done: false }; o.milestones.push(ms); }
      ms.done = true; ms.at = iso();
    }
    o.checkpoints.push({ at: iso(), session: o.sessions, milestone: milestone || undefined, note: String(note).slice(0, 1000), data });
    if (o.checkpoints.length > 200) o.checkpoints.splice(0, o.checkpoints.length - 200);
    this.save(); this.log({ id, event: 'checkpoint', milestone, note: String(note).slice(0, 200) });
    return o;
  }

  finish(id, { ok = true, why = '', by = 'model' } = {}) {
    const o = this.must(id);
    const left = o.milestones.filter((x) => !x.done);
    if (ok && left.length && !this.isOwner(by)) throw new Error(`not done yet: ${left.length} milestone(s) open (${left.map((x) => x.text).join('; ').slice(0, 300)}). Checkpoint each one when it is finished, or fail with the reason`);
    o.result = { ok, why: String(why).slice(0, 1000), at: iso() };
    if (o.state === 'done') return o;
    if (ok) return this.transition(id, 'done', { why });
    if (o.state === 'failed') return o;
    if (o.retries < o.maxRetries) { o.retries++; return this.transition(id, 'queued', { why: `retry ${o.retries}/${o.maxRetries}: ${why}` }); }
    return this.transition(id, 'failed', { why });
  }

  /**
   * A side effect at most once per key. Intent is recorded before it runs and the result after; a key left at
   * intent (Duet stopped in between) is uncertain: reconcile() decides, and without one the objective is blocked.
   */
  async effect(id, key, fn, { reconcile } = {}) {
    const o = this.must(id);
    const e = o.effects[key];
    if (e?.state === 'done') return { result: e.result, replayed: true };
    if (e?.state === 'intent') {
      if (!reconcile) {
        if (o.state !== 'blocked') this.transition(id, 'blocked', { why: `side effect "${key}" may or may not have happened (Duet stopped while it ran); check it, then resume` });
        throw new Error(`uncertain side effect ${key}`);
      }
      const r = await reconcile();
      if (r?.done) { o.effects[key] = { state: 'done', result: r.result, at: iso(), reconciled: true }; this.save(); return { result: r.result, reconciled: true }; }
    }
    o.effects[key] = { state: 'intent', at: iso() }; this.save();
    try {
      const result = await fn();
      o.effects[key] = { state: 'done', result, at: iso() }; this.save();
      return { result };
    } catch (err) { o.effects[key] = { state: 'failed', error: String(err.message || err), at: iso() }; this.save(); throw err; }
  }

  /**
   * Tool calls inside an objective's session: a side-effecting call (commands, writes, network, self-update) that
   * already completed in an earlier session of the same objective is replayed from the record instead of run again.
   * Within one session calls run normally (tests may run twice).
   */
  attach(box) {
    const keyOf = (name, args) => crypto.createHash('sha256').update(`${name}\n${JSON.stringify(args)}`).digest('hex').slice(0, 20);
    box.addGuard((name, args, ctx) => {
      const o = this.forChat(ctx.chatId);
      if (!o || !SIDE_EFFECT_TOOLS.has(name)) return { allow: true };
      const key = keyOf(name, args);
      const c = o.calls[key];
      if (c && c.state !== 'intent' && c.state !== 'uncertain' && c.session < o.sessions && c.ok) return { replay: { output: `(already done in session ${c.session} of this objective, so not run again; recorded result:)\n${c.output}`, exitCode: 0 } };
      if (c?.state === 'uncertain' && !c.warned) {
        // Duet stopped while this exact call ran: it may already have happened. Say so once; the next identical call runs.
        c.warned = true; this.save();
        return { replay: { output: `(Duet stopped while this exact ${name} call was running in session ${c.session}, so it may already have happened. Check its effect first, e.g. read the file or look for its output; call it again only if it did not happen.)`, exitCode: 1 } };
      }
      // Intent before the side effect: a crash from here on leaves a record, not a silent repeat.
      o.calls[key] = { tool: name, session: o.sessions, state: 'intent', at: iso() }; this.save();
      return { allow: true };
    });
    box.observers.push(({ name, args, ok, output, ctx }) => {
      const o = this.forChat(ctx?.chatId);
      if (!o || !SIDE_EFFECT_TOOLS.has(name)) return;
      o.calls[keyOf(name, args)] = { tool: name, session: o.sessions, state: 'done', ok, output: String(output || '').slice(0, 2000), at: iso() };
      const keys = Object.keys(o.calls);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete o.calls[k];
      this.save();
    });
    return box;
  }

  /** The prompt for a working session: what it is for, what is done, what is next, how to report. */
  brief(id) {
    const o = this.must(id);
    const done = o.milestones.filter((x) => x.done), left = o.milestones.filter((x) => !x.done);
    const recent = o.checkpoints.slice(-8).map((c) => `- ${c.at.slice(0, 16).replace('T', ' ')}${c.milestone ? ` [${c.milestone}]` : ''} ${c.note}`).join('\n');
    return [
      `[Objective ${o.id}] ${o.title} (priority ${o.priority}, session ${o.sessions + (o.state === 'running' ? 0 : 1)} of at most ${o.budget.sessions})`,
      o.purpose && `Purpose: ${o.purpose}`,
      o.success && `Done when: ${o.success}`,
      o.stop && `Stop if: ${o.stop}`,
      o.milestones.length && `Milestones: ${done.length}/${o.milestones.length} done.\n${o.milestones.map((x) => `${x.done ? '[x]' : '[ ]'} ${x.text}${x.done ? ' (done)' : ''}`).join('\n')}`,
      recent && `Progress so far:\n${recent}`,
      Object.values(o.calls || {}).some((c) => c.state === 'uncertain') && `Uncertain (Duet stopped while these ran; check before redoing): ${Object.values(o.calls).filter((c) => c.state === 'uncertain').map((c) => `${c.tool} (session ${c.session})`).join(', ')}`,
      left.length ? `Work on the next milestone: ${left[0].text}.` : 'Finish and verify the objective.',
      'Report with the objective tool: checkpoint after each real step (milestone when one is finished), done when the success criteria are verified, fail if it cannot be done (say why). Side effects already done in earlier sessions are replayed, not repeated.',
    ].filter(Boolean).join('\n\n');
  }

  /** The model's tool. Inside a session the objective is found from the chat. */
  provider({ canStart = () => true } = {}) {
    const self = this;
    const def = {
      name: 'objective',
      description: 'Long-running objectives that survive restarts and continue in the background while Duet is idle. create: a new objective (title, purpose, milestones, success, priority 1-10). list / status. Inside an objective session: checkpoint (note, milestone), done (note), fail (note). pause / resume / cancel by id.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['create', 'list', 'status', 'checkpoint', 'done', 'fail', 'pause', 'resume', 'cancel'] },
        id: { type: 'string' }, title: { type: 'string' }, purpose: { type: 'string' }, success: { type: 'string' },
        milestones: { type: 'array', items: { type: 'string' } }, priority: { type: 'integer' }, depends_on: { type: 'array', items: { type: 'string' } },
        milestone: { type: 'string' }, note: { type: 'string' },
      }, required: ['action'] },
    };
    const line = (o) => `${o.id} [${o.state}] p${o.priority} ${o.title} (${o.milestones.filter((x) => x.done).length}/${o.milestones.length} milestones, ${o.sessions} sessions)${o.blockedWhy ? ` — ${o.blockedWhy}` : ''}`;
    return {
      id: 'objectives',
      defs: () => [def],
      run(name, a, ctx = {}) {
        const cur = () => (a.id ? self.must(a.id) : self.forChat(ctx.chatId)) || (() => { throw new Error('no objective here: give its id'); })();
        switch (a.action) {
          case 'create': { const o = self.create({ title: a.title, purpose: a.purpose, success: a.success, milestones: a.milestones || [], priority: a.priority, dependsOn: a.depends_on || [], by: ctx.agentName || 'model', approved: canStart() }); return { output: `Objective created: ${line(o)}${o.state === 'proposed' ? '. It waits for an owner to approve it.' : '. It runs in the background while Duet is idle.'}` }; }
          case 'list': return { output: self.list().map(line).join('\n') || 'No objectives.' };
          case 'status': return { output: self.brief(cur().id) };
          case 'checkpoint': { const o = self.checkpoint(cur().id, { milestone: a.milestone, note: a.note }); return { output: `Checkpoint saved: ${line(o)}` }; }
          case 'done': { let o; try { o = self.finish(cur().id, { ok: true, why: a.note, by: ctx.agentName || 'model' }); } catch (e) { return { output: e.message, exitCode: 1 }; } return { output: `Objective done: ${line(o)}` }; }
          case 'fail': { const o = self.finish(cur().id, { ok: false, why: a.note, by: ctx.agentName || 'model' }); return { output: `Recorded: ${line(o)}` }; }
          case 'pause': case 'resume': case 'cancel': { try { return { output: line(self[a.action](cur().id, ctx.agentName || 'model')) }; } catch (e) { return { output: e.message, exitCode: 1 }; } }
          default: return { output: `unknown action ${a.action}`, exitCode: -1 };
        }
      },
    };
  }
}

module.exports = { Objectives, TRANS };
