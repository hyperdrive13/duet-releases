/* Daily report (owner spec §9.8, §18 "daily reports accurately distinguish completed, tested, blocked and planned
   work"). Built by code from the records themselves (tasks, schedules, journal, Overseer, evaluator, approvals,
   usage), never from what an agent says about its own work, so it cannot overstate. */
import { tasks } from './agents.js';
import { publicSchedules } from './scheduler.js';
import { journal } from './seravex.js';
import { publicOverseer } from './overseer.js';
import { publicEval } from './evaluator.js';
import { listApprovals } from './governance.js';
import { usageToday } from './core.js';

const day = (iso) => String(iso || '').slice(0, 10);

export function dailyReport(date = new Date().toISOString().slice(0, 10)) {
  const all = tasks(1000).filter((t) => day(t.createdAt) === date || (t.status === 'running'));
  const pick = (t) => ({ id: t.id, what: String(t.text || '').slice(0, 140), by: t.pod || t.bay, origin: t.origin, at: t.createdAt, tools: t.toolCalls || 0, ...(t.error ? { error: String(t.error).slice(0, 200) } : {}) });
  // "tested" = a finished task whose run shows a test or check actually executed (tool log), not a claim in its answer
  const tested = (t) => (t.steps || []).some((s) => /\b(npm test|node test|pytest|self_check|run-tests|\.test\.)/i.test(JSON.stringify(s)));
  const ov = publicOverseer();
  const held = new Set(ov.held.map((h) => h.task).filter(Boolean));
  const done = all.filter((t) => t.status === 'done');
  const rep = {
    date,
    completed: done.filter((t) => !tested(t)).map(pick),
    tested: done.filter(tested).map(pick),
    unfinished: all.filter((t) => t.status === 'unfinished').map((t) => ({ ...pick(t), why: t.unfinished || '' })),
    failed: all.filter((t) => t.status === 'failed').map(pick),
    blocked: [
      ...all.filter((t) => held.has(t.id) || t.status === 'stopped').map((t) => ({ ...pick(t), why: held.has(t.id) ? 'held by the Overseer' : 'stopped' })),
      ...listApprovals().map((a) => ({ id: a.id, what: `${a.tool} · ${String(a.detail || '').slice(0, 120)}`, by: a.actor, why: 'waiting for owner approval' }))
    ],
    running: all.filter((t) => t.status === 'running').map(pick),
    planned: publicSchedules().filter((s) => s.active && s.next && new Date(s.next).getTime() - Date.now() < 864e5)
      .map((s) => ({ id: s.id, what: `${s.name} · ${String(s.task || '').slice(0, 100)}`, next: new Date(s.next).toISOString(), when: s.when })),
    incidents: ov.incidents.filter((i) => day(i.at) === date).map(({ evidence, hash, ...i }) => i),
    evaluation: (() => { const l = publicEval().latest; return l && day(l.at) === date ? { score: l.score, level: l.level, blockers: l.blockers, model: l.model } : null; })(),
    journal: (journal.value.entries || []).filter((e) => day(e.at) === date).slice(0, 30).map((e) => ({ kind: e.kind, note: String(e.note || e.summary || '').slice(0, 200), at: e.at })),
    usage: usageToday()
  };
  rep.summary = `${date}: ${rep.completed.length + rep.tested.length} completed (${rep.tested.length} with tests run), ${rep.unfinished.length} not finished, ${rep.failed.length} failed, ${rep.blocked.length} blocked, ${rep.running.length} running, ${rep.planned.length} planned; ${rep.incidents.length} Overseer incidents${rep.evaluation ? `; blind evaluation ${Math.round(rep.evaluation.score * 100)}%${rep.evaluation.blockers.length ? ' BLOCKED' : ''}` : ''}.`;
  return rep;
}
