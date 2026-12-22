/* Station → Schedules. Each schedule runs a task (or an evolution trial) at
   its time and delivers the result to local / Telegram / Discord. */
import { randomUUID } from 'node:crypto';
import { composeRecipe } from './skills.js';
import { store, audit } from './core.js';
import { dispatch, waitTask, log } from './agents.js';
import { runExperiment } from './evolution.js';
import { deliver } from './integrations.js';

const DEFAULTS = [
  { id: 's1', name: 'Morning briefing', kind: 'weekdays', time: '09:00', every: 0, to: 'telegram', bay: 'local', action: 'task', task: 'Write a short morning briefing for the owner: what the crew did since yesterday (use search_memory and list the workspace artifacts folder), and anything that needs attention today.', active: true },
  { id: 's2', name: 'Nightly self-review', kind: 'daily', time: '02:00', every: 0, to: 'local', bay: 'local', action: 'evolve', task: 'Run one evolution trial.', active: true },
  { id: 's3', name: 'Repo watch', kind: 'every', time: '', every: 120, to: 'discord', bay: 'local', action: 'task', task: 'Check the git repositories in the workspace folder for new commits or uncommitted changes (git status / git log -5) and report anything new in a few lines.', active: false }
];

export const schedules = store('schedules.json', { items: DEFAULTS });
for (const s of schedules.value.items) s.running = false;

export function describe(s) {
  if (s.kind === 'every') return `every ${s.every >= 60 && s.every % 60 === 0 ? `${s.every / 60}h` : `${s.every}m`}`;
  return `${s.kind === 'weekdays' ? 'weekdays' : 'daily'} · ${s.time}`;
}

/* Next run time in ms, or null. */
export function nextRun(s, from = new Date()) {
  if (!s.active) return null;
  if (s.kind === 'every') {
    const last = s.lastRun ? new Date(s.lastRun).getTime() : 0;
    return Math.max(from.getTime() + 1000, last + Math.max(5, s.every) * 60_000);
  }
  const [hh, mm] = String(s.time || '09:00').split(':').map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(hh || 0, mm || 0);
  for (let i = 0; i < 8; i++) {
    if (d.getTime() > from.getTime() && (s.kind !== 'weekdays' || (d.getDay() >= 1 && d.getDay() <= 5))) return d.getTime();
    d.setDate(d.getDate() + 1);
  }
  return null;
}

export async function runSchedule(s, origin = 'schedule') {
  if (s.running) return;
  s.running = true;
  s.lastRun = new Date().toISOString();
  schedules.save();
  log('schedule', `${s.name} · started`, 'ye');
  try {
    let text;
    if (s.action === 'evolve') {
      const e = await runExperiment({ origin: `schedule:${s.name}` });
      text = `${e.name}: ${e.before} → ${e.after} (${e.status})`;
    } else {
      const rc = s.recipe ? composeRecipe(s.recipe) : null;
      const t = dispatch({ text: rc ? rc.text : s.task, bay: rc?.recipe.bay || s.bay || 'local', pod: rc?.recipe.pod || undefined, origin: `schedule:${s.name}` });
      const done = await waitTask(t.id);
      text = done.status === 'done' ? done.output : `${done.status}: ${done.error || done.output || ''}`;
    }
    s.lastResult = String(text).slice(0, 2000);
    s.lastStatus = 'ok';
    const via = await deliver(s.to, text, s.name);
    log('schedule', `${s.name} · delivered ${via}`, 'gr');
  } catch (err) {
    s.lastStatus = 'error';
    s.lastResult = err.message;
    log('schedule', `${s.name} · ${err.message}`, 're');
  } finally {
    s.running = false;
    schedules.save();
  }
}

let timer = null;
export function startScheduler() {
  if (timer) return;
  const tick = () => {
    const now = Date.now();
    for (const s of schedules.value.items) {
      if (!s.active || s.running || schedules.value.enabled === false) continue;
      // due when the next run computed from the last tick has passed
      const due = s.dueAt ?? (s.dueAt = nextRun(s, new Date(now - 1000)));
      if (due && now >= due) {
        s.dueAt = null;
        runSchedule(s).finally(() => { s.dueAt = nextRun(s); });
      }
    }
  };
  for (const s of schedules.value.items) s.dueAt = nextRun(s);
  timer = setInterval(tick, 20_000);
  timer.unref();
}

export function publicSchedules() {
  return schedules.value.items.map(({ dueAt, ...s }) => ({ ...s, when: describe(s), next: nextRun(s) }));
}

export function saveSchedule(patch) {
  let s = schedules.value.items.find((x) => x.id === patch.id);
  if (!s) {
    s = { id: 's_' + randomUUID().slice(0, 6), name: 'New schedule', kind: 'daily', time: '09:00', every: 60, to: 'local', bay: 'local', action: 'task', task: '', active: false };
    schedules.value.items.push(s);
  }
  for (const k of ['name', 'task', 'bay', 'to', 'action', 'kind', 'time', 'recipe']) if (patch[k] !== undefined) s[k] = String(patch[k]);
  if (patch.every !== undefined) s.every = Math.max(5, Number(patch.every) || 60);
  if (patch.active !== undefined) s.active = Boolean(patch.active);
  if (!['daily', 'weekdays', 'every'].includes(s.kind)) s.kind = 'daily';
  if (!['local', 'telegram', 'discord'].includes(s.to)) s.to = 'local';
  if (s.time && !/^\d{1,2}:\d{2}$/.test(s.time)) throw new Error('time must look like 09:00');
  s.dueAt = nextRun(s);
  schedules.save();
  audit('owner', 'schedule', `${s.name} · ${describe(s)} · ${s.active ? 'armed' : 'paused'}`);
  return s;
}

export function deleteSchedule(id) {
  schedules.value.items = schedules.value.items.filter((s) => s.id !== id);
  schedules.save();
}
