'use strict';
/**
 * Plans: a checklist per chat that the model writes before a big job and ticks off as it builds. Kept in
 * brain\plans\<chat>.json, so it survives trimmed tool output, compaction, a Duet restart and the next message.
 * A Toolbox provider (tool "plan"); render(key) gives the open plan for the local model's next message.
 */
const fs = require('fs');
const path = require('path');

const MARK = { todo: '[ ]', doing: '[~]', done: '[x]', blocked: '[!]', skipped: '[-]' };

class Plans {
  constructor({ dir }) { this.dir = dir; }
  file(key) { return path.join(this.dir, `${String(key || 'default').replace(/[^\w.-]/g, '_')}.json`); }
  get(key) { try { return JSON.parse(fs.readFileSync(this.file(key), 'utf8')); } catch { return null; } }
  put(key, p) {
    fs.mkdirSync(this.dir, { recursive: true });
    p.updated = new Date().toISOString();
    const f = this.file(key);
    fs.writeFileSync(f + '.tmp', JSON.stringify(p, null, 1)); fs.renameSync(f + '.tmp', f);
    return p;
  }
  /** "[Plan] title" + numbered checklist; '' when there is none. Starts with [Plan] so trimming leaves it alone. */
  render(key, { openOnly = false } = {}) {
    const p = this.get(key);
    if (!p || !p.steps?.length) return '';
    const left = p.steps.filter((s) => s.status !== 'done' && s.status !== 'skipped').length;
    if (openOnly && !left) return '';
    return `[Plan] ${p.title || 'Plan'} (${p.steps.length - left}/${p.steps.length} done)\n` +
      p.steps.map((s, i) => `${i + 1}. ${MARK[s.status] || '[ ]'} ${s.text}${s.note ? ` — ${s.note}` : ''}`).join('\n') +
      (p.notes ? `\nNotes: ${p.notes}` : '');
  }
  run(key, a) {
    const act = a.action || 'show';
    const steps = (x) => (Array.isArray(x) ? x : String(x || '').split(/\r?\n/)).map((t) => String(t).replace(/^\s*(\d+[.)]|[-*]|\[.\])\s*/, '').trim()).filter(Boolean).map((text) => ({ text, status: 'todo' }));
    let p = this.get(key);
    if (act === 'set') {
      const s = steps(a.steps);
      if (!s.length) return { output: 'set needs steps (a list of what you will do, in order).', exitCode: -1 };
      p = this.put(key, { title: String(a.title || 'Plan').slice(0, 200), steps: s, notes: a.notes ? String(a.notes) : '', created: new Date().toISOString() });
    } else if (act === 'show') {
      if (!p) return { output: 'No plan for this chat yet. Use plan set.' };
    } else {
      if (!p) return { output: 'No plan for this chat yet. Use plan set first.', exitCode: -1 };
      if (act === 'add') { p.steps.push(...steps(a.steps)); }
      else if (act === 'update') {
        const i = Number(a.step) - 1;
        if (!p.steps[i]) return { output: `No step ${a.step}; the plan has ${p.steps.length}.`, exitCode: -1 };
        if (a.status) p.steps[i].status = MARK[a.status] ? a.status : 'todo';
        if (a.note !== undefined) p.steps[i].note = String(a.note).slice(0, 400);
        if (a.text) p.steps[i].text = String(a.text);
      } else if (act === 'clear') { try { fs.unlinkSync(this.file(key)); } catch { /* none */ } return { output: 'Plan cleared.' }; }
      else return { output: `Unknown action ${act}: use set, show, update, add or clear.`, exitCode: -1 };
      if (a.notes !== undefined && act !== 'update') p.notes = String(a.notes);
      p = this.put(key, p);
    }
    return { output: this.render(key) };
  }
  provider() {
    return { id: 'plan', defs: () => [PLAN_DEF], run: (_n, a, ctx = {}) => this.run(ctx.chatId || 'default', a) };
  }
}

const PLAN_DEF = {
  name: 'plan',
  description: 'Your working plan for this chat: a checklist kept outside the conversation, so it survives long builds. ' +
    'Before any job bigger than a quick answer: inspect what exists, then plan set with the steps in order. ' +
    'As you work: plan update (step, status doing/done/blocked/skipped, note), plan add for steps you discover. Every result shows the whole plan.',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['set', 'show', 'update', 'add', 'clear'] },
    title: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' }, description: 'set/add: the steps, in order' },
    step: { type: 'number', description: 'update: step number (1-based)' },
    status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked', 'skipped'] },
    note: { type: 'string', description: 'update: what happened (result, file, error)' },
    text: { type: 'string', description: 'update: reword the step' },
    notes: { type: 'string', description: 'set: decisions and constraints to keep in mind' },
  }, required: ['action'] },
};

module.exports = { Plans, PLAN_DEF };
