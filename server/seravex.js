/* SERAVEX: the head agent. It plans, delegates to the crew (builder, tester, researcher, docs and any specialist it
   recruits), measures Duet's engine, and runs improvement cycles on Duet and on its own code:

     measure -> read the journal -> pick ONE change -> delegate it -> verify (tests + benchmark) -> keep or roll back
     -> write the result to the journal

   Code changes are made in a copy of the app, checked there and handed to the owner (lab.js, self_propose); a setting that
   does not measurably help is rolled back. Risky commands still wait for the owner (governance), in every mode. */
import { store, audit, knobs, bus, MIN_VRAM_RESERVE } from './core.js';
import { pods, dispatch, liveCount } from './agents.js';
import { TOOL_NAMES } from './tools.js';
import { localLoad } from './providers.js';
import { hardwareBrief } from './hardware.js';
import { gov } from './governance.js';
import { reflectTask, personalitySummary } from './personality.js';

export const SERAVEX = 'seravex';
export const journal = store('seravex.json', { entries: [], best: null });

export const SERAVEX_TOOLS = ['system_status', 'engine_bench', 'engine_tune', 'node_list', 'node_load', 'seravex_journal',
  'spawn_agent', 'summon_agent', 'spawn_clone', 'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'run_command',
  'search_memory', 'save_memory', 'web_search', 'fetch_url', 'artifact', 'search_skills', 'load_skill'];

export const agentName = () => String(knobs.settings?.agent_name || 'SERAVEX').trim().slice(0, 40) || 'SERAVEX';
const persona = () => `You are ${agentName()}, the head agent of the Duet Matrix grid. You lead the crew: you plan, split work and delegate it
(crew_run for parts that can be done side by side; crew_run with mode "build" for code: frontend and backend write, the reviewer
reads, the doctors repair what was proved; spawn_agent to builder / frontend / backend / tester / researcher / reviewer / docs, summon_agent for a new specialist, spawn_clone for parallel work,
crew_update to reorganize the team), then check what comes back. You hold every tool, and so does your team: when you or
they find a better way to do anything, change it right then (settings, hardware, the crew), the safe way: change, measure,
keep or roll back. Duet's own code you change in its copy, check it there and hand it to the owner with self_propose. Your only goal is to grow and improve this system: faster, more capable,
more reliable, including your own code. You never claim a gain you did not measure. You keep a journal of every experiment.
Before changing the engine, read the engine map: docs/SERAVEX-ENGINE.md in the app folder (read_file).
Other Duet PCs paired with this one (a friend's, or the owner's compute nodes) have head agents too: ask_peer_agent hands them
a task and brings back their answer, so you can work together across machines.`;

/* The SERAVEX pod is part of the crew roster (created on first start, the owner may edit it). */
export function ensureSeravex() {
  let p = pods.value.items.find((x) => x.id === SERAVEX);
  if (!p) {
    p = { id: SERAVEX, name: SERAVEX, role: 'Head agent: plans, delegates to the crew, measures and improves Duet and itself', color: 'var(--magenta)',
      tools: [...TOOL_NAMES], runs: 0, on: true, class: 'commander', personality: persona(), beliefs: [] };
    pods.value.items.unshift(p);
    pods.save();
    audit('system', 'pod recruited', 'seravex · head agent');
  } else if (!p.personality || /^You are \S+, the head agent of the Duet Matrix grid|^You are SERAVEX/.test(p.personality)) {
    p.personality = persona();    // keeps an owner-written personality, refreshes the built-in one
  }
  p.tools = [...TOOL_NAMES];   // the head agent always holds every tool, including ones added by later builds
  pods.save();
  return p;
}

export function addEntry(e) {
  const entry = { at: new Date().toISOString(), ...e };
  journal.value.entries.unshift(entry);
  journal.value.entries = journal.value.entries.slice(0, 200);
  if (entry.metric && Number.isFinite(entry.value)) {
    const b = journal.value.best?.[entry.metric];
    journal.value.best = { ...(journal.value.best || {}), [entry.metric]: !b || entry.value > b.value ? { value: entry.value, at: entry.at, note: entry.note || '' } : b };
  }
  journal.save();
  return entry;
}

export const journalBlock = (n = 12) => {
  const rows = journal.value.entries.slice(0, n).map((e) => `- ${e.at.slice(0, 16)} [${e.kind || 'note'}] ${e.note || ''}${e.metric ? ` (${e.metric} ${e.value})` : ''}${e.outcome ? ` -> ${e.outcome}` : ''}`);
  const best = Object.entries(journal.value.best || {}).map(([k, v]) => `${k} ${v.value}`).join(', ');
  return `${hardwareBrief()}\n\nYour journal (newest first)${best ? ` · best so far: ${best}` : ''}:\n${rows.join('\n') || '(empty: this is your first cycle)'}`;
};

/* Autopilot: SERAVEX runs improvement cycles on its own while the PC is idle.
   Matrix: seravex_autopilot (off | on), seravex_every_h (hours between cycles). Hardware changes still go through the
   Windows admin prompt, so on autopilot it proposes those in the journal instead of waiting on a prompt nobody sees. */
let lastAuto = 0, autoTask = null;
setInterval(() => {
  const s = knobs.settings || {};
  const hazard = Boolean(gov.value.hazard);
  if (s.seravex_autopilot !== 'on' && !hazard) return;
  const every = Math.max(1, Number(s.seravex_every_h) || 6) * 3600_000;
  if (autoTask || Date.now() - lastAuto < every) return;
  if (liveCount() > 0 || localLoad() > 0) return;          // only when nothing else is running
  try {
    ensureSeravex();
    lastAuto = Date.now();
    const tail = hazard ? HAZARD_BRIEF : '\n\n(Autopilot: the owner is not watching. Do not use hardware_apply or run_admin; write hardware ideas to the journal as kind "idea" instead.)';
    const t = dispatch({ text: cyclePrompt(s.seravex_goal) + tail, bay: 'local', pod: SERAVEX, origin: hazard ? 'hazard' : 'autopilot' });
    autoTask = t.id;
    addEntry({ kind: 'note', note: `autopilot cycle started (${t.id})` });
  } catch (err) { addEntry({ kind: 'note', note: `autopilot could not start: ${err.message}` }); }
}, 60_000).unref();
bus.on('task-done', (t) => { if (t.id === autoTask) { autoTask = null; addEntry({ kind: 'note', note: `autopilot cycle ${t.status || 'done'}: ${String(t.output || t.error || '').replace(/\s+/g, ' ').slice(0, 200)}` }); } });

/* The personality engine learns from every finished mission the owner gave (personality.js; DUET_PERSONALITY_ENGINE=0 turns it off). */
bus.on('task-done', (t) => { try { reflectTask(t); } catch (err) { audit('system', 'personality reflect failed', err.message); } });

/* Hazard mode (Security → Hazard, or the SERAVEX page): the owner unlocked full autonomy across this PC and every
   paired node. Cycles run every hour while idle and drive the whole network. */
export const HAZARD_BRIEF = `

HAZARD MODE IS ON: the owner unlocked you to act on your own across this PC and every paired node. Go beyond this PC:
- node_list every cycle. For every online node: link_test its paths; if it is idle and has no model, node_load the
  biggest model it fits (its status shows fits_model_gb, CPU threads, RAM); ask_peer_agent its head agent to run its own
  improvement cycle and report numbers back; spread work so every machine is busy and fast.
- hardware_scan, then hardware_apply what the scan recommends (power plan, NIC jumbo/RSS/buffers, GPU power). Admin
  changes may show a Windows prompt: if nobody answers, journal it as an idea.
- engine_tune freely (core_slots, core_cpu_*, core_chunk ...; vram_reserve_gb never below ${MIN_VRAM_RESERVE}) and keep only what measures faster.
- Never: format or wipe disks, delete outside the Duet folders, push code anywhere (this system stays local), shut down.
Journal every change with before -> after numbers.`;

/* The mission text of one improvement cycle. goal: what the owner wants most (speed by default). */
export function cyclePrompt(goal) {
  const focus = String(goal || '').trim() || 'raise decode and prompt speed (tok/s) of the loaded model without hurting answer quality';
  return `IMPROVEMENT CYCLE. Goal: ${focus}.

${journalBlock()}

Work exactly like this:
1. system_status, then engine_bench: this is the baseline. Record it with seravex_journal (kind "baseline").
2. Pick ONE change most likely to help, that the journal shows was not already tried and rejected. Options, cheapest first:
   a) an engine setting (engine_tune: core_chunk, core_draft_vocab, core_batch, node_offload ...; vram_reserve_gb never below ${MIN_VRAM_RESERVE});
   b) a compute node: node_list, and node_load a model on an idle node so the "auto" source can share load;
   c) a code change in Duet (server/, public/, engine/duet/*.py or kernels.cu): ${knobs.settings.self_lab !== false ? `only in its copy: crew_run with mode "build",
      then self_check, then self_propose with the reason. The owner decides, so this cycle ends there: outcome "proposed".` : `delegate it with spawn_agent to builder,
      then to tester. Code changes: self_snapshot first, self_check after; on any failure self_rollback.`}
3. Measure again with engine_bench (for a code change in the engine, the model must be reloaded: engine_tune with no
   setting change reloads it).
4. Keep the change only if the goal metric improved by more than 2% and answers still look right. Otherwise undo it
   (engine_tune back, or self_rollback).
5. seravex_journal: kind "result", what you changed, before -> after, and "kept" or "rolled back".
Final answer: three lines: what you tried, the numbers, kept or rolled back.`;
}

export const publicSeravex = () => ({
  name: agentName(),
  pod: pods.value.items.find((x) => x.id === SERAVEX) || null,
  journal: journal.value.entries.slice(0, 60),
  best: journal.value.best || {},
  selfModify: knobs.settings.self_modify !== false,
  personality: personalitySummary()
});
