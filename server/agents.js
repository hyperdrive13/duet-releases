/* Station: the crew. Tasks run as tool-using agents on a bay's model; pods
   are named sub-agents with a role and a tool set; the harness log is the
   live record of what they do. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { store, audit, bus, nowClock, readJson, WORKSPACE, knobs } from './core.js';
import { conversation, bays, overBudget, bayReady, asCrew, asChat, looseJSON } from './providers.js';
import { toolList, runTool, TOOL_NAMES } from './tools.js';
import { profileOf, SANDBOX_TOOLS } from './sandbox.js';
import { gov } from './governance.js';
import { moreAgents } from './overseer.js';
import { isLocalSource, graphNode, graphLink } from './memory.js';
import * as MEM from './memory.js';
import { rulesBlock } from './evolution.js';
import { knowledgeBlock } from './skills.js';
import { selfBrief } from './self.js';
import { journalBlock } from './seravex.js';
import { personalityBlock } from './personality.js';
import { helpers, helpersBrief, askPremium } from './premium.js';
import { methodsBlock } from './exam.js';
import { foreign, FOREIGN_RULE } from './foreign.js';
import { fitResult, planText, sameError, onlyLooks, changesOf, textBefore, plainPath } from './workcare.js';
import { checkCode, checksReady } from './checks.js';
import { tether, untether, requestWorked, tetherBlock, goalFrom, whyFrom } from './tethers.js';

const DEFAULT_PODS = [
  { id: 'builder', name: 'builder', role: 'Writes the code', color: 'var(--green)', tools: ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'artifact'], runs: 0, on: true },
  { id: 'researcher', name: 'researcher', role: 'Finds docs and examples; every claim carries its source', color: 'var(--cyan)', tools: ['research', 'web_search', 'fetch_url', 'read_file', 'search_memory', 'library_search', 'library_read'], runs: 0, on: true },
  { id: 'tester', name: 'tester', role: 'Writes and runs tests', color: 'var(--magenta)', tools: ['run_command', 'read_file', 'write_file', 'list_dir'], runs: 0, on: true },
  { id: 'docs', name: 'docs', role: 'Writes the manual', color: 'var(--yellow)', tools: ['read_file', 'write_file', 'list_dir', 'artifact'], runs: 0, on: true },
  { id: 'frontend', name: 'frontend', role: 'Front-end coder: pages, styles and everything a user sees and touches', color: 'var(--cyan)', tools: ['project_map', 'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'run_command', 'artifact'], runs: 0, on: true },
  { id: 'backend', name: 'backend', role: 'Back-end coder: servers, data, scripts and their tests', color: 'var(--green)', tools: ['project_map', 'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'run_command'], runs: 0, on: true },
  // reads: only tools that read, whatever else is set · proof: starts only for something a review or a failed check proved
  { id: 'reviewer', name: 'reviewer', role: 'Reviewer: reads the work of the others and says what is wrong, changes nothing', color: 'var(--violet)', tools: ['project_map', 'read_file', 'list_dir', 'search_files'], runs: 0, on: true, reads: true },
  { id: 'frontend-doctor', name: 'frontend-doctor', role: 'Front-end doctor: repairs what was proved to be broken in pages and styles, nothing else', color: 'var(--pink)', tools: ['read_file', 'edit_file', 'write_file', 'list_dir', 'search_files', 'run_command'], runs: 0, on: true, proof: true },
  { id: 'backend-doctor', name: 'backend-doctor', role: 'Back-end doctor: repairs what was proved to be broken in servers, data and scripts, nothing else', color: 'var(--red)', tools: ['read_file', 'edit_file', 'write_file', 'list_dir', 'search_files', 'run_command'], runs: 0, on: true, proof: true }
];

export const pods = store('pods.json', { items: DEFAULT_PODS, known: DEFAULT_PODS.map((p) => p.id) });
// a crew from before gets the roles that are new to it once: what the owner deleted later stays deleted, a pod of that name stays as it is
{
  const old = JSON.stringify(pods.value.items), had = fs.existsSync(pods.file) && !readJson(pods.file, {}).known ? ['builder', 'researcher', 'tester', 'docs'] : pods.value.known;
  for (const d of DEFAULT_PODS) if (!had.includes(d.id) && !pods.value.items.some((p) => p.id === d.id || p.name === d.name)) pods.value.items.push(structuredClone(d));
  for (const p of pods.value.items) if (p.role === 'Finds docs and examples') p.role = DEFAULT_PODS[1].role;
  if (JSON.stringify(pods.value.items) !== old) { pods.value.known = DEFAULT_PODS.map((d) => d.id); pods.save(); }
}
const CLASS = { builder: 'engineer', researcher: 'researcher', tester: 'analyst', docs: 'writer', frontend: 'engineer', backend: 'engineer', reviewer: 'analyst', 'frontend-doctor': 'surgeon', 'backend-doctor': 'surgeon' };
// nobody is at work yet: a number a crash or a restart left behind would keep its place taken for good
for (const p of pods.value.items) { p.working = 0; p.class ||= CLASS[p.id] || 'specialist'; p.beliefs ||= []; p.personality ||= ''; }
const tasksStore = store('tasks.json', { items: [] });
const logStore = store('harness-log.json', { items: [] });
let logDirty = false, tasksDirty = false;
setInterval(() => {
  if (logDirty) { logDirty = false; logStore.save(); }
  if (tasksDirty) { tasksDirty = false; tasksStore.value.items = tasksStore.value.items.filter((t, i) => i < 100 || running.has(t.id)); tasksStore.save(); }
}, 2000).unref();

// tasks that were running when the app closed cannot resume
for (const t of tasksStore.value.items) if (t.status === 'running' || t.status === 'queued') { t.status = 'stopped'; t.error = 'the app was closed while this ran'; }

const running = new Map(); // task id -> AbortController

export function log(who, msg, cls = 'cy') {
  const row = { t: nowClock(), at: Date.now(), cls, who: String(who), msg: String(msg).slice(0, 300) };
  logStore.value.items.unshift(row);
  logStore.value.items = logStore.value.items.slice(0, 300);
  logDirty = true;
  bus.emit('log', row);
}
export const harnessLog = (n = 80) => logStore.value.items.slice(0, n);

bus.on('audit', (e) => { if (/^(approved|denied|grant|governance|emergency|crew)/.test(e.action)) log('governance', `${e.action}${e.detail ? ' · ' + e.detail : ''}`, 'gr'); });

const BASE_SYSTEM = `You are an agent in Duet Matrix, a local AI workbench on the owner's ${process.platform === 'win32' ? 'Windows' : 'Linux'} PC.
Work the task through to a finished result using your tools. The default folder is the workspace: ${WORKSPACE}
When you build something the owner will want to keep (an app, page, script or report), save it with the artifact tool.
Keep the final answer short: what you did, where it is, and anything that still needs the owner.
${FOREIGN_RULE}`;

/* What a role may and may not do, said once in its instructions (the code holds them to it as well). */
const ROLE = {
  reviewer: 'You only read. Judge the files, not the reports about them. Say what is really wrong and what happens because of it, with the line it is in; taste is no finding. When nothing is wrong, say so.',
  doctor: 'You repair exactly what was proved to you and nothing else: find the cause, make the smallest change that removes it, check that it is gone. No clean-up, no improvements. When a finding turns out to be wrong, leave the code alone and say so.'
};
const sourceOf = (pod) => (pod?.bay ? sourceForBay(pod.bay) : 'main');
function systemFor(pod, task, privateMem) {
  return [
    BASE_SYSTEM,
    pod ? `Your role: ${pod.name} — ${pod.role}.${pod.class ? ` Class: ${pod.class}.` : ''}` : '',
    pod?.reads ? ROLE.reviewer : pod?.proof ? ROLE.doctor : '',
    pod?.personality ? `Personality: ${pod.personality}` : '',
    pod?.id === 'seravex' ? personalityBlock({ displayName: pod.name }) : '',      // who he is (fixed) and how he has grown (personality.js)
    pod?.beliefs?.some((b) => b.status === 'accepted') ? `What you know about your commander (accepted beliefs):\n${pod.beliefs.filter((b) => b.status === 'accepted').map((b) => `- ${b.text}`).join('\n')}` : '',
    rulesBlock(),
    privateMem ? '' : helpersBrief(),
    knobs.settings.self_modify === false ? '' : selfBrief()
  ].filter(Boolean).join('\n\n');
}
/* What changes from task to task (journal, the skills and memories for this request) rides on the task message, so
   the system prompt stays identical: the engine keeps its state after it and every task starts from there. */
/* `task` is what retrieval searches: for a chat message, the owner's own words (the chat wrapper talks about tools,
   crew and skills, and searching it matched the same unrelated playbooks for every message). The engine journal
   comes along only when the request is about the engine, speed or the system. */
const HARD = /(```|\b(code|function|script|program|bug|stack trace|traceback|debug|refactor|algorithm|prove|proof|calculate|solve|equation|integral|derivative|math|plan|roadmap|design|architecture|step by step|optimi[sz]e|strategy)\b)|[\s\S]{600,}/i;
const SYSTEMY = /\b(engine|speed|faster|slow|tok\/s|tokens? per|bench|tun(e|ing)|vram|gpu|cpu|ram|model|load|experts?|optimi[sz]|improve|journal|setting|latency|prefill|decode|crash|error|log)\b/i;
/* Memory helps a task, it does not decide whether there is one: trouble in the database is said in the log and the agent works without it. */
function fromMemory(look) {
  try { return look(); } catch (err) { MEM.forgetRecall(); log('memory', `not available for this task: ${err.message}`, 're'); return ''; }
}
function contextFor(pod, task, privateMem, chat = false) {
  return [
    pod?.id === 'seravex' && (!chat || SYSTEMY.test(task)) ? journalBlock() : '',
    methodsBlock(task),
    knobs.settings.skills_auto === false ? '' : knowledgeBlock(task,pod?.tools?.length ? [...pod.tools, 'spawn_agent', 'search_memory', 'save_memory'] : TOOL_NAMES, { inject: Number(knobs.settings.skills_inject ?? 3), budget: Number((isLocalSource(sourceOf(pod)) ? knobs.settings.skills_budget_local : knobs.settings.skills_budget) ?? 14000) }),
    privateMem ? '' : fromMemory(() => MEM.mobiusBlock(task, Number(knobs.settings.recall_depth ?? 6), { agent: pod?.name, scopes: ['shared', 'owner_private', 'project', 'installation', 'agent_private', 'system'] })),
    privateMem ? '' : fromMemory(() => tetherBlock(task))
  ].filter(Boolean).join('\n\n');
}

/* What did not work becomes a lesson, from the facts; what works later takes it back (tethers.js). */
const changed = (task) => changesOf(task?.id).map((c) => `${path.basename(c.path)}${c.line ? ` (${c.line.slice(0, 70)})` : ''}`);
const tried = (task) => { const c = changed(task); return c.length ? `changing ${c.slice(0, 3).join(', ')}${c.length > 3 ? ` and ${c.length - 3} more` : ''}` : `the answer "${String(task?.output || '').replace(/\s+/g, ' ').slice(0, 120)}"`; };
function worked(task) {
  requestWorked(task.goal);
  for (const c of changesOf(task.id)) untether({ kind: 'undo', key: `${c.path}|${c.line}` });
}
bus.on('undone', (u) => {
  const about = { kind: 'undo', key: `${u.path}|${u.line}` };
  if (u.again) return untether(about);            // the undo itself was undone: the change is back
  tether({ ...about, what: `${u.line ? `"${u.line}" in` : 'a change of'} ${path.basename(u.path)}`, goal: getTask(u.task)?.goal, why: u.why || `${u.actor} put the file back as it was` });
});
bus.on('trial', (e) => {
  if (!e.change) return;
  const about = { kind: 'trial', key: JSON.stringify([e.change.kind, e.change.key, e.change.to, e.change.rule]) };
  if (e.status === 'kept') untether(about); else tether({ ...about, what: `${e.name}: ${e.detail || ''}`, goal: 'better answers: a new rule or sampling setting in an evolution trial', why: `${e.why || 'the owner took it back'} (score ${e.before} to ${e.after})` });
});

/* Prompt sizes (chars) for one message to the head agent: what the engine reads before it can answer. */
export function __measure(text) {
  const pod = pods.value.items.find((p) => p.id === 'seravex') || null;
  const sys = systemFor(pod, text, false);
  const tools = toolList([...TOOL_NAMES]);
  const toolChars = tools.map((t) => `${t.name}${JSON.stringify(t.parameters?.properties || {})}${t.description}`).join('').length;
  const pieces = { journal: pod?.id === 'seravex' ? journalBlock().length : 0,
    knowledge: knowledgeBlock(text, TOOL_NAMES, { inject: Number(knobs.settings.skills_inject ?? 3), budget: Number(knobs.settings.skills_budget_local ?? 14000) }).length,
    memory: MEM.mobiusBlock(text, Number(knobs.settings.recall_depth ?? 6), { agent: pod?.name, scopes: ['shared', 'owner_private', 'project', 'installation', 'agent_private', 'system'] }).length };
  return { system_chars: sys.length, tools: tools.length, tool_chars: toolChars, per_message: pieces };
}

export function sourceForBay(bayId) {
  const b = bays.value.items.find((x) => x.id === bayId);
  if (!b || b.kind === 'main') return 'main';
  return `bay:${b.id}`;
}

/* A pod pinned to a bay runs on that bay's model (the model is a roster property). */
function pinned(pod, source, model) {
  if (!pod?.bay) return { source, model };
  const b = bays.value.items.find((x) => x.id === pod.bay);
  if (!b || !bayReady(b)) return { source, model };
  return { source: sourceForBay(b.id), model: pod.model || undefined };
}

/* What the chat shows while a tool runs. */
const DOING = { ask_premium: 'asking a premium model', research: 'researching on the internet', web_search: 'searching the web', fetch_url: 'reading a web page', read_file: 'reading files', write_file: 'writing a file', edit_file: 'editing a file', run_command: 'running a command', run_script: 'running a script', project_map: 'mapping the project', search_files: 'searching files', spawn_agent: 'waiting for a crew member', crew_run: 'the crew is at work', self_propose: 'checking a change to Duet', self_check: 'checking the copy of Duet', library_search: 'searching the library', search_memory: 'remembering' };
const who0 = (actor, pod) => actor || pod?.name || 'agent';
/* The tools an agent is offered, in a fixed order (the engine keeps its state after the instructions that list them). */
function headTools({ pod, task, depth, privateMem }) {
  const allowed = pod?.tools?.length ? pod.tools : TOOL_NAMES;
  const SPAWN = ['spawn_agent', 'spawn_clone', 'summon_agent', 'crew_run'];
  let names = depth >= 2 ? [...new Set([...allowed.filter((t) => !SPAWN.includes(t)), 'load_skill', 'search_skills'])] : [...new Set([...allowed, ...SPAWN, 'search_memory', 'save_memory', 'propose_belief', 'load_skill', 'search_skills', 'write_skill'])];
  if (privateMem) names = names.filter((t) => t !== 'search_memory' && t !== 'save_memory');
  if (knobs.settings.internet === false) names = names.filter((t) => !['web_search', 'fetch_url', 'research', 'send_message'].includes(t));
  // SERAVEX leads with every tool there is, and its whole team (sub-agents it delegates to, three levels deep) keeps
  // self-modification and delegation: whoever finds a better way can change it right then (governance still checks
  // each call; Windows still asks for admin changes)
  const seravexLed = pod?.id === 'seravex' || task?.pod === 'seravex';
  const maxDepth = seravexLed ? 4 : 2;
  if (pod?.id === 'seravex') names = [...new Set([...TOOL_NAMES])];
  else if (seravexLed && depth < maxDepth) names = [...new Set([...names, ...SPAWN, 'search_memory', 'save_memory', 'load_skill', 'search_skills', 'system_status', 'engine_bench', 'hardware_scan', 'seravex_journal'])];
  if (knobs.settings.self_modify !== false && depth < (seravexLed ? maxDepth : 2)) names = [...new Set([...names, ...(knobs.settings.self_lab !== false ? ['self_propose'] : []), 'self_snapshot', 'self_changes', 'self_check', 'self_rollback', 'self_rebuild_engine', 'self_restart'])];
  if (knobs.settings.admin_tools !== false && depth < (seravexLed ? maxDepth : 2)) names = [...new Set([...names, 'run_admin'])];
  if (privateMem) names = names.filter((t) => t !== 'search_memory' && t !== 'save_memory');
  if (names.includes('write_file') || names.includes('edit_file')) names = [...new Set([...names, 'undo_files'])];
  names = depth === 0 && names.includes('spawn_agent') ? [...new Set([...names, 'crew_run'])] : names.filter((t) => t !== 'crew_run');      // one lead per job
  names = [...new Set([...names, 'plan', 'run_script', ...(names.includes('read_file') ? ['project_map', ...(checksReady() ? ['check_code', ...(names.includes('write_file') ? ['shrink_images'] : [])] : [])] : [])])];
  names = names.includes('run_command') && depth === 0 ? [...new Set([...names, 'finish_check'])] : names.filter((t) => t !== 'finish_check');
  // the library holds the owner's chats and notes: like memories, it stays off cloud models
  if (privateMem) names = names.filter((t) => !['library_search', 'library_read'].includes(t));
  names = helpers().length && !privateMem && !String(task?.origin || '').startsWith('peer') ? [...new Set([...names, 'ask_premium'])] : names.filter((t) => t !== 'ask_premium');
  if (pod?.reads) names = names.filter((t) => READS.has(t));
  if (profileOf(pod?.id, podSandbox(pod)).sandboxed) names = names.filter((t) => SANDBOX_TOOLS.has(t));      // a jailed agent is offered its folder, the public web and skills only (sandbox.js)
  return names;
}
const inherited = (actor, pod) => { const p = profileOf(actor, podSandbox(pod)); return { sandboxed: p.sandboxed, requireHumanApproval: p.human }; };      // a clone is held as tightly as its original
const podSandbox = (pod) => (pod ? { sandboxed: pod.sandboxed === true, requireHumanApproval: pod.requireHumanApproval === true } : undefined);
const READS = new Set(['read_file', 'list_dir', 'search_files', 'project_map', 'check_code', 'search_memory', 'library_search', 'library_read', 'search_skills', 'load_skill', 'plan', 'run_script']);      // a script may call only these, too

/* Which calls of one reply may run at the same time: groups of call numbers, one group after the other. Reading and
   searching go together; files are written together when they are different files; crew members start together.
   Whatever is not listed here (commands, scripts, settings) runs alone, in its place. */
const LOOK = new Set(['web_search', 'fetch_url', 'research', 'library_search', 'library_read', 'search_memory', 'search_skills', 'load_skill', 'system_status', 'node_list', 'ask_premium', 'ask_partner']);
/* Calls that change nothing: a call that failed before them fails after them, too. */
const QUIET = new Set([...LOOK, 'read_file', 'list_dir', 'search_files', 'project_map', 'check_code', 'plan', 'finish_check', 'self_changes', 'hardware_scan', 'propose_belief', 'save_memory', 'seravex_journal']);
const quiet = (c) => QUIET.has(c.name) || (c.name === 'run_command' && onlyLooks(c.args?.command));
const moves = new WeakMap();                     // task -> how often anything in it changed something (the crew shares it)
const FOLDER = new Set(['list_dir', 'search_files', 'project_map']), CHANGE = new Set(['write_file', 'edit_file']), MEMBER = new Set(['spawn_agent', 'spawn_clone', 'summon_agent']);
const sameFile = (a, b) => { const k = (c) => { const p = path.resolve(WORKSPACE, plainPath(c.args?.path || '.')); return process.platform === 'win32' ? p.toLowerCase() : p; }; return k(a) === k(b); };
function together(a, b) {
  const [x, y] = [a.name, b.name];
  if (LOOK.has(x) || LOOK.has(y)) { const o = LOOK.has(x) ? y : x; return LOOK.has(o) || FOLDER.has(o) || CHANGE.has(o) || MEMBER.has(o) || o === 'read_file'; }
  if (MEMBER.has(x) || MEMBER.has(y)) return MEMBER.has(x) && MEMBER.has(y);
  const reads = (n) => n === 'read_file' || FOLDER.has(n);
  if (reads(x) && reads(y)) return true;
  if (CHANGE.has(x) || CHANGE.has(y)) return (CHANGE.has(x) || x === 'read_file') && (CHANGE.has(y) || y === 'read_file') && !sameFile(a, b);
  return false;
}
export function plan(calls, most = 8) {
  const groups = [];
  calls.forEach((c, i) => { const g = groups.at(-1); if (g && g.length < most && g.every((j) => together(calls[j], c))) g.push(i); else groups.push([i]); });
  return groups;
}

/* What the owner said while the task runs, for the message the agent reads next. Every word is handed over once. */
const said = (task) => { const w = (task?.said || []).filter((s) => !s.seen); for (const s of w) s.seen = true; return ownerSaid(w); };
const ownerSaid = (w) => (w.length ? `The owner says now, while you work on this task:\n${w.map((s) => s.text).join('\n')}\n(Where this differs from the task before, this counts. Go on from where you are.)` : '');
const heard = (task) => ownerSaid((task?.said || []).filter((s) => s.seen));      // all of it that was handed over, for whoever goes on from here
const TURNS = 40;                                // replies one agent has for a task; then one more, without tools, to say where things stand
export const OPEN = '[not finished: ';           // how the answer of a crew member starts when it could not finish

/* The check the task set itself (the command goes through governance like any other). Not allowed to run is not failed: it
   proves nothing about the work, so there is no lesson, no repair and no second question to the owner. */
const CHECK_FAILS = 'the finish check still fails', CHECK_REFUSED = 'the finish check was not allowed to run';
async function gateRun(task, actor, signal) {
  const g = task.gate, r = await runTool('run_command', { command: g.command }, { actor, task, signal, log: (line) => log(actor, line, 'cy') });
  tasksDirty = true;
  if (r.blocked) {
    if (signal?.aborted) throw new Error('stopped');
    g.passed = null; g.refused = String(r.content).slice(0, 300); log(actor, CHECK_REFUSED, 'ye');
    return r;
  }
  g.tries++; g.passed = !r.isError;
  log(actor, `finish check ${g.passed ? 'passed' : `failed (${g.tries})`}`, g.passed ? 'gr' : 're');
  const about = { kind: 'check', key: g.command, goal: task.goal };
  if (g.passed) { untether({ ...about, close: 0.5 }); worked(task); } else tether({ ...about, what: tried(task), why: `the check ${g.command.slice(0, 80)} failed: ${whyFrom(r.content, g.command)}` });
  return r;
}

/* Runs one agent loop to its final text. Everyone but the agent the owner is chatting with works in the crew's lane. */
const runAgent = (o) => (o.query && !o.depth ? asChat : asCrew)(() => agentLoop(o));
const callsOf = new WeakMap();      // task -> its successful calls
async function agentLoop({ task, prompt, source, model, pod, actor, signal, depth = 0, query, worker }) {
  const run = { id: randomUUID().slice(0, 8), at: Date.now() };
  ({ source, model } = pinned(pod, source, model));
  const allowed = pod?.tools?.length ? pod.tools : TOOL_NAMES;
  // Private memory: cloud bays and peers get neither recalled memories nor the memory tools
  // ... nor does a jailed agent, which reads web pages: nothing private for a page to talk it out of (sandbox.js)
  const privateMem = (knobs.settings.privacy !== false && !isLocalSource(source)) || profileOf(pod?.id, podSandbox(pod)).sandboxed;
  const SPAWN = ['spawn_agent', 'spawn_clone', 'summon_agent'];
  const names = headTools({ pod, task, depth, privateMem });
  const tools = toolList(names);
  // thinking: always when the owner turned it on; else auto for hard requests (code, math, plans, debugging, long asks),
  // with a budget so the hidden reasoning can never use up the answer
  const thinkOn = knobs.settings.think === true || (knobs.settings.think_auto !== false && depth === 0 && HARD.test(String(query || prompt)));
  const holder = worker || task;                 // whose plan and whose ending: the crew member's record or the task
  if (holder) delete holder.unfinished;
  const convo = conversation({ source, model, system: systemFor(pod, prompt, privateMem), tools, think: thinkOn, thinkBudget: Number(knobs.settings.think_budget ?? 768),      // first step and after errors
    onFold: () => [planText(holder?.plan), worker ? '' : heard(task)].filter(Boolean).join('\n\n') });
  if (task && thinkOn) { (task.trace ||= {}).think = true; if (depth === 0) task.note = 'thinking'; }
  const ctxBlock = contextFor(pod, query || prompt, privateMem, Boolean(query));
  const recalled = privateMem ? [] : [...MEM.lastRecall];        // now: another agent's recall may come next
  // a question whose answer depends on the web is researched first (research.js needsWeb), before a word is written
  let found = '';
  if (depth === 0 && query && names.includes('research') && knobs.settings.research_auto !== false) {
    const X = await import('./research.js');
    const ask = String(query).split('\n').at(-1);
    if (await X.needsWeb(ask, signal)) {
      if (task) { (task.trace ||= {}).research = true; task.note = 'researching on the internet'; }
      log(who0(actor, pod), `research · ${ask.slice(0, 120)}`, 'cy');
      try {
        const r = await X.research(String(query), { signal, budget: Number(knobs.settings.research_chars) || 22000, pages: Number(knobs.settings.research_pages) || 8 });
        if (r.sources.length) { if (task) task.sources = r.sources; found = `Web research for this message (already done, do not search again unless something important is missing):\n${foreign(X.evidence(r), 'web research')}`; }
        else found = 'The web was searched for this message and no readable page answered it. Say that you could not confirm the answer online.';
      } catch (e) {
        if (signal.aborted) throw e;
        found = `The web could not be searched just now (${e.message}). If the answer depends on current facts, say that you could not check it online.`;
      }
      if (task) task.note = '';
    }
  }
  convo.user([ctxBlock, found].filter(Boolean).join('\n\n') ? `${[ctxBlock, found].filter(Boolean).join('\n\n')}\n\n---\nTask: ${prompt}` : prompt);
  // Moebius-DNA graph: the memories that informed this task, the agent that ran it (and who delegated it)
  const who = actor || pod?.name || 'agent';
  graphNode('task', task?.id, String(prompt).replace(/\s+/g, ' ').slice(0, 110));
  graphNode('agent', who, pod?.role ? `${who} · ${pod.role}` : who);
  graphLink('agent', who, 'ran', 'task', task?.id, who);
  if (task?.parent) graphLink('task', task.parent, 'delegated', 'task', task.id, who);
  for (const mid of recalled) graphLink('memory', mid, 'informed', 'task', task?.id, who);
  let finalText = '', claimRetries = 0;
  // names of the calls that worked, and the calls themselves; the stages of one task (pipeline, debate) share them
  if (!worker && task && !callsOf.has(task)) callsOf.set(task, { called: new Set(), done: [] });
  const { called, done } = (!worker && task && callsOf.get(task)) || { called: new Set(), done: [] };
  const failed = new Map(), move = () => moves.get(task) || 0;      // call -> how it failed last, how often, and what had changed until then
  const runGate = () => gateRun(task, actor, signal);
  for (let turn = 0; ; turn++) {
    if (signal.aborted) throw new Error('stopped');
    if (gov.value.estop) throw new Error('emergency stop');
    const last = turn >= TURNS;
    if (turn && turn % 10 === 0 && !last && holder?.plan) convo.add(planText(holder.plan));
    const words = worker ? '' : said(task);
    if (words) { convo.add(words); failed.clear(); }
    if (last) { convo.add(`All ${TURNS} steps of this task are used and the tools are off now. Say in a few lines, from what the results above show: what is done and where it is, what is still open, and what comes next. Do not claim anything you did not check.`); log(actor, `the ${TURNS} steps are used up · asking where things stand`, 'ye'); }
    const ts = Date.now();
    const onText = depth === 0 && task ? (t) => { if (t.trim()) { if (task.note === 'thinking') task.note = ''; if (!task.trace?.first) (task.trace ||= {}).first = Date.now() - task.trace0; task.output = t; } } : undefined;
    if (onText) onText.raw = (now, sizes, last) => { if (!task.trace?.raw) { (task.trace ||= {}).raw = now - task.trace0; task.trace.sizes = sizes; if (process.env.DUET_TRACE_PROMPT) task.trace.user = last; } };
    const step = await convo.step(signal, onText, { last });
    if (task) ((task.trace ||= {}).steps ||= []).push({ at: ts - (task.trace0 || ts), ms: Date.now() - ts, calls: step.calls?.length || 0 });
    if (step.text) { finalText = step.text; if (worker) worker.output = step.text.slice(0, 6000); else task.output = step.text; tasksDirty = true; }
    if (last) {
      holder.unfinished = `all ${TURNS} steps were used`;
      if (!step.text) finalText = [finalText || 'No summary was given.', planText(holder.plan)].filter(Boolean).join('\n\n');
      finalText += `\n\n(Not finished: ${holder.unfinished}.)`;
      const g = depth === 0 ? task?.gate : null;
      if (g && !g.passed && !g.refused) { const r = await runGate(); finalText += g.refused ? `\nThe check "${g.command}" was not allowed to run.` : g.passed ? `\nThe check "${g.command}" passes.` : `\nThe check "${g.command}" fails.\n${String(r.content).slice(-600)}`; }
      if (!worker && task) task.output = finalText;
      break;
    }
    if (step.done) {
      const late = worker ? '' : said(task);      // the owner spoke while the answer was being written
      if (late) { convo.add(late); failed.clear(); continue; }
      if (process.env.DUET_CLAIM_GUARD !== '0' && claimRetries < 1 && step.text) {
        const missing = unbackedClaims(step.text, called, names, done);
        if (missing.length) {
          claimRetries++;
          const desc = missing.map((m) => `${m.label} (${m.tools.join(' or ')})`).join(', ');
          log(actor, `claim guard · nudging missing tool call: ${desc}`, 'ye');
          convo.user(`Wait: your answer claims you completed ${desc}, but you did not actually call ${missing.map((m) => m.tools.join('/')).join(', ')} in this run. If it was done before this message, say so and do not do it again. If not, call the tool now, or say plainly that it was not done.`);
          continue;
        }
      }
      // the task set itself a check: it has to pass before the answer counts
      const g = depth === 0 ? task?.gate : null;
      if (!g || g.passed) break;
      const r = g.refused ? null : await runGate();
      const more = said(task);                    // or while the check ran: it is run again after what they asked for
      if (more) { convo.add(`${g.passed || g.refused ? '' : `The finish check failed:\n${String(r.content).slice(-4000)}\n\n`}${more}`); failed.clear(); g.passed = null; delete g.refused; continue; }
      if (g.passed) break;
      if (g.refused) { holder.unfinished = CHECK_REFUSED; finalText = `${finalText}\n\nNot finished: the check "${g.command}" was not allowed to run (${g.refused}).`; task.output = finalText; break; }
      if (g.tries >= 3) { holder.unfinished = CHECK_FAILS; finalText = `${finalText}\n\nNot finished: the check "${g.command}" still fails.\n${String(r.content).slice(-600)}`; task.output = finalText; break; }
      let hint = '';
      if (g.tries === 2 && !privateMem && helpers().length) {      // failed twice: a premium model looks at it once
        try {
          const h = await askPremium({ role: 'debug', actor, signal, question: `Task: ${String(query || prompt).slice(0, 3000)}\n\nThe check "${g.command}" fails for the second time:\n${String(r.content).slice(-6000)}\n\nWhat was tried:\n${finalText.slice(0, 3000)}` });
          hint = `\n\n${h.name} looked at it and says:\n${h.text}`;
        } catch (e) { if (signal.aborted) throw e; }
      }
      convo.user(`The finish check failed, so the task is not done yet.\n${String(r.content).slice(-4000)}${hint}\n\nFix the cause, then give your final answer again.`);
      continue;
    }
    const results = [];
    const doCall = async (call, i) => {
      task.toolCalls = (task.toolCalls || 0) + 1;
      graphNode('tool', call.name, call.name);
      graphLink('task', task?.id, 'used', 'tool', call.name, who);
      if (call.name === 'load_skill' && call.args?.name) { graphNode('skill', call.args.name, call.args.name); graphLink('task', task?.id, 'used', 'skill', call.args.name, who); }
      if (depth === 0) task.note = DOING[call.name] || `using ${call.name.replace(/_/g, ' ')}`;     // shown while the tool runs
      // the same call that failed twice the same way, with nothing changed since: not run again (after two minutes it may, what is outside can come back)
      const key = `${call.name} ${JSON.stringify(Object.entries(call.args || {}).sort())}`, f = failed.get(key);
      if (f?.n >= 2 && f.move === move() && Date.now() - f.at < 120_000) {
        results[i] = { id: call.id, isError: true, content: `not run: ${call.name} with exactly these arguments failed ${f.n} times the same way (${f.first}) and nothing has changed since, so it would fail again. Try another way: find the cause first, use other arguments or another tool, or say what is missing.` };
        log(actor, `${call.name} · not repeated, it failed ${f.n} times the same way`, 'ye');
        return;
      }
      if (pod?.reads && !names.includes(call.name)) { results[i] = { id: call.id, isError: true, content: `not run: ${pod.name} only reads` }; return; }
      const act = (on, ok) => bus.emit('act', { who: actor, tool: call.name, on, ok, task: task?.id });
      act(true);
      const r = await runTool(call.name, call.args, {
        actor, task, holder, signal, names, run, sandbox: podSandbox(pod), window: ['dmx', 'cpu'].includes(convo.conn?.kind) ? 'small' : 'large',
        log: (line) => log(actor, line, 'cy'),
        crew: depth === 0 ? (parts, how = {}) => waitFor(pod, () => (how.mode === 'build' ? buildRun(parts, how.check, { parent: task, source, model, signal, actor }) : crewRun(parts, { parent: task, source, model, signal, actor }))) : undefined,
        spawn: (podName, sub) => spawnSub({ parent: task, podName, prompt: sub, source, model, signal, depth: depth + 1, kind: 'dispatch' }),
        clone: (sub) => spawnSub({ parent: task, podName: null, clone: { name: `${actor}-clone`, role: `clone of ${actor}`, tools: allowed.filter((t) => !SPAWN.includes(t)), personality: pod?.personality, class: pod?.class, ...inherited(actor, pod) }, prompt: sub, source, model, signal, depth: depth + 1, kind: 'spawn' }),
        summon: (spec, sub) => {
          let np = pods.value.items.find((p) => p.name === String(spec.name || '').toLowerCase());
          if (!np) np = recruit({ name: spec.name, role: spec.role, tools: spec.tools, klass: spec.class });
          return spawnSub({ parent: task, podName: np.name, prompt: sub, source, model, signal, depth: depth + 1, kind: 'summon' });
        },
        belief: (text) => proposeBelief(pod, text, actor)
      }).catch((err) => { act(false, false); throw err; });
      act(false, !r.isError);
      results[i] = { id: call.id, content: r.content, isError: r.isError };
      if (!r.isError) { called.add(call.name); done.push({ name: call.name, args: call.args }); failed.delete(key); if (!quiet(call)) moves.set(task, move() + 1); return; }
      log(actor, String(r.content).slice(0, 160), 're');
      const how = sameError(r.content), again = f && f.how === how && f.move === move();
      failed.set(key, { how, first: String(r.content).replace(/\s+/g, ' ').slice(0, 160), n: again ? f.n + 1 : 1, at: Date.now(), move: move() });
    };
    for (const group of plan(step.calls)) {
      if (signal.aborted) throw new Error('stopped');
      await Promise.all(group.map((i) => doCall(step.calls[i], i)));
    }
    if (depth === 0) task.note = '';
    convo.results(results);
    tasksDirty = true;
  }
  if (depth === 0 && task?.mode === 'supervised') {
    closing.add(task.id);                        // from here on nothing the owner says can reach it any more
    const lost = (task.said || []).filter((s) => !s.seen);
    if (said(task)) { finalText += `\n\n(You also said: "${lost.map((s) => s.text.slice(0, 300)).join(' ')}". That came after my last step and is not done.)`; task.output = finalText; }
  }
  // an answer built on web research is read once more against its own sources before it counts as finished
  if (depth === 0 && task?.sources?.length && finalText && knobs.settings.research_verify !== false && !signal.aborted) {
    try {
      const { verifyAnswer } = await import('./research.js');
      const v = await verifyAnswer(query || prompt, finalText, task.sources, signal);
      task.checked = { sources: task.sources.length, fixed: v.fixed.length };
      if (v.fixed.length) log(actor, `fact check: ${v.fixed.length} statement(s) corrected`, 'cy');
      finalText = v.answer; task.output = finalText; tasksDirty = true;
    } catch (e) { if (signal.aborted) throw e; }
  }
  if (worker) worker.usage = convo.usage; else task.usage = convo.usage;
  return finalText;
}

const workerCtl = new Map(); // worker id -> AbortController
const closing = new Set();   // tasks whose agent has given its last answer

const NEGATED = /\b(?:did not|didn't|have not|haven't|could not|couldn't|unable to|failed to|not yet|never|won't|will not|cannot|can't)\s+(?:[a-z]+\s+){0,3}(?:save|saved|propose|proposed|add|added|record|recorded|store|stored|log|logged|write|wrote|written|edit|edited|update|updated|create|created)\b/i;
const BY_OTHERS = ['crew_run', 'spawn_agent', 'spawn_clone', 'summon_agent', 'run_command', 'run_admin', 'run_script', 'finish_check', 'artifact', 'undo_files', 'shrink_images'];
const CLAIM_RULES = [
  {
    label: 'saving a belief',
    tools: ['propose_belief'],
    re: /(?:\b(?:i(?:'ve| have)?|just|already)\s+(?:saved|proposed|added|recorded|logged|stored)\b[^.\n]{0,60}\bbelief\b|\bbelief\b[^.\n]{0,40}\b(?:has been |is now |was )?(?:saved|proposed|added|recorded|stored)\b)/i
  },
  {
    label: 'saving a memory',
    tools: ['save_memory'],
    re: /(?:\b(?:i(?:'ve| have)?|just|already)\s+(?:saved|stored|recorded|added|committed)\b[^.\n]{0,50}\b(?:to |in )?memor(?:y|ies)\b|\bsaved\b[^.\n]{0,40}\bto (?:your |my )?memory\b)/i
  },
  {
    label: 'writing a journal entry',
    tools: ['seravex_journal'],
    re: /(?:\b(?:i(?:'ve| have)?|just|already)\s+(?:logged|recorded|written|wrote|added|saved)\b[^.\n]{0,50}\bjournal\b|\bjournal entry\b[^.\n]{0,30}\b(?:logged|recorded|saved|added|written)\b)/i
  },
  {
    label: 'writing or editing a file',
    tools: ['write_file', 'edit_file'],
    re: /\b(?:i(?:'ve| have)?|just)\s+(?:wrote|written|edited|updated|saved|created|patched)\s+(?:the\s+file\b|[^.\n]{0,50}\.(?:js|mjs|cjs|ts|tsx|jsx|py|json|md|html|css|sh|yaml|yml|toml|txt)\b)/i
  }
];
/* Could this successful call have written a file? Only what plainly cannot is ruled out: a command that only looks,
   a script that only calls tools that change nothing, finish_check (it only sets a check), a pod that only reads.
   Anything unclear counts as a write. */
const readsOnlyPod = (name) => Boolean(pods.value.items.find((p) => p.name === String(name || '').toLowerCase())?.reads);
export function mayHaveWritten(call) {
  const a = call?.args || {};
  switch (call?.name) {
    case 'finish_check': return false;
    case 'run_command': return !onlyLooks(a.command) || /\x60/.test(String(a.command));
    case 'run_script': return [...String(a.code || '').matchAll(/\btool\s*\(\s*([^,)]*)/g)].some((m) => !QUIET.has(m[1].trim().replace(/^(["'])(\w+)\1$/, '$2')));
    case 'spawn_agent': return !readsOnlyPod(a.pod);
    case 'crew_run': {
      let parts = a.parts;
      if (typeof parts === 'string') { try { parts = JSON.parse(parts); } catch { return true; } }
      return !(Array.isArray(parts) && parts.length && parts.every((p) => readsOnlyPod(p?.pod)));
    }
    default: return true;
  }
}
/* Detect first-person past-tense claims of tool actions that never succeeded in this run.
   done: the successful calls ({name, args}); with it a command or helper that could not have written a file does not excuse a file claim. */
const EARLIER = /\b(?:previous(?:ly)?|earlier|last (?:task|time|turn|message|run|session)|yesterday|(?:first|builder|earlier|previous) stage)\b/i;
export function unbackedClaims(text, calledTools, availableTools, done) {
  const s = String(text || '');
  if (!s.trim()) return [];
  const calledSet = calledTools instanceof Set ? calledTools : new Set(calledTools || []);
  const availSet = availableTools instanceof Set ? availableTools : new Set(availableTools || []);
  const out = [];
  for (const rule of CLAIM_RULES) {
    const offer = rule.tools.filter((t) => availSet.has(t));
    if (!offer.length) continue;
    if (offer.some((t) => calledSet.has(t))) continue;
    if (rule.tools.includes('write_file') && (Array.isArray(done) ? done.some((c) => BY_OTHERS.includes(c.name) && mayHaveWritten(c)) : BY_OTHERS.some((t) => calledSet.has(t)))) continue;      // a helper, a command or a script may have written it
    const m = s.match(rule.re);
    if (!m) continue;
    const start = Math.max(0, m.index - 40);
    const snippet = s.slice(start, m.index + m[0].length);
    if (NEGATED.test(snippet)) continue;
    // "I created notes.md in the previous task" is about another run
    if (EARLIER.test(s.slice(start, m.index + m[0].length) + (s.slice(m.index + m[0].length).match(/^(?:[^.!?\n]|[.](?=\S))*/)?.[0] || ''))) continue;
    out.push({ label: rule.label, tools: offer });
  }
  return out;
}

const places = () => Math.max(1, Number(knobs.settings.max_pods) || 4);
/* Count only active crew workers; seravex is the coordinator awaiting crewRun and must not starve or deadlock max_pods. */
let waitingLeads = 0;      // agents that only wait for their crew: with one place they would wait for themselves
const waitFor = async (pod, fn) => { const n = pod && pod.id !== 'seravex' && pod.working ? 1 : 0; waitingLeads += n; try { return await fn(); } finally { waitingLeads -= n; } };
export const atWork = () => pods.value.items.reduce((a, p) => a + (p.id === 'seravex' ? 0 : (p.working || 0)), 0) - waitingLeads;

/* Parts of one job, worked on side by side by the crew, as many at a time as there are places. */
async function crewRun(raw, { parent, source, model, signal, actor }) {
  const no = (content) => ({ isError: true, content });
  let parts = raw;
  if (typeof parts === 'string') { try { parts = JSON.parse(parts); } catch { return no('parts is not a valid list · [{"name": "...", "task": "..."}]'); } }
  if (!Array.isArray(parts) || !parts.length) return no('parts is empty · give at least one {name, task}');
  if (parts.length > 8) return no('at most 8 parts at once · put small ones together or call crew_run again');
  parts = parts.map((p, i) => ({ name: String(p?.name || `part ${i + 1}`).trim().slice(0, 60), task: String(p?.task || '').trim(), pod: String(p?.pod || 'builder').trim().toLowerCase(), after: (Array.isArray(p?.after) ? p.after : p?.after ? [p.after] : []).map((x) => String(x).trim()) }));
  const by = new Map(parts.map((p) => [p.name, p])), here = pods.value.items.filter((p) => p.on !== false && p.id !== 'seravex').map((p) => p.name);
  if (by.size !== parts.length) return no('two parts have the same name');
  for (const p of parts) {
    if (!p.task) return no(`part ${p.name} has no task`);
    if (pods.value.items.find((x) => x.name === p.pod)?.proof && !proven(parent)) return no(`${p.pod} repairs only what a review or a failed check proved: run the reviewer first, or crew_run with mode "build"`);
    if (!here.some((n) => n.toLowerCase() === p.pod)) return no(`no pod named ${p.pod} · available: ${here.join(', ')}`);
    for (const a of p.after) if (!by.has(a)) return no(`part ${p.name} waits for ${a}, which is not one of the parts`);
  }
  const free = new Set(); let more = true;                      // can everything be reached?
  while (more) { more = false; for (const p of parts) if (!free.has(p.name) && p.after.every((a) => free.has(a))) { free.add(p.name); more = true; } }
  if (free.size < parts.length) return no(`these parts wait for each other: ${parts.filter((p) => !free.has(p.name)).map((p) => p.name).join(', ')}`);
  const out = new Map(), t0 = Date.now(), going = new Map();
  const start = async (p) => {
    const others = parts.filter((o) => o !== p && !p.after.includes(o.name)).map((o) => `- ${o.name}: ${o.task.replace(/\s+/g, ' ').slice(0, 140)}`).join('\n');
    const got = p.after.map((a) => `Result of ${a}:\n${out.get(a).text.slice(0, 4000)}`).join('\n\n');
    const prompt = `${p.task}${got ? `\n\n${got}` : ''}${others ? `\n\n(You do only this part. Others do the rest at the same time, leave their files alone:\n${others})` : ''}`;
    try { const text = await spawnSub({ parent, podName: p.pod, prompt, source, model, signal, depth: 1, kind: 'crew', name: p.name }); out.set(p.name, { ok: !String(text).startsWith(OPEN), text: String(text) }); }
    catch (err) { out.set(p.name, { ok: false, text: err.message }); }
  };
  while (out.size < parts.length) {
    if (signal.aborted) throw new Error('stopped');
    let cascaded = false;
    for (const p of parts) {
      if (out.has(p.name) || going.has(p.name) || !p.after.every((a) => out.has(a))) continue;
      const bad = p.after.find((a) => !out.get(a).ok);
      if (bad) { out.set(p.name, { ok: false, text: `not started: it needs ${bad}, which failed` }); cascaded = true; continue; }
      if (atWork() >= places()) break;
      going.set(p.name, start(p).finally(() => going.delete(p.name)));
    }
    // cascade transitive dependency failures immediately without sleeping 500 ms per hop
    if (cascaded && out.size < parts.length) continue;
    // a place may also be taken by another task's crew: look again now and then
    if (out.size < parts.length) await Promise.race([...going.values(), new Promise((r) => setTimeout(r, 500))]);
  }
  const good = parts.filter((p) => out.get(p.name).ok).length, room = Math.max(1200, Math.floor(10500 / parts.length));
  log(actor, `crew · ${good} of ${parts.length} parts finished in ${Math.round((Date.now() - t0) / 1000)} s`, good === parts.length ? 'gr' : 'ye');
  return { out, isError: good === 0, content: `${good} of ${parts.length} parts finished\n\n${parts.map((p) => { const r = out.get(p.name); return `## ${p.name} (${p.pod})${r.ok ? '' : ' · FAILED'}\n${fitResult(`crew_${p.name}`, r.text, room)}`; }).join('\n\n')}` };
}

/* What allows a doctor to start: findings that were checked against the files, or a check that fails now. */
const proven = (task) => Boolean(task.proofs?.length || task.gate?.passed === false);

/* crew_run with mode "build": the coders write side by side, the reviewer reads what they made, the doctors repair what
   was proved, at most two rounds, then the finish check. Proved means: the reviewer quotes the wrong line and this code
   finds it in a file of this job. What cannot be found is dropped, so nobody repairs what was only imagined. */
const FRONT = /\.(html?|css|svg|jsx|tsx|vue)$|[\\/](public|ui|views|frontend|client)[\\/]/i;
async function buildRun(raw, check, o) {
  const { parent, signal, actor } = o, t0 = Date.now(), notes = [];
  let parts = raw; if (typeof parts === 'string') { try { parts = JSON.parse(parts); } catch { /* crewRun says it */ } }
  if (Array.isArray(parts)) parts = parts.map((p) => (p && typeof p === 'object' ? { ...p, pod: p.pod || (/\b(html|css|page|button|layout|styles?|front.?end|ui)\b/i.test(p.task || '') ? 'frontend' : 'backend') } : p));
  if (String(check || '').trim()) parent.gate = { command: String(check).trim(), tries: 0, passed: null };
  parent.proofs = [];
  const made = await crewRun(parts, o);
  if (made.isError) return made;
  const job = `${parent.goal}\n\nThe parts:\n${parts.map((p) => `- ${p.name || p.pod}: ${String(p.task).slice(0, 1200)}`).join('\n')}`;
  const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim(), same = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const mine = () => changesOf(parent.id).map((c) => c.path);
  const start = async (list) => { const no = moreAgents(list.length, { actor, task: parent.id, tool: 'crew_run build' }); return no ? { content: no } : crewRun(list, o); };
  /* The reviewer's findings, those the files bear out first. */
  const review = async (last) => {
    const files = mine();
    /* What the code check finds is proved without a model: the reviewer gets it and looks for the rest. */
    // A line that stood in the file before this job is not this job's to repair.
    const ours = (x) => { try { const at = fs.readFileSync(x.file, 'utf8').split('\n')[x.line - 1].trim(); return !textBefore(parent.id, files.find((q) => same(q) === same(x.file)) || x.file).split('\n').some((l) => l.trim() === at); } catch { return false; } };
    const seen = checksReady() ? await checkCode(files.filter((f) => fs.existsSync(f)), { signal }) : { findings: [] }, found = seen.findings.filter(ours);
    if (seen.why && !signal?.aborted) notes.push(`The code check: ${seen.why}`);
    if (seen.unread?.length) notes.push(`The code check could not read all of: ${seen.unread.map((u) => u.file || u).slice(0, 6).join(', ')} · look at those yourself`);
    const sure = found.filter((x) => x.sure).slice(0, 8)
      .map((x) => ({ file: x.file, line: x.line, quote: x.quote, problem: `${x.problem} (${x.rule})`, side: FRONT.test(x.file) ? 'front' : 'back' }));
    const r = await start([{ name: 'review', pod: 'reviewer', task: `Review the work on this job.\n\nThe job: ${job}\n\nFiles that were changed:\n${files.map((x) => `- ${x}`).join('\n') || '(see the reports)'}\n\nWhat the coders report:\n${made.content.slice(0, 6000)}${last.length ? `\n\nFound last time and said to be repaired, look at these again:\n${last.map((x) => `- ${x.file}: ${x.problem}`).join('\n')}` : ''}${found.length ? `\n\nThe code check has already found these, look for what it cannot see:\n${found.slice(0, 12).map((x) => `- ${x.file}:${x.line} ${x.problem}`).join('\n')}` : ''}\n\nRead every changed file. Does it do what was asked, do the parts fit together (names, paths, formats), what breaks? Answer with JSON only:\n{"verdict": "ok" or "repair", "findings": [{"file": "path", "line": 12, "quote": "the wrong line, copied exactly from the file (something is missing: the line it belongs next to)", "problem": "what is wrong and what happens because of it", "side": "front" or "back"}]}` }]), said = r.out?.get('review') || { ok: false, text: r.content };
    const only = sure.length ? { proved: sure, not: [], verdict: 'repair' } : null;       // proved stays proved without a reviewer
    if (!said.ok) return only || { why: said.text.slice(0, 200) };
    let v = null; for (let i = said.text.indexOf('{'); i >= 0 && !v?.verdict; i = said.text.indexOf('{', i + 1)) { try { v = looseJSON(said.text.slice(i)); } catch { v = null; } }
    if (!v?.verdict) return only || { why: 'the reviewer gave no usable verdict' };
    const proved = [], not = [];
    for (const x of (Array.isArray(v.findings) ? v.findings : []).slice(0, 12)) {
      const name = plainPath(x?.file || ''), p = path.resolve(WORKSPACE, name), file = files.find((q) => same(q) === same(p)) || files.find((q) => name && q.replace(/\\/g, '/').endsWith(`/${name.replace(/\\/g, '/').replace(/^\.?\//, '')}`)) || p;
      let text = ''; try { if (files.includes(file) || fs.statSync(file).mtimeMs >= t0) text = flat(fs.readFileSync(file, 'utf8')); } catch { /* no such file */ }
      const row = { file, line: Number(x?.line) || 0, quote: String(x?.quote || '').slice(0, 400), problem: flat(x?.problem).slice(0, 600), side: x?.side === 'front' || (x?.side !== 'back' && FRONT.test(file)) ? 'front' : 'back' };
      (row.problem && flat(row.quote).length > 2 && text.includes(flat(row.quote)) ? proved : not).push(row);
    }
    return { proved: [...sure, ...proved.filter((x) => !sure.some((y) => same(y.file) === same(x.file) && y.line === x.line))], not, verdict: String(v.verdict) };
  };
  /* Front and back side by side; a file belongs to one doctor only. */
  const repair = async (found, output = '') => {
    const side = new Map(); for (const x of found) if (!side.has(x.file)) side.set(x.file, x.side);
    const jobs = found.length ? ['front', 'back'].map((s) => [s, found.filter((x) => side.get(x.file) === s)]).filter(([, l]) => l.length) : [[mine().length && mine().every((x) => FRONT.test(x)) ? 'front' : 'back', []]];
    const list = jobs.map(([s, l]) => ({ name: `${s}-repair`, pod: `${s}end-doctor`, task: `${l.length ? `Proved by the reviewer:\n${l.map((x, i) => `${i + 1}. ${x.file}${x.line ? ` line ${x.line}` : ''}: ${x.problem}\n   the place: ${x.quote}`).join('\n')}` : `Proved by a check that fails:\n${parent.gate.command}\n${output.slice(-5000)}\n\nFiles of this job:\n${mine().map((x) => `- ${x}`).join('\n')}`}\n\nRepair this and nothing else.\n\n(The job it belongs to: ${job.slice(0, 2500)})` }));
    const r = await start(list);
    return list.map((p) => `${p.pod}: ${(r.out?.get(p.name)?.text || r.content).slice(0, 1200)}`).join('\n');
  };
  let last = [], rounds = 0;
  while (rounds < 2) {
    const v = await review(last);
    if (v.why) { notes.push(`${rounds ? 'The repairs were' : 'The work was'} NOT reviewed: ${v.why}`); last = []; break; }
    const dropped = v.not.length ? ` · ${v.not.length} not borne out by the files, left alone: ${v.not.map((x) => x.problem.slice(0, 120) || 'no problem named').join(' | ')}` : '';
    if (!v.proved.length) { notes.push(`Review ${rounds + 1}: ${/repair/i.test(v.verdict) ? 'verdict repair, but nothing could be proved' : 'nothing wrong'}${dropped}`); last = []; break; }
    parent.proofs = last = v.proved; rounds++;
    notes.push(`Review ${rounds}: ${last.length} proved${dropped}\n${last.map((x) => `- ${path.basename(x.file)}${x.line ? `:${x.line}` : ''} ${x.problem}`).join('\n')}\n${await repair(last)}`);
  }
  if (last.length) notes.push('The last repairs were not reviewed again.');
  let bad = false;
  if (parent.gate) {
    let r = await gateRun(parent, actor, signal);
    while (r.isError && !r.blocked && rounds < 2) { rounds++; notes.push(`The check failed, repaired:\n${await repair([], String(r.content))}`); r = await gateRun(parent, actor, signal); }
    bad = r.isError && !r.blocked; parent.gate.tries = 0;       // the lead still has its own tries
    if (!r.isError) parent.gate.passed = null;    // and may still change something: the check runs again with its final answer
    notes.push(`The check "${parent.gate.command}" ${r.blocked ? `was not allowed to run, so it says nothing about the work: ${r.content}` : bad ? `still fails:\n${String(r.content).slice(-2500)}` : 'passes'}.`);
  }
  parent.proofs = [];
  log(actor, `build · ${rounds} repair round(s) · ${bad ? 'the check fails' : 'finished'}`, bad ? 're' : 'gr');
  return { isError: bad, content: `${notes.join('\n\n')}\n\n${made.content}` };
}

async function spawnSub({ parent, podName, clone, prompt, source, model, signal, depth, kind = 'dispatch', name }) {
  const busy = atWork();
  if (busy >= places()) return `all ${busy} pod slots are busy (Matrix → Max sub-agent pods) · do it yourself or try later`;
  const pod = clone || pods.value.items.find((p) => p.name.toLowerCase() === String(podName).toLowerCase() && p.on !== false);
  if (!pod) return `${OPEN}no pod named ${podName} · available: ${pods.value.items.filter((p) => p.on !== false).map((p) => p.name).join(', ')}]`;
  if (pod.proof && !proven(parent)) return `${pod.name} repairs only what a review or a failed check proved: run the reviewer first, or crew_run with mode "build"`;
  const worker = { id: 'wk_' + randomUUID().slice(0, 6), kind, pod: pod.name, ...(name ? { name } : {}), prompt: String(prompt).slice(0, 2000), status: 'running', startedAt: new Date().toISOString(), output: '' };
  (parent.workers ||= []).push(worker);
  tasksDirty = true;
  const wac = new AbortController();
  const relay = () => wac.abort();
  signal.addEventListener('abort', relay, { once: true });
  workerCtl.set(worker.id, wac);
  bus.emit('worker', { who: pod.name, by: parent.pod || parent.bay, task: parent.id, id: worker.id, on: true });
  log(pod.name, `${kind === 'spawn' ? 'clone spawned' : kind === 'summon' ? 'specialist summoned' : 'pod dispatched'} · ${String(prompt).slice(0, 100)}`, 'ye');
  if (!clone) { pod.runs = (pod.runs || 0) + 1; pod.working = (pod.working || 0) + 1; pods.save(); }
  try {
    const text = await runAgent({ task: parent, prompt, source, model, pod, actor: pod.name, signal: wac.signal, depth, worker });
    worker.status = worker.unfinished ? 'unfinished' : 'done';
    worker.output = String(text || '').slice(0, 6000);
    log(pod.name, worker.unfinished ? `not finished · ${worker.unfinished}` : 'done', worker.unfinished ? 'ye' : 'gr');
    return `${worker.unfinished ? `${OPEN}${worker.unfinished}]\n` : ''}${text || '(no answer)'}`;
  } catch (err) {
    if (wac.signal.aborted && !signal.aborted) {
      worker.status = 'interrupted';
      log(pod.name, 'interrupted by the commander', 're');
      return `${OPEN}interrupted by the commander]\nthe commander interrupted ${pod.name} · continue without its result or try another way`;
    }
    worker.status = 'failed';
    worker.output = err.message;
    throw err;
  } finally {
    worker.finishedAt = new Date().toISOString();
    signal.removeEventListener('abort', relay);
    workerCtl.delete(worker.id);
    bus.emit('worker', { who: pod.name, by: parent.pod || parent.bay, task: parent.id, id: worker.id, on: false, status: worker.status });
    tasksDirty = true;
    if (!clone) { pod.working = Math.max(0, (pod.working || 1) - 1); pods.save(); }
  }
}

export function stopWorker(taskId, workerId) {
  const ac = workerCtl.get(workerId);
  if (!ac) return false;
  ac.abort();
  audit('owner', 'worker interrupted', `${taskId} · ${workerId}`);
  return true;
}

/* Resume: the worker restarts on the same prompt as its own task; its result is appended to the same record. */
export function resumeWorker(taskId, workerId) {
  const t = getTask(taskId);
  const w = t?.workers?.find((x) => x.id === workerId);
  if (!w) throw new Error('unknown worker');
  if (w.status === 'running') throw new Error('that worker is still running');
  const pod = pods.value.items.find((p) => p.name === w.pod);
  const nt = dispatch({ text: w.prompt, bay: pod?.bay || t.bay, pod: pod ? pod.name : undefined, origin: 'owner' });
  w.status = 'resumed';
  w.resumedAs = nt.id;
  tasksDirty = true;
  const on = (done) => {
    if (done.id !== nt.id) return;
    bus.off('task-done', on);
    w.status = done.status;
    w.output = `${w.output || ''}\n\n[resumed · ${done.status}]\n${done.output || done.error || ''}`.trim().slice(0, 8000);
    tasksDirty = true;
  };
  bus.on('task-done', on);
  return nt;
}

function proposeBelief(pod, text, actor) {
  const t = String(text || '').trim().slice(0, 240);
  if (!t) return 'nothing to propose';
  if (!pod) return 'only crew members with a dossier can propose beliefs';
  pod.beliefs ||= [];
  if (pod.beliefs.some((b) => b.text.toLowerCase() === t.toLowerCase())) return 'already in the dossier';
  pod.beliefs.push({ id: 'bl_' + randomUUID().slice(0, 6), text: t, status: 'proposed', at: new Date().toISOString() });
  pods.save();
  log(actor, `belief proposed · ${t.slice(0, 90)}`, 'cy');
  return 'proposed · the commander will accept or strike it';
}

/* After a model is loaded: read the head agent's instructions once, so the first message does not wait for them. */
export async function warmHead(signal = new AbortController().signal) {
  const pod = pods.value.items.find((p) => p.id === 'seravex');
  if (!pod || running.size) return false;
  const names = headTools({ pod, depth: 0, privateMem: false });
  const convo = conversation({ source: 'main', system: systemFor(pod, '', false), tools: toolList(names) });
  convo.user('hi');
  await convo.step(signal, undefined, { warm: true });
  return true;
}
bus.on('host', (h) => { if (h.state === 'ready' && !process.env.DUET_NO_WARM) setTimeout(() => warmHead().catch(() => {}), 300).unref(); });

/* Starts a task. mode: supervised (one agent) | architect (a premium model plans and reviews, the local agent does the
   work) | debate (two bays argue, then
   the first revises) | pipeline (builder → tester → docs). */
export function dispatch({ text, bay = 'local', mode = 'supervised', pod: podName, model, origin = 'owner', bay2, query } = {}) {
  const prompt = String(text || '').trim();
  if (!prompt) throw new Error('task text is required');
  if (gov.value.estop) throw new Error('emergency stop is on');
  const source = sourceForBay(bay);
  const b = bays.value.items.find((x) => x.id === bay);
  if (!b) throw new Error('unknown bay');
  if (!bayReady(b)) throw new Error(`${b.name} bay is not ready${b.kind !== 'main' && !b.apiKey ? ' · add its API key' : ''}`);
  if (origin !== 'owner' && overBudget(source)) throw new Error(`${b.name} is over today's budget · background work paused`);

  const task = {
    id: 'tk_' + randomUUID().slice(0, 8), text: prompt, bay, mode, pod: podName || null, origin,
    status: 'running', createdAt: new Date().toISOString(), output: '', toolCalls: 0, steps: [], trace0: Date.now(), goal: goalFrom(query || prompt)
  };
  tasksStore.value.items.unshift(task);
  tasksDirty = true;
  const ac = new AbortController();
  running.set(task.id, ac);
  b.runs = (b.runs || 0) + 1;
  bays.save();
  audit(origin, 'dispatch', `${b.name} · ${mode} · ${prompt.slice(0, 120)}`);
  log(b.name.toLowerCase(), `dispatch · ${prompt.slice(0, 120)}`, 'ye');
  bus.emit('task', task);

  (async () => {
    const actor = b.name.toLowerCase();
    /* The stages of a task share its record, and each agent starts with a clean one. So what has to outlast a stage is
       carried here: the owner's words an earlier one has already taken, and why an earlier one did not finish. */
    const words = () => { const w = heard(task); return w ? `\n\n${w}` : ''; };
    /* After an agent that went over the first one's work without running the check: the check decides once more. Without
       one nothing shows that the open rest was done, so the first reason stays. */
    const lastLook = async (who, why) => {
      const g = task.gate;
      if (!g || g.refused) { task.unfinished ||= why; return; }
      const r = await gateRun(task, who, ac.signal);
      if (ac.signal.aborted) throw new Error('stopped');
      if (g.passed) return;
      task.unfinished ||= g.refused ? CHECK_REFUSED : CHECK_FAILS;
      task.output += `\n\nNot finished: the check "${g.command}" ${g.refused ? 'was not allowed to run' : 'still fails'}.\n${String(r.content).slice(-600)}`;
    };
    try {
      if (mode === 'debate') {
        const other = bays.value.items.find((x) => x.id === bay2) || bays.value.items.find((x) => x.id !== bay && bayReady(x));
        const first = await runAgent({ task, prompt, source, model, actor, signal: ac.signal });
        task.steps.push({ who: b.name, text: first }); const why = task.unfinished;
        let critique = '(no second bay is ready, so the debate had one voice)';
        if (other) {
          log(other.name.toLowerCase(), 'debate · reviewing', 'cy');
          critique = await runAgent({ task, prompt: `Task: ${prompt}${words()}\n\nAnother agent answered:\n${first}\n\nCritique it: what is wrong, missing or risky? Be specific and short.`, source: sourceForBay(other.id), actor: other.name.toLowerCase(), signal: ac.signal, depth: 2 });
          task.steps.push({ who: other.name, text: critique });
        }
        task.output = await runAgent({ task, prompt: `Task: ${prompt}${words()}\n\nYour first answer:\n${first}\n\nA reviewer said:\n${critique}\n\nFix what is right in the review and give the final answer.`, source, model, actor, signal: ac.signal, depth: 1 });
        await lastLook(actor, why);
      } else if (mode === 'architect') {
        // the strong model thinks, the local one acts: only the task text, the project map and the result go out
        const { projectMap } = await import('./toolscript.js');
        const dir = (prompt.match(/[A-Za-z]:\\[^\s"'<>|]+|\/(?:home|mnt|opt|srv)\/[^\s"']+/) || [])[0];
        let map = ''; try { if (dir && fs.statSync(dir).isDirectory()) map = `\n\nThe project:\n${projectMap(dir, { focus: prompt.slice(0, 300), max: 14000 })}`; } catch { /* not a folder */ }
        const pod = pods.value.items.find((p) => p.name === (podName || 'seravex')) || null;
        let plan = null;
        try {
          task.note = 'planning with a premium model';
          plan = await askPremium({ role: 'plan', actor, signal: ac.signal, question: `Another agent with file and command tools will carry this out on a Windows PC. Task: ${prompt}${map}` });
          task.steps.push({ who: `${plan.name} · plan`, text: plan.text });
        } catch (e) { if (ac.signal.aborted) throw e; log(actor, `no premium plan: ${e.message}`, 'ye'); }
        task.note = '';
        let out = await runAgent({ task, prompt: plan ? `Task: ${prompt}\n\nA plan from ${plan.name}. Follow it where it holds up; the files on this PC decide, not the plan:\n${plan.text}\n\nDo the work, check it, then report what you changed and how you checked it.` : prompt, source, model, pod, actor: pod?.name || actor, signal: ac.signal });
        task.steps.push({ who: pod?.name || b.name, text: out });
        const why = task.unfinished; let twice = false;
        if (plan) try {
          task.note = 'review by a premium model';
          const rv = await askPremium({ who: plan.who === 'claude' ? 'gemini' : 'claude', role: 'review', actor, signal: ac.signal, question: `Task: ${prompt}\n\nThe agent reports:\n${out.slice(0, 20000)}\n\nReply with exactly "OK" when nothing important is wrong or missing; otherwise list what must be fixed.` });
          task.steps.push({ who: `${rv.name} · review`, text: rv.text }); task.note = '';
          if (!/^\W*ok\b/i.test(rv.text)) { twice = true; out = await runAgent({ task, prompt: `Task: ${prompt}${words()}\n\nYou reported:\n${out}\n\n${rv.name} reviewed your report and says:\n${rv.text}\n\nCheck each point against the real files, fix what is right, then give the final report.`, source, model, pod, actor: pod?.name || actor, signal: ac.signal, depth: 1 }); }
        } catch (e) { if (ac.signal.aborted) throw e; }
        task.note = ''; task.output = out;
        if (twice) await lastLook(pod?.name || actor, why);
      } else if (mode === 'pipeline') {
        let carry = '', open = '';
        for (const name of ['builder', 'tester', 'docs']) {
          const pod = pods.value.items.find((p) => p.name === name && p.on !== false);
          if (!pod) continue;
          log(pod.name, `pipeline stage · ${name}`, 'ye');
          if (task.gate?.passed) task.gate.passed = null;      // this stage may change what passed
          pod.runs = (pod.runs || 0) + 1; pod.working = 1; pods.save();
          try {
            const out = await runAgent({ task, prompt: carry ? `Task: ${prompt}${words()}\n\nThe previous stage reported:\n${carry}\n\nDo your part (${pod.role.toLowerCase()}).` : prompt, source, model, pod, actor: pod.name, signal: ac.signal });
            task.steps.push({ who: pod.name, text: out });
            carry = out;
            if (task.unfinished && task.unfinished !== CHECK_FAILS) open ||= `${pod.name}: ${task.unfinished}`;      // a check that fails is run again by the next stage
          } finally { pod.working = 0; pods.save(); }
        }
        task.output = carry; if (open) task.unfinished = open;
      } else {
        const pod = podName ? pods.value.items.find((p) => p.name === podName) : null;
        task.output = await runAgent({ task, prompt, source, model, pod, actor: pod?.name || actor, signal: ac.signal, query });
      }
      // out of steps or a check that still fails: the work may be useful, but it is not done
      task.status = task.unfinished ? 'unfinished' : 'done';
      log(actor, `task ${task.status} · ${task.unfinished ? `${task.unfinished} · ` : ''}${task.toolCalls} tool calls`, task.unfinished ? 'ye' : 'gr');
      audit(actor, `task ${task.status}`, `${task.id} · ${task.toolCalls} tool calls${task.unfinished ? ` · ${task.unfinished}` : ''}`);
    } catch (err) {
      task.status = ac.signal.aborted || /stopped|emergency/.test(err.message) ? 'stopped' : 'failed';
      task.error = err.message;
      log(actor, `task ${task.status} · ${err.message}`.slice(0, 200), 're');
    } finally {
      task.finishedAt = new Date().toISOString();
      running.delete(task.id); closing.delete(task.id);
      tasksDirty = true;
      bus.emit('task-done', task);
    }
  })();
  return task;
}

export function stopTask(id) {
  const ac = running.get(id);
  if (!ac) return false;
  ac.abort();
  return true;
}
/* The owner corrects a running task: the words go into the message its agent reads next. */
export function sayTask(id, text, who = 'owner') {
  const t = getTask(id), s = String(text || '').trim(), no = (status, m) => { throw Object.assign(new Error(m), { status }); };
  if (!t) no(404, 'unknown task');
  if (!s) no(400, 'say what should change');
  if (!running.has(id) || closing.has(id)) no(409, 'that task has just finished');
  (t.said ||= []).push({ at: new Date().toISOString(), text: s.slice(0, 8000), seen: false });
  tasksDirty = true;
  audit(who, 'task corrected', `${id} · ${s.slice(0, 160)}`);
  log(who, `says · ${s.slice(0, 160)}`, 'ye');
  return t;
}
export function stopAll() { for (const ac of running.values()) ac.abort(); }

export function waitTask(id) {
  return new Promise((resolve) => {
    const t = tasksStore.value.items.find((x) => x.id === id);
    // not running and not in the list any more (the list keeps 100): nothing will ever report it
    if (!running.has(id)) return resolve(t || { id, status: 'failed', output: '', error: 'that task is no longer in the list' });
    const on = (done) => { if (done.id === id) { bus.off('task-done', on); resolve(done); } };
    bus.on('task-done', on);
  });
}

export const tasks = (n = 50) => tasksStore.value.items.slice(0, n);
export const getTask = (id) => tasksStore.value.items.find((t) => t.id === id);
export const liveCount = () => running.size;
export const runningTasks = () => tasksStore.value.items.filter((t) => running.has(t.id));

export function acceptTask(id) {
  const t = getTask(id);
  if (!t) throw new Error('unknown task');
  t.accepted = true;
  tasksDirty = true;
  audit('owner', 'hand-off accepted', id);
  return t;
}

export function recruit({ name, role, tools, klass, class: cls, personality, bay, model }) {
  const n = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, 24).replace(/-+$/, '') || 'specialist';
  if (pods.value.items.some((p) => p.name === n)) throw new Error(`a pod named ${n} already exists`);
  const pod = { id: n, name: n, role: String(role || 'helps the crew').slice(0, 120), color: 'var(--violet)', tools: Array.isArray(tools) && tools.length ? tools.filter((t) => TOOL_NAMES.includes(t)) : ['read_file', 'write_file', 'list_dir', 'run_command', 'web_search', 'fetch_url'], runs: 0, on: true,
    class: String(klass || cls || '').slice(0, 40), personality: String(personality || '').slice(0, 600), bay: bay || null, model: model || null, beliefs: [] };
  pods.value.items.push(pod);
  pods.save();
  audit('owner', 'pod recruited', `${pod.name} · ${pod.role}`);
  log(pod.name, 'pod recruited · harness attached', 'ye');
  return pod;
}

export function updatePod(id, patch) {
  const p = pods.value.items.find((x) => x.id === id);
  if (!p) throw new Error('unknown pod');
  if (patch.on !== undefined) p.on = Boolean(patch.on);
  if (patch.role !== undefined) p.role = String(patch.role).slice(0, 120);
  if (Array.isArray(patch.tools)) p.tools = patch.tools.filter((t) => TOOL_NAMES.includes(t));
  if (patch.class !== undefined) p.class = String(patch.class).slice(0, 40);
  if (patch.personality !== undefined) p.personality = String(patch.personality).slice(0, 600);
  if (patch.bay !== undefined) p.bay = patch.bay || null;
  if (patch.model !== undefined) p.model = patch.model || null;
  if (patch.addBelief) { p.beliefs ||= []; p.beliefs.push({ id: 'bl_' + randomUUID().slice(0, 6), text: String(patch.addBelief).slice(0, 240), status: 'accepted', at: new Date().toISOString() }); }
  if (patch.belief?.id) {
    const b = (p.beliefs || []).find((x) => x.id === patch.belief.id);
    if (b && ['accepted', 'struck', 'proposed'].includes(patch.belief.status)) b.status = patch.belief.status;
    if (b && patch.belief.status === 'delete') p.beliefs = p.beliefs.filter((x) => x !== b);
  }
  pods.save();
  return p;
}

export function deletePod(id) {
  pods.value.items = pods.value.items.filter((p) => p.id !== id);
  pods.save();
}

/* Tool calls per minute over the last 5 minutes, from the harness log. */
export function toolRate() {
  const since = Date.now() - 5 * 60_000;
  const n = logStore.value.items.filter((r) => r.at >= since && r.cls === 'cy' && / · /.test(r.msg)).length;
  return Math.round(n / 5);
}

/* Ratings on finished work feed the pod's taste profile. */
export function rateTask(id, stars) {
  const t = getTask(id);
  if (!t) throw new Error('unknown task');
  const n = Math.max(1, Math.min(5, Math.round(Number(stars) || 0)));
  t.rating = n;
  tasksDirty = true;
  if (n <= 2) tether({ kind: 'rate', key: id, what: tried(t), goal: t.goal, why: `the owner gave it ${n} of 5 stars` });
  else { untether({ kind: 'rate', key: id }); if (n >= 4) worked(t); }
  const pod = t.pod && pods.value.items.find((p) => p.name === t.pod);
  if (pod) { pod.ratings = [...(pod.ratings || []), n].slice(-50); pods.save(); }
  return t;
}
