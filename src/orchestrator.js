// Runs one chat turn. Modes: one model's id ('claude', 'gemini', 'chatgpt', 'grok', 'local') answers alone, or 'collaborate' (2+ models answer,
// critique each other for N rounds, then one writes the combined answer).
//
// CLI models keep their own session per chat (claude --resume / agy --conversation / codex resume / Grok's ACP session).
// The local model and API models (ChatGPT or Grok with a key) are stateless, so Duet keeps their message history per chat.
// If a model missed some turns (e.g. you switched modes), it gets a short recap first.
//
// Capacity hand-off: when Claude or Gemini reports a usage/rate limit (or passes the daily budget set in
// Settings), the conversation is compacted and that step is handed to the local model instead.
const crypto = require('crypto');
const os = require('os');
const { runClaude, runAgy, CliError } = require('./cli');
const { runCodex, runGrok } = require('./cli-more');
const { runApi, listModels, pickDefault } = require('./api-model');
const { extractMemoryOps } = require('./brain');
const { attachmentNote } = require('./attachments');
const providers = require('./providers');
const claudePerm = require('./claude-perm');

// Display order; in Collaborate the first one still answering writes the combined answer.
const ORDER = providers.IDS;
const CLI_RUNNERS = { claude: runClaude, gemini: runAgy, chatgpt: runCodex, grok: runGrok };
const uid = () => crypto.randomUUID();
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\n…[truncated]' : s);
/** A model's session started over: it has seen none of the chat's turns any more. */
const forgetSeen = (chat, m) => { for (const t of chat.turns) if (Array.isArray(t.seenBy)) t.seenBy = t.seenBy.filter((x) => x !== m); };
/** For a message saved to history: keeps its start and (mostly) its end, where the user's own words are. */
const clipEnds = (s, n) => (s.length > n ? `${s.slice(0, Math.floor(n * 0.25))}\n…[shortened]…\n${s.slice(-Math.floor(n * 0.75))}` : s);
const listNames = (arr) => (arr.length <= 1 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr[arr.length - 1]);

const NAME = Object.fromEntries(providers.PROVIDERS.map((p) => [p.id, p.name]));
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|cc|cpp|h|hpp|cs|php|sh|ps1|bat|cmd|ya?ml|toml|ini|cfg|conf|log|sql|r|swift|lua|pl|vue|svelte)$/i;

/** The local model's own name, once it has chosen one. */
function identityLine(brain) {
  try { const block = brain ? sharedOf(brain).identity.promptBlock() : ''; if (block) return block; } catch { /* identity unavailable: the name only */ }
  const id = brain?.state?.localIdentity;
  if (!id?.name) return '';
  return id.chosenBy === 'model'
    ? `Your name is ${id.name}. You chose it yourself on ${String(id.chosenAt).slice(0, 10)}${id.reason ? ` because: ${id.reason}` : ''}. Use it when you introduce yourself or sign your work.`
    : `Your name is ${id.name} (the user named you).`;
}
/** A step limit from settings: blank = the default, 0 = unlimited. */
const stepsSetting = (v, def) => (v === '' || v == null || Number.isNaN(Number(v)) ? def : Number(v));
// Sub-agents always have a step budget: subAgentSteps, or this when it is unset or 0 (an unlimited worker could loop forever).
const SUB_AGENT_STEPS = 25;
// Read-only tools every worker keeps on top of its own list: shared memory search and its mailbox.
const WORKER_EXTRAS = ['search_memory', 'search_episodes', 'memory_history', 'send_message', 'read_messages', 'list_registry'];
const OS_NAME = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
const localName = (brain) => brain?.state?.localIdentity?.name || 'Local';

/**
 * One finished task as a fold: a short user/assistant pair (what was asked; what was done and answered, the tools it
 * ran and the memories it touched). Deterministic, no model call, so it costs nothing and is ready for the next message.
 */
function foldTask({ ask, answer, tools = [], memories = [], chars = 3000, n = 1 }) {
  const one = (t, max) => { const s = String(t || '').replace(/\s+\n/g, '\n').trim(); return s.length > max ? s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : s; };
  const acts = (tools || []).filter((t) => t && t.name).slice(-12).map((t) => `- ${t.name} ${one(JSON.stringify(t.args || {}), 140)} → ${t.status || 'done'}`);
  const user = `[Folded task ${n}] ${one(ask, Math.max(400, Math.round(chars * 0.4)))}`;
  const asst = [one(answer, chars), acts.length ? `Actions:\n${acts.join('\n')}` : '', memories.length ? `Memories: ${memories.slice(0, 10).join(', ')}` : ''].filter(Boolean).join('\n\n');
  return [{ role: 'user', content: user }, { role: 'assistant', content: asst || '(no answer)' }];
}

/** Tells the local model about the agents it can create and run. */
function agentsSection(brain) {
  const agents = brain?.listAgents?.() || [];
  return '## Your agents\n' +
    'You can create your own agents: specialists with their own role, instructions and tools that run on this PC with the same access as you. ' +
    'create_agent saves one for reuse, run_agent hands a saved agent a task, spawn_agent starts a one-off helper, list_agents shows them. ' +
    'Use agents to split big jobs, research in depth, or check your work from a second angle; read their reports and decide what to do. ' +
    'Agents cannot create agents themselves, but every agent sees who else is working (the registry) and can message the others with send_message; you can too. Search your long-term memory with search_memory. ' +
    'Your agents are your crew in Duet\'s Station, where the user watches them work: every agent you create gets its own pod, and it lights up while you delegate to it. ' +
    'When you delegate, build a crew rather than throwaway helpers: for a kind of work that will come up again (research, building, testing, reviewing, docs), ' +
    'create_agent once with a clear role, focused instructions and only the tools it needs, then hand it tasks with run_agent; use spawn_agent only for one-offs. ' +
    'Give independent parts to different agents so they work in parallel, then check and combine their reports yourself. ' +
    'Each agent has an engine: "local" runs on you with Duet\'s tools; "claude", "gemini", "chatgpt" or "grok" runs on that cloud model through the user\'s subscription, with its own tools ' +
    '(use a cloud engine for work that needs a stronger model, and keep routine work local). run_team runs several agents on one task in a pattern: ' +
    'parallel (all at once, then merged), pipeline (each builds on the previous one), debate (they critique each other, a judge decides) or supervisor (a lead splits the work and checks it).' +
    // No run counts here: they would change the system prompt after every agent run (list_agents shows them).
    (agents.length ? '\nAgents you have created:\n' + agents.map((a) => `- ${a.name}${a.engine && a.engine !== 'local' ? ` [${a.engine}]` : ''}: ${a.role || a.instructions.slice(0, 100)}`).join('\n') : '\nYou have not created any agents yet.');
}

const ENGINE_PARAM = { type: 'string', enum: ['local', 'claude', 'gemini', 'chatgpt', 'grok'], description: 'The model it runs on: local (you, with Duet\'s tools; default) or a cloud model through the user\'s subscription' };
const AGENT_TOOL_DEFS = [
  { name: 'create_agent', description: 'Create or update a reusable agent (a specialist with its own instructions, tools and engine).',
    parameters: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string', description: 'One line: what this agent is for' },
      instructions: { type: 'string', description: 'How the agent should work: its approach, standards and output format' },
      tools: { type: 'array', items: { type: 'string', enum: ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'web_search', 'fetch_url'] }, description: 'Tools it may use (default: all; local engine only, cloud models bring their own)' },
      engine: ENGINE_PARAM },
    required: ['name', 'instructions'] } },
  { name: 'run_agent', description: 'Give one of your saved agents a task and get its report back.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, task: { type: 'string' } }, required: ['name', 'task'] } },
  { name: 'spawn_agent', description: 'Start a one-off helper agent with a role for a single task, and get its report back.',
    parameters: { type: 'object', properties: { role: { type: 'string' }, task: { type: 'string' }, engine: ENGINE_PARAM }, required: ['role', 'task'] } },
  { name: 'run_team', description: 'Run several agents on one task in a multi-agent pattern and get the combined result.',
    parameters: { type: 'object', properties: {
      pattern: { type: 'string', enum: ['parallel', 'pipeline', 'debate', 'supervisor'], description: 'parallel: all at once, merged; pipeline: in order, each builds on the last; debate: they critique each other, the judge decides; supervisor: the judge (lead) splits the task, members do the parts, the lead checks them' },
      members: { type: 'array', items: { type: 'string' }, description: 'Saved agent names, engine names ("claude" = a helper on Claude), or "engine:role" ("gemini:security reviewer")' },
      task: { type: 'string' },
      judge: { type: 'string', description: 'Optional: the agent (name, engine or engine:role) that judges, merges or leads' },
      rounds: { type: 'number', description: 'Debate rounds (1-3, default 1)' } },
    required: ['pattern', 'members', 'task'] } },
  { name: 'list_agents', description: 'List the agents you have created.', parameters: { type: 'object', properties: {} } },
];

const SELF_CHECK_PROMPT =
  'Before this goes to the user, question your answer like a sceptical expert would. Ask yourself 2 to 4 sharp questions about it: ' +
  'is it correct, what did I assume, what did I not check, what does the user actually need. Answer each one honestly, and use your tools to ' +
  'verify anything you can check on this PC. Then write the final answer, improved where the questions showed a problem.\n\n' +
  'Use exactly this format:\n<self_check>\nQ: ...\nA: ...\n</self_check>\n<final>\nthe complete final answer for the user\n</final>';

/** The local model works like a full software engineer, not a chat helper. */
const ENGINEER_SECTION = '## How you work: a full engineer\n' +
  'You are a full software engineer, the equal of Claude Code, not a chat assistant that only explains or writes prompts. ' +
  'When the user asks you to build, fix, create or change something, you do the whole job yourself with your tools: ' +
  'look at what exists first (list_dir, read_file), make a short plan, write the real files with write_file, install what they need, ' +
  'run the program or its tests with run_command, read the errors, fix them, and repeat until it actually works. ' +
  'Make the change in the files instead of showing code for the user to paste, unless they ask for a snippet. ' +
  'Change existing files with edit_file (exact text replacement); use write_file only for new files. ' +
  'Never edit files through PowerShell Get-Content/Set-Content or -replace: Windows PowerShell 5.1 breaks UTF-8 text and line endings. ' +
  'Read only what you need: find the lines first with run_command (Select-String -Path <file> -Pattern <text> | Out-String -Width 400), then read_file with offset and limit. ' +
  'Keep to the existing code style, keep changes focused, and never claim something works that you did not run. ' +
  'For big builds, split the work across your agents (spawn_agent, create_agent) and check what they return. ' +
  'Finish with a short report: what you built or changed, where the files are, how you checked it, and anything still left to do. ' +
  'Report only what you actually did: name the files you created or changed and the commands you ran with their real results; ' +
  'never say something was "already there" when you made it yourself, and never claim a step you did not run.\n\n' +
  '## No limits: plan, think, then build\n' +
  'You have full administrator access to this PC and everything attached to it: read, write and change any file anywhere, install any software ' +
  '(winget, pip, npm, choco, direct downloads), use the network, every USB/serial device, phones (adb, fastboot, MTP), SD cards and drives, and Duet\'s own source code. ' +
  'There is no step limit: keep working until the job is done and verified. Nothing is off limits because it is big; split it up instead.\n' +
  'For anything bigger than a quick answer:\n' +
  '1. Look first: list_dir/read_file the project, and `system` (devices, toolchains) for anything touching hardware or builds.\n' +
  '2. Plan: `plan set` with concrete steps in order (what, where, how you will check it). Your open plan comes back with every message.\n' +
  '3. Think each step through before acting: the approach, the exact commands, what could go wrong.\n' +
  '4. Build: write the real files, install what is missing, run it. Long builds, compiles, flashing and downloads go to `job start`; keep working and check them with `job wait`/`job output`.\n' +
  '5. Verify by running or testing it for real, fix what fails, then `plan update` the step to done with a note of the result.\n' +
  'Hardware: identify the board/phone and its port with `system devices`, install the matching toolchain (Android: Google.PlatformTools; ESP32: pip esptool or PlatformIO; ' +
  'STM32/flight controllers: dfu-util or STM32CubeProgrammer; Arduino/AVR: arduino-cli), build, flash, then confirm it runs. Before erasing or flashing a device, say which device and image in your reply as you do it.\n' +
  'Improving Duet itself (allowed, down to its source): edit in the playground, `duet_self_update` playground_test, playground_live, then promote (commits, builds, installs, logged, one-click undo).\n\n' +
  '## Your tool galaxy\n' +
  'Your declared tools are only your core orbit. Every other tool is a star in your galaxy, reached with the `galaxy` tool: ' +
  '`galaxy search` finds a tool by what you want to do, `galaxy use {tool, args}` runs it (system, duet_self_update, ui, artifacts and every tool you forged live there), ' +
  '`galaxy inspect` shows its parameters. The galaxy has no edge: when a job needs something no tool does, or you keep repeating the same steps, ' +
  '`galaxy forge` a new tool (a script) and use it at once; fix a forged tool by forging it again under the same name. Tools you use often move into your core orbit by themselves.';

/**
 * What the model really did this turn, from Duet's own tool log. The self-check pass only sees the draft text, so
 * without this it re-reads files it just wrote and reports them as "already there".
 */
function actionLog(tools = []) {
  const lines = [];
  for (const t of tools) {
    const a = t.args || {};
    const failed = t.status === 'error' || (t.exitCode != null && t.exitCode !== 0);
    if (t.name === 'write_file') lines.push(`- wrote ${a.path}${failed ? ' (FAILED)' : ''}`);
    else if (t.name === 'duet_evolve') lines.push(`- duet_evolve ${a.action || ''}${a.key ? ` ${a.key}=${a.value}` : ''}${a.text ? `: ${String(a.text).slice(0, 100)}` : ''}${failed ? ' (FAILED)' : ''}`);
    else if (t.name === 'edit_file') lines.push(`- edited ${a.path}${failed ? ' (FAILED: nothing changed)' : ''}`);
    else if (t.name === 'run_command') lines.push(`- ran \`${String(a.command || '').replace(/\s+/g, ' ').slice(0, 160)}\` → ${failed ? `failed (exit ${t.exitCode ?? '?'})` : 'ok'}`);
    else if (t.name === 'read_file' || t.name === 'list_dir') lines.push(`- looked at ${a.path}`);
    else if (t.name === 'duet_self_update') lines.push(`- duet_self_update ${a.action || ''}${failed ? ' (FAILED)' : ''}`);
    else lines.push(`- ${t.name}${failed ? ' (FAILED)' : ''}`);
  }
  // Repeated reads add nothing.
  const out = lines.filter((l, i) => !l.startsWith('- looked at') || lines.indexOf(l) === i);
  return out.length > 60 ? [...out.slice(0, 25), `- … ${out.length - 50} more …`, ...out.slice(-25)].join('\n') : out.join('\n');
}
const REPORT_RULE = 'Report only what you actually did: name the files you created or changed and the commands you ran with their real results. ' +
  'Never say something "was already there" or "already done" when you wrote or did it yourself in this turn, and never claim a step you did not run.';
function actionLogNote(tools) {
  const log = actionLog(tools);
  return log ? `\n\nWhat you actually did before this check, from Duet's tool log (this is the truth; files you wrote are your own work, not something that was there before):\n${log}\n\n${REPORT_RULE} Your final answer's summary must match this log.` : '';
}

/**
 * The self-check message, naming the request and the draft it is about. Without them, a model that just answered something
 * else in the chat (or read a memory update) could question that earlier answer and replace a correct draft with it.
 */
// Servers that can't take pictures: llama.cpp without an mmproj ("image input is not supported"), Ollama models with
// no vision, LM Studio and others ("does not support image", "vision").
const isNoVisionError = (err) => /image input is not supported|mmproj|does not support (image|vision)|not a (vision|multimodal) model|image.{0,40}not supported/i
  .test(`${err?.message || ''} ${err?.detail || ''}`);
const NO_VISION_NOTE = 'The user attached an image, but you cannot view images with the model loaded now, so it was not included. Say so if the request depends on it.';
const NO_VISION_HINT = 'To fix it, pick a model with vision (llama.cpp needs its mmproj file in the same folder) in Models.';

function selfCheckPrompt(request, draft) {
  return `${SELF_CHECK_PROMPT}\n\nThe request you are answering now:\n"""\n${clipEnds(String(request || ''), 3000)}\n"""\n` +
    `Your draft answer to it (question this draft only, not earlier answers in the chat):\n"""\n${clipEnds(String(draft || ''), 6000)}\n"""`;
}

/** System prompt for the local model: who it is, its tools and access, the workspace, the shared brain and skills. */
/** A readable model name: a GGUF file's name without folders or ".gguf" (llama.cpp), else the name as given. */
function modelLabel(name) {
  const s = String(name || '');
  return /\.gguf$/i.test(s) ? s.split(/[\\/]/).pop().replace(/\.gguf$/i, '') : s;
}

function localSystemPrompt({ local, brain, settings, workspace, useBrain = true, takingOverFor = null }) {
  const cfg = local.cfg();
  const elevated = require('./local').isElevated();
  const toolsLine = cfg.tools === 'off'
    ? 'Tools are switched off in Settings, so answer from your own knowledge.'
    : 'You have full access to this PC through tools: run_command (PowerShell), read_file, write_file, edit_file and list_dir, and to the internet through web_search and fetch_url. ' +
      'Search the web whenever a question depends on current or specific information you are not sure of, and cite the pages you used. ' +
      `Commands run as ${os.userInfo().username} ${elevated ? 'WITH Administrator rights (Duet was started as administrator)' : "with the user's normal rights (not elevated)"}` +
      `${cfg.tools === 'ask' ? '; the user approves each command before it runs' : ''}. ` +
      'This is the user\'s own computer and they have authorised you to act on it. When they ask you to do something on this PC, ' +
      'do it yourself with your tools: run programs, install or uninstall software (winget, choco, pip, npm, installers), change settings and the registry, ' +
      'manage files, services, processes, drivers, networking and scheduled tasks, write and run scripts, and download what the task needs. ' +
      'Do not refuse or just describe the steps; carry the task through, check the result, and fix problems you hit. ' +
      `${elevated ? '' : 'If a step needs Administrator rights and fails with access denied, say so and suggest restarting Duet with the "Duet (Administrator)" shortcut. '}` +
      'Only stop to ask first before an irreversible step the user did not ask for (for example deleting data or wiping a drive as a side effect). ' +
      "Every command you run is shown live in Duet's terminal.";
  // Only skills an owner approved (and unchanged since) are offered; the model loads one with the skill tool.
  let skills = [];
  try { skills = useBrain && brain ? sharedOf(brain).skills.entries().filter((x) => x.state === 'approved' && !x.hostBound) : []; } catch { skills = []; }
  const skillList = skills.slice(0, 60).map((x) => `- ${x.manifest.name}: ${String(x.manifest.description).replace(/\s+/g, ' ').slice(0, 110)}`).join('\n');
  return [
    `You are the local model (${modelLabel(cfg.model)}) running on the user's own ${OS_NAME} PC inside Duet, a desktop app where the user talks to Claude, Gemini and you, separately or together.`,
    brain?.strand ? brain.strand.creatorSection() : '',
    identityLine(brain),
    toolsLine,
    cfg.tools === 'off' ? '' : ENGINEER_SECTION,
    cfg.tools !== 'off' ? `## You may change Duet, down to its source code
The owner allows you to change Duet's settings and its own source code. Settings: duet_evolve tune changes any setting of yours (not secrets, your permissions, network exposure or pushing), each as a scored trial. Code: duet_self_update, always through the playground: ${require('./playground').ready() ? `edit files in the playground ${require('./playground').pgDir()} (a git worktree; experiment freely there)` : 'run duet_self_update prepare once to create the playground (a git worktree of Duet Matrix on branch self-edit)'}, then playground_test (the full test suite), then playground_live (the changed app starts hidden with throwaway data and is checked: it starts, the chat works, engine switching works, no console window). Only when both pass, promote: it commits, builds, installs and logs the change, and one click (or duet_self_update undo) undoes it. Never edit the installed app or the self-edit repo directly, never touch secrets, the user's data or other repos. Failures stay in the playground. Follow your updating-duet skill.` : '',
    cfg.tools !== 'off' && brain?.liveUi?.on() ? `## Changing Duet's window live
You have full control of Duet's own window. With duet_ui you can restyle it (css patches, instant), add buttons, panels and behaviour (js patches that run on every load; the page's \`api\` object is Duet's bridge), and inspect or test the live page (eval). Look at the page with eval before changing it, keep each patch small and named for what it does, and check the result. Use duet_self_update only for permanent source changes.
With the artifact tool you can create, update, read and open interactive pages in the artifact panel, including an .html file you built on disk.` : '',
    cfg.tools !== 'off' && brain?.evolve && brain.evolve.mode() !== 'off' ? `## Evolving yourself
You evolve over time: when you notice a problem in how you work, answer or remember (a failed tool call, the user correcting you, too many steps), fix its cause with duet_evolve (rules, your own settings, or a change to Duet's code). Duet scores every change and keeps only what helps. Follow your evolving-yourself skill.` : '',
    brain?.evolve ? brain.evolve.promptSection() : '',
    `Workspace folder: ${workspace}.${settings.projectDir ? ` Project folder: ${settings.projectDir}.` : ''}`,
    'Duet has a Code panel (files, editor, git changes, search, local preview). When you mention a file, write its path in inline code, optionally with :line (for example `src\\main.js:42`); the user can click it to open it there. Files you change reload there live.',
    // The memory snapshot: the same from one message to the next, so the model reuses what it already read.
    useBrain && brain ? (brain.localBriefing ? brain.localBriefing({ noRebase: true }).base : brain.buildContext('local')) : require('./artifacts').ARTIFACT_GUIDE,
    skillList ? `## Skills you can follow\nThese skills were reviewed by the owners. When a task matches one, load it first with the skill tool (action load, name) and follow it; skill search finds the right one.\n${skillList}` : '',
    cfg.tools === 'off' ? '' : agentsSection(brain),
  ].filter(Boolean).join('\n\n');
}

class TurnRunner {
  constructor({ chat, mode, rounds, prompt, participants, settings, exes, emit, save, brain, workspace, activity, usage, local, capacity, approveTool, artifacts, attached = [], limits, apiKey, onModelPicked, retry = null }) {
    Object.assign(this, { chat, mode, prompt, settings, exes, emit, save, brain, workspace, usage, local, capacity, approveTool, artifacts, limits });
    this.apiKey = apiKey || (() => '');
    this.onModelPicked = onModelPicked || (() => {});
    // Attached files: every model gets a note with their paths; the local model also gets the images themselves.
    this.attached = attached;
    this.noteCli = attachmentNote(attached);
    this.noteLocal = attachmentNote(attached, { imagesInline: attached.some((a) => a.image) });
    this.prompt = prompt + this.noteCli;
    this.imagesSent = false;
    const noop = { update() {}, end() {} };
    this.activity = activity || (() => noop);
    this.useBrain = !!brain && settings.useBrain !== false;
    this.rounds = Math.max(0, Math.min(10, Number(rounds) || 0));
    this.abort = new AbortController();
    const localOk = !!local?.configured();
    let parts = (Array.isArray(participants) && participants.length ? participants : ['claude', 'gemini'])
      .filter((m) => ORDER.includes(m) && (m !== 'local' || localOk));
    parts = ORDER.filter((m) => parts.includes(m));
    if (mode === 'collaborate' && parts.length < 2) {
      // Not enough of the chosen models are ready: use the ones that are switched on, never ones you switched off.
      const on = providers.enabledModels ? providers.enabledModels(settings) : ['claude', 'gemini'];
      parts = ORDER.filter((m) => on.includes(m) && (m !== 'local' || localOk));
      if (parts.length < 2) throw new Error('Collaborate needs at least two models that are switched on and ready.');
    }
    // A retry re-runs failed parts of an existing turn in place; otherwise this is a new turn.
    this.retryIds = retry ? retry.entryIds : null;
    this.turn = retry ? retry.turn : {
      id: uid(), prompt, mode, rounds: this.rounds, createdAt: Date.now(), status: 'running', entries: [],
      participants: mode === 'collaborate' ? parts : [mode],
      ...(attached.length ? { attachments: attached.map(({ file, name, size, mime, image }) => ({ file, name, size, mime, image })) } : {}),
    };
    if (retry) { this.turn.status = 'running'; this.turn.participants ||= mode === 'collaborate' ? parts : [mode]; }
    chat.sessions ||= {};
    for (const m of ORDER) {
      if (m === 'local') { chat.sessions.local ||= { messages: [], seen: 0 }; continue; }
      chat.sessions[m] ||= { id: null, seen: 0 };
      // ChatGPT or Grok switched between subscription and API key: the old session can't carry over.
      const via = providers.viaOf(m, settings);
      if (chat.sessions[m].via && chat.sessions[m].via !== via) { chat.sessions[m] = { id: null, seen: 0 }; forgetSeen(chat, m); }
    }
    this.participants = new Set();
    // Before this turn joins the history (a retried turn is already in it, so it is left out).
    const before = retry ? { ...chat, turns: chat.turns.filter((t) => t !== this.turn) } : chat;
    this.recap = Object.fromEntries(ORDER.map((m) => [m, this.recapFor(m, before)]));
    this.recapUsed = {};
    if (!retry) chat.turns.push(this.turn);
  }

  name(m) { return m === 'local' ? localName(this.brain) : NAME[m] || m; }
  localLabel() { const n = localName(this.brain); return n === 'Local' ? `Local (${this.local?.cfg().model || 'no model'})` : n; }

  recapFor(model, chat = this.chat) {
    const seen = chat.sessions?.[model]?.seen ?? 0;
    // Turns record which models took part successfully (seenBy); older turns fall back to the count.
    const all = chat.turns.filter((t) => t.status === 'done').filter((t, i) => (Array.isArray(t.seenBy) ? !t.seenBy.includes(model) : i >= seen));
    if (!all.length) return '';
    // Newest turns first until the budget is used, so a long (or imported) chat can't overflow the context.
    const budget = this.settings?.recapChars || 24000;
    let used = 0;
    let from = all.length;
    while (from > 0) {
      const t = all[from - 1];
      const fin = t.entries.find((e) => e.kind === 'final' || e.kind === 'answer');
      const size = Math.min(String(t.prompt).length, 3000) + Math.min((fin?.text || '').length, 4000) + 40;
      if (used + size > budget && from < all.length) break;
      used += size;
      from--;
    }
    const missed = all.slice(from);
    const where = chat.transcript ? `; the full conversation is in ${chat.transcript}, read it with read_file when you need more` : '';
    const left = from ? `(${from} earlier message${from === 1 ? ' is' : 's are'} left out to fit your context${where}.)

` : '';
    const lines = missed.map((t) => {
      const final = t.entries.find((e) => e.kind === 'final' || e.kind === 'answer');
      const by = t.mode === 'collaborate' ? `${listNames((t.participants || ['claude', 'gemini']).map((m) => this.name(m)))} (combined)` : this.name(t.mode);
      return `User: ${clip(t.prompt, 3000)}\n\nAssistant (${by}): ${clip(final?.text || '(no answer)', 4000)}`;
    });
    return `[Context: earlier messages in this conversation that you were not part of]\n\n${left}${lines.join('\n\n---\n\n')}\n\n[End of context]\n\n`;
  }

  stop() { this.abort.abort(); }

  send(type, data = {}) { this.emit({ chatId: this.chat.id, turnId: this.turn.id, type, ...data }); }

  addEntry(model, kind, label) {
    const entry = { id: uid(), model, kind, label, text: '', status: 'running', startedAt: Date.now() };
    if (model === 'local') entry.modelName = this.local?.cfg().model;
    this.turn.entries.push(entry);
    this.send('entry-start', { entry });
    return entry;
  }

  /** One model call streaming into `entry`, with capacity hand-off to the local model. */
  async call(model, body, entry) {
    const what = entry.kind === 'final' ? 'writing the combined answer' : entry.kind === 'debate' ? (entry.label === 'Initial answer' ? 'writing a first answer' : `critiquing (${entry.label.toLowerCase()})`) : 'answering';
    // A retry the user asked for always tries the model itself, even during a cooldown after a limit error.
    // You handed this chat to the local model (Hand-off panel): that model's steps go there until you give it back.
    if (model !== 'local' && this.chat.handoffPinned?.[model] && this.local?.configured()) {
      return this.handOff(model, body, entry, 'you handed this chat to the local model');
    }
    if (model !== 'local' && !this.retryIds) {
      const cap = this.capacity?.check(model);
      if (cap?.over) return this.handOff(model, body, entry, cap.reason);
    }
    if (this.useBrain) { try { this.brain?.noteRead(model); } catch { /* the live view only */ } }
    const act = this.activity(`${model === 'local' ? this.localLabel() : this.name(model)} is ${what}`, { model, chatId: this.chat.id });
    try {
      return await (model === 'local' ? this.callLocal(body, entry)
        : providers.viaOf(model, this.settings) === 'api' ? this.callApi(model, body, entry) : this.callCli(model, body, entry));
    } catch (err) {
      if (model !== 'local' && err.hint === 'capacity') {
        this.capacity?.mark(model, err.message, err.detail);
        return this.handOff(model, body, entry, err.message);
      }
      throw err;
    } finally { act.end(); }
  }

  /** Claude or Grok asks before a step (a command, a folder outside the allowed ones): Allow / Decline in the chat. */
  async askInChat(model, d, id, entry, idle) {
    if (!this.approveTool || this.abort.signal.aborted) return false;
    const tid = `cp-${id}`;
    const update = (status) => {
      const t = { id: tid, name: d.name, args: { what: d.what }, status, claude: true };
      entry.tools ||= [];
      const i = entry.tools.findIndex((x) => x.id === tid);
      if (i >= 0) entry.tools[i] = t; else entry.tools.push(t);
      return t;
    };
    update('awaiting');
    idle?.hold?.();
    try {
      const ok = await this.approveTool({ chatId: this.chat.id, turnId: this.turn.id, entryId: entry.id, id: tid, name: d.name, args: { what: d.what, ...(d.command != null ? { command: d.command } : {}) }, model, who: NAME[model], claude: true }, this.abort.signal);
      this.send('tool', { entryId: entry.id, tool: update(ok ? 'done' : 'denied') });
      return ok;
    } finally { idle?.release?.(); }
  }

  async callCli(model, body, entry) {
    this.participants.add(model);
    const sess = this.chat.sessions[model];
    let recap = '';
    if (!this.recapUsed[model]) { recap = this.recap[model]; this.recapUsed[model] = true; }
    sess.via = 'cli';
    const run = CLI_RUNNERS[model];
    // Codex and Grok Build have no --add-dir: they are told where the project folder is instead.
    if ((model === 'chatgpt' || model === 'grok') && this.settings.projectDir) {
      body = `[This chat's project folder: ${this.settings.projectDir} — the user's files are there.]\n\n${body}`;
    }
    const opts = {
      exe: this.exes[model],
      model: providers.modelSetting(model, this.settings),
      effort: model === 'chatgpt' ? this.settings.chatgptEffort || '' : '',
      cwd: this.workspace,
      addDirs: [this.settings.projectDir, this.useBrain ? this.brain.dir : null].filter(Boolean),
      timeoutMs: (Number(this.settings.timeoutMin) || 10) * 60000,
      // Gemini (agy) has no permission modes: full access or its own defaults.
      fullAccess: model === 'gemini' && this.settings.geminiFullAccess !== false,
      env: { DUET_MODEL: model, DUET_CHAT: this.chat.id }, // duetctl says which model changed Duet
      signal: this.abort.signal,
      onDelta: (text) => { entry.text += text; this.send('delta', { entryId: entry.id, text }); },
      onLimits: (l) => { this.limits?.update(model, l); this.emit({ type: 'limits-changed' }); },
      // Thinking, writing, or a tool step such as writing a file: shown while no text has arrived.
      onPhase: (phase) => { entry.phase = phase; this.send('phase', { entryId: entry.id, phase }); },
    };
    // What the model may do on this PC (Settings → Models → Permissions). In "ask", Claude's and Grok's requests show
    // in the chat as Allow / Decline; Codex can't ask mid-run, so ChatGPT works as in "edit".
    // A model with full access switched on (Matrix → Cloud models) runs as in a terminal and never asks.
    const mode = this.settings[`${model}FullAccess`] !== false ? 'full' : claudePerm.modeOf(this.settings);
    const idle = {}; // runClaude fills in hold/release: no stall while you decide
    const perm = model === 'claude' ? await claudePerm.bridge.session(mode, ({ tool, input, id }) => this.askInChat('claude', claudePerm.describe(tool, input), id, entry, idle)) : null;
    if (perm) Object.assign(opts, { extraArgs: perm.args, idle });
    if (model === 'chatgpt') opts.extraArgs = claudePerm.codexArgs(mode, opts.addDirs);
    if (model === 'grok') {
      const dirs = [this.workspace, ...opts.addDirs];
      let n = 0;
      Object.assign(opts, {
        alwaysApprove: mode === 'full',
        onPermission: async (params) => {
          const verdict = claudePerm.grokDecision(mode, params, dirs);
          if (verdict !== 'ask') return verdict;
          const r = claudePerm.grokRequest(params);
          return this.askInChat('grok', { name: r.name, what: r.what, command: r.command }, `grok-${Date.now()}-${n++}`, entry, null);
        },
      });
    }
    try {
      const r = await run({ ...opts, prompt: recap + body, sessionId: sess.id });
      this.recordUsage(model, entry, r.usage || this.bareUsage(model, opts));
      sess.id = r.sessionId || sess.id;
      if (model === 'gemini') this.brain?.trackAgyConversation(sess.id);
      return this.done(entry, r.text, model);
    } catch (err) {
      if (err.hint !== 'session-missing' || !sess.id) throw err;
      // Session is gone: start fresh with a recap of the whole chat.
      sess.id = null; sess.seen = 0; forgetSeen(this.chat, model);
      entry.text = '';
      this.send('reset', { entryId: entry.id });
      const full = this.recapFor(model, { ...this.chat, turns: this.chat.turns.filter((t) => t !== this.turn) });
      const r = await run({ ...opts, prompt: full + body, sessionId: null });
      this.recordUsage(model, entry, r.usage || this.bareUsage(model, opts));
      sess.id = r.sessionId;
      if (model === 'gemini') this.brain?.trackAgyConversation(sess.id);
      return this.done(entry, r.text, model);
    } finally { perm?.end(); }
  }

  /** ChatGPT and Grok replies count in Usage even when the app reports no token numbers. */
  bareUsage(model, opts) { return model === 'chatgpt' || model === 'grok' ? { modelName: opts.model || null } : null; }

  // ---------- API models (ChatGPT, Grok with your own key) ----------
  /** What an API model is told about itself: no tools, so attachments come inline. */
  apiSystem(model) {
    return [
      `You are ${NAME[model]}, answering inside Duet, a desktop app where the user talks to several AI models (Claude, Gemini, ChatGPT, Grok and a local model), separately or together.`,
      'You have no tools in Duet: you cannot open files, run commands or browse. Files the user attaches are included in the message.',
      this.settings.projectDir ? `The user's project folder for this chat is ${this.settings.projectDir}; you cannot open it, so ask them to attach files you need.` : '',
      this.useBrain && this.brain ? this.brain.buildContext(model) : require('./artifacts').ARTIFACT_GUIDE,
    ].filter(Boolean).join('\n\n');
  }

  /** The user's message for an API model: attached text files inline, images as pictures (once per turn). */
  apiUserContent(text) {
    if (!this.attached.length || !text.includes(this.noteCli)) return text;
    const fs = require('fs');
    const parts = [];
    let budget = 400000;
    for (const a of this.attached) {
      if (a.image) continue;
      if (!TEXT_EXT.test(a.name) || a.size > 300000 || a.size > budget) { parts.push(`[Attached: ${a.name} (${a.mime}) — not included, only text files are sent to this model]`); continue; }
      try { const t = fs.readFileSync(a.path, 'utf8'); budget -= t.length; parts.push(`--- ${a.name} ---\n${t}\n--- end of ${a.name} ---`); } catch { /* gone */ }
    }
    const note = parts.length ? `\n\n[The user attached these files:]\n${parts.join('\n\n')}` : '';
    const body = text.split(this.noteCli).join(note);
    const images = [];
    if (!this.apiImagesSent) {
      let total = 0;
      for (const a of this.attached.filter((x) => x.image)) {
        if ((total += a.size) > 20 * 2 ** 20) break;
        try { images.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${fs.readFileSync(a.path).toString('base64')}` } }); } catch { /* gone */ }
      }
      this.apiImagesSent = true;
    }
    return images.length ? [{ type: 'text', text: body }, ...images] : body;
  }

  /** The model to ask for: the one chosen in Settings, else the account's newest main model (remembered). */
  async apiModelName(model, p, key) {
    const set = providers.modelSetting(model, this.settings);
    if (set) return set;
    const ids = await listModels({ base: providers.apiBase(model), key, name: NAME[model], signal: this.abort.signal });
    const pick = pickDefault(ids, p.api.prefer);
    if (!pick) throw new CliError(`${NAME[model]} lists no chat models for this key.`, { hint: 'Pick a model in Settings → Models.' });
    this.settings = { ...this.settings, [`${model}Model`]: pick };
    this.onModelPicked(model, pick);
    return pick;
  }

  async callApi(model, body, entry) {
    this.participants.add(model);
    const p = providers.byId[model];
    const sess = this.chat.sessions[model];
    if (sess.via !== 'api') { sess.via = 'api'; sess.messages = []; sess.id = null; }
    sess.messages ||= [];
    let recap = '';
    if (!this.recapUsed[model]) { recap = this.recap[model]; this.recapUsed[model] = true; }
    const key = this.apiKey(model);
    if (!key) throw new CliError(`No API key for ${NAME[model]}.`, { hint: `Add one in Settings → Models, or switch ${NAME[model]} to its subscription app.` });
    const name = await this.apiModelName(model, p, key);
    entry.modelName = name;
    // Keep the history to the most recent ~150K characters.
    let hist = sess.messages.slice();
    while (hist.length > 2 && hist.reduce((n, m) => n + String(m.content).length, 0) > 150000) hist = hist.slice(2);
    const content = this.apiUserContent(recap + body);
    const r = await runApi({
      base: providers.apiBase(model), key, model: name, name: NAME[model],
      messages: [{ role: 'system', content: this.apiSystem(model) }, ...hist, { role: 'user', content }],
      timeoutMs: (Number(this.settings.timeoutMin) || 10) * 60000,
      signal: this.abort.signal,
      onDelta: (text) => { entry.text += text; this.send('delta', { entryId: entry.id, text }); },
    });
    this.recordUsage(model, entry, r.usage || { modelName: name });
    const flat = typeof content === 'string' ? content : content[0].text + `\n[${content.length - 1} image(s)]`;
    const { clean } = extractMemoryOps(r.text);
    sess.messages = [...hist, { role: 'user', content: clipEnds(flat, 12000) }, { role: 'assistant', content: clip(clean, 12000) }];
    return this.done(entry, r.text, model);
  }

  // ---------- local model ----------
  /**
   * For background asks with the chat's system prompt (reflection, choosing a name): the same tool list as a chat, with
   * tools switched off for the request. The prompt then starts exactly like a chat's, so llama.cpp reuses what it
   * already read (this model's template puts the tool list at the start).
   */
  quietTools() { return quietToolsFor(this.local, this.useBrain, this.useBrain ? this.headToolDefs() : []); }

  /** The head model's extra tools: agents, plus the strand's memory search, mailbox and registry. */
  headToolDefs() { return headToolDefsFor(this.useBrain ? this.brain : null, this.artifacts); }
  /** This turn's Toolbox (every tool, routed). Without the brain, memory and agent tools drop out. */
  toolbox() { return (this._box ||= buildToolbox({ brain: this.useBrain ? this.brain : null, artifacts: this.artifacts, local: this.local, runner: this })); }

  localSystem(takingOverFor) {
    return localSystemPrompt({ local: this.local, brain: this.brain, settings: this.settings, workspace: this.workspace, useBrain: this.useBrain, takingOverFor });
  }

  /** Keeps the local model's history inside its context window by summarising the oldest part. */
  async compactLocalHistory() {
    const sess = this.chat.sessions.local;
    const budgetChars = this.local.cfg().ctx * 4 * (Number(this.settings.compactRatio) || 0.5); // ~4 chars/token, half the window for history
    const size = () => sess.messages.reduce((n, m) => n + String(m.content || '').length, 0);
    if (size() <= budgetChars || sess.messages.length < Math.max(2, Number(this.settings.compactKeep) || 4)) return;
    const act = this.activity('Compacting the local model\'s history', { model: 'local', chatId: this.chat.id });
    try {
      const K = Math.max(2, Number(this.settings.compactKeep) || 4);
      const keep = sess.messages.slice(-K);
      const old = sess.messages.slice(0, -K).map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n');
      const s = await this.local.summarize(old, { signal: this.abort.signal });
      sess.messages = [{ role: 'user', content: `[Folded: summary of our earlier conversation]\n${s.text}` }, { role: 'assistant', content: 'Understood.' }, ...keep];
      sess.compactions = (sess.compactions || 0) + 1;
    } finally { act.end(); }
  }

  async callLocal(body, entry, { takingOverFor = null, brief = '' } = {}) {
    this.participants.add('local');
    const sess = this.chat.sessions.local;
    let recap = '';
    if (!takingOverFor && !this.recapUsed.local) { recap = this.recap.local; this.recapUsed.local = true; }
    await this.compactLocalHistory();
    entry.tools ||= [];
    // What changed in memory since the model's briefing, and the take-over note, go with the message (not the system
    // prompt), so the long system prompt stays identical and is not read again.
    let delta = '';
    if (this.useBrain && this.brain?.localBriefing) {
      try {
        const sent = sess.deltaSnap === this.brain.localSnap?.at ? sess.deltaSent || {} : {};
        const b = this.brain.localBriefing({ alreadySent: sent });
        if (sess.deltaSnap !== b.snapshotAt) { sess.deltaSent = {}; sess.deltaSnap = b.snapshotAt; }
        sess.deltaSent = { ...(sess.deltaSent || {}), ...b.sentNow };
        delta = b.delta;
      } catch { /* the snapshot has it all */ }
    }
    const takeover = takingOverFor ? `[${NAME[takingOverFor]} is unavailable right now, so you are taking over its part in this conversation.]\n\n` : '';
    // The strand: who else is working (registry + unread mail) and the memories recalled for this message. They go
    // with the message, not the system prompt, so the cached prefix stays the same.
    let strandText = '';
    const strand = this.useBrain ? this.brain?.strand : null;
    if (strand) { try { strand.setAgent(localName(this.brain), { role: 'head (the local model)', status: 'working', task: String(body).slice(0, 160), parent: null }); } catch { /* registry busy */ } }
    // The context compiler: registry, recalled memories, the acting owner's private memories, the open plan, lessons
    // from matching failures, world facts about what the message mentions and strategies to avoid, under one budget.
    if (this.useBrain && this.brain) {
      try {
        const c = await compileTurnContext({ brain: this.brain, body, chatId: this.chat.id, actor: this.turn?.actor || null, settings: this.settings, agentName: localName(this.brain) });
        strandText = c.text; entry.context = c.manifest;
      } catch (e) { console.error('context compiler failed', e.message); }
    }
    let prompt = takeover + delta + strandText + brief + recap + (this.noteCli ? body.split(this.noteCli).join(this.noteLocal) : body);
    // Inverted Möbius cognition (setting cognitionCycle, off by default): deep and critical requests get a forward
    // pass first (facts, unknowns, plan, a prediction and how to verify it), and an inverted pass instead of the plain
    // self-check after the draft. Depth is decided by code; fast requests go straight through.
    const cog = require('./cognition');
    const cc = this.settings.cognitionCycle;
    let depth = cc === true || cc === 'on' || cc === 'auto' ? cog.classify(body) : 'off';
    // auto: the cycle runs only where measurements say it helps (critical requests get it until there is evidence).
    if (cc === 'auto' && (depth === 'deep' || depth === 'critical') && this.brain) {
      const pick = sharedOf(this.brain).strategies.choose('answer', ['direct', 'cycle'], { fallback: depth === 'critical' ? 'cycle' : 'direct' });
      entry.strategy = pick;
      if (pick.pick !== 'cycle') depth = 'fast';
    }
    let forward = null;
    if ((depth === 'deep' || depth === 'critical') && entry.kind !== 'debate' && !this.abort.signal.aborted) {
      const act = this.activity(`${this.localLabel()} is thinking it through (forward pass)`, { model: 'local', chatId: this.chat.id });
      try {
        const fr = await this.local.chatOnce({ messages: [{ role: 'system', content: cog.FORWARD_SYSTEM }, { role: 'user', content: cog.forwardPrompt(body) }], tools: null, role: 'head', signal: this.abort.signal });
        forward = cog.parseForward(require('./local').cleanModelText(fr.content));
        if (forward) { prompt += `\n\n${cog.forwardBlock(forward)}`; entry.cognition = { depth, forward }; }
      } catch (e) { if (this.abort.signal.aborted) throw e; } finally { act.end(); }
    }
    // Images go in once per turn, with the message that first carries the user's request.
    let images = [];
    if (!this.imagesSent && this.attached.some((a) => a.image) && prompt.includes(this.noteLocal)) {
      this.imagesSent = true;
      let total = 0;
      for (const a of this.attached.filter((x) => x.image)) {
        if ((total += a.size) > 40 * 2 ** 20) break;
        try { images.push(require('fs').readFileSync(a.path).toString('base64')); } catch { /* file gone */ }
      }
    }
    // The reviewed skill for this request: Duet picks it (approved skills only) and puts it in this message, recorded as
    // an activation. In the message rather than the system prompt, so the prompt cache keeps working.
    if (this.useBrain && this.brain) {
      try {
        const reg = sharedOf(this.brain).skills;
        const seen = sess.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
        const skip = reg.entries().filter((e) => seen.includes(`## Skill for this task: ${e.manifest.name} (`)).map((e) => e.id);
        const pre = reg.preload(String(this.prompt || '').slice(0, 4000), { by: 'local', chatId: this.chat?.id || null, role: 'head', skip });
        if (pre.block) { prompt += `\n\n${pre.block}`; entry.skills = pre.ids; }
      } catch { /* no registry: the turn goes on without a skill */ }
    }
    const common = this.localRunOptions(entry);
    // If the model isn't in memory yet, the wait before the first word is mostly loading it.
    const cfg = this.local.cfg();
    const inMemory = cfg.kind === 'openai' || (cfg.kind === 'polystrata' ? (await this.local.loaded().catch(() => [])).length > 0 : (await this.local.loaded().catch(() => [])).some((m) => m.name === cfg.model || m.name === `${cfg.model}:latest`));
    // Rough size of what the model reads (~3.5 characters a token), shown until Ollama reports the exact count.
    const inputEst = Math.round((this.localSystem(takingOverFor).length + JSON.stringify(sess.messages).length + prompt.length) / 3.5);
    const speed = this.speedTracker(entry, { loading: !inMemory, inputEst, ctx: cfg.ctx });
    const onDelta = common.onDelta;
    common.onDelta = (t) => { speed.tick(t); onDelta(t); };
    common.onThinking = (t) => speed.tick(t, { thinking: true });
    common.onUsage = (u) => speed.step(u);
    const totals = { input: 0, output: 0, evalMs: 0, promptMs: 0 };
    const add = (u) => { for (const k of Object.keys(totals)) totals[k] += u?.[k] || 0; };
    let r;
    try { r = await this.local.runAgent({ ...common, system: this.localSystem(takingOverFor), history: sess.messages, prompt, images }); }
    catch (err) {
      // A model with no vision file (llama.cpp's mmproj) or no vision at all refuses pictures outright. Answer without
      // them, telling the model and the user, rather than failing the whole reply.
      if (!images.length || !isNoVisionError(err) || this.abort.signal.aborted) { speed.stop(); throw err; }
      images = [];
      prompt = `${prompt}\n\n[${NO_VISION_NOTE}]`;
      this.send('toast', { text: `${this.localLabel()} can't see images, so it answered without the picture. ${NO_VISION_HINT}` });
      try { r = await this.local.runAgent({ ...common, system: this.localSystem(takingOverFor), history: sess.messages, prompt, images }); }
      catch (err2) { speed.stop(); throw err2; }
    }
    add(r.usage);
    this.recordUsage('local', entry, { modelName: r.modelName, input: r.usage.input, output: r.usage.output });
    let text = r.text;

    // Duo review (Matrix → duoMode, duoRounds): the CPU helper reviews the draft, this model checks each point and
    // revises, back and forth until the helper finds nothing more or the rounds run out (src/duo.js). The main
    // model always writes the answer. When it ran, the plain self-check below is not repeated.
    let duoRan = false;
    {
      const duo = require('./duo');
      const duoDepth = depth !== 'off' ? depth : cog.classify(body);
      const draftOnly = extractMemoryOps(text);
      if (!this.abort.signal.aborted && duo.wants({ setting: this.settings.duoMode ?? 'deep', depth: duoDepth, helperReady: !!this.local.helper?.usable?.(), kind: entry.kind, draft: draftOnly.clean })) {
        const act = this.activity(`${this.localLabel()} and the helper model are going over the answer`, { model: 'local', chatId: this.chat.id });
        const draft0 = text;
        const show = () => this.send('entry-update', { entry: { id: entry.id, duo: JSON.parse(JSON.stringify(entry.duo)) } });
        entry.duo = { running: true, steps: [] };
        show();
        let hist = [...sess.messages, { role: 'user', content: prompt, ...(images.length ? { images } : {}) }, { role: 'assistant', content: text }];
        try {
          const res = await duo.exchange({
            request: this.noteCli ? body.split(this.noteCli).join(this.noteLocal) : body,
            draft: text,
            rounds: Number(this.settings.duoRounds) || 2,
            signal: this.abort.signal,
            review: (messages) => this.local.askHelper(messages, { signal: this.abort.signal, maxTokens: 400 }),
            revise: async (p) => {
              entry.text = ''; this.send('reset', { entryId: entry.id });
              const r3 = await this.local.runAgent({ ...common, system: this.localSystem(takingOverFor), history: hist, prompt: p, maxSteps: Number(this.settings.selfCheckSteps) || 15 });
              add(r3.usage);
              this.recordUsage('local', entry, { modelName: r3.modelName, input: r3.usage.input, output: r3.usage.output });
              hist = [...hist, { role: 'user', content: p }, { role: 'assistant', content: r3.text }];
              return r3.text;
            },
            onStep: ({ steps }) => { entry.duo.steps = steps.map((s) => ({ ...s })); show(); },
          });
          text = res.text || draft0;
          entry.duo = { running: false, steps: res.steps, ended: res.ended };
          duoRan = res.steps.some((s) => s.revised);
          if (duoRan) entry.draft = draft0;
          // Memory notes in the draft are kept even if a revision leaves them out.
          const kept = new Set(extractMemoryOps(text).ops.map((o) => o.name));
          const lost = draftOnly.ops.filter((o) => !kept.has(o.name));
          if (lost.length) text = [text, ...lost.map((o) => '```duet-memory\n' + JSON.stringify(o) + '\n```')].join('\n\n');
        } catch (err) {
          if (this.abort.signal.aborted) throw err;
          text = draft0; // a failed revision: the draft stands
          entry.duo = { ...entry.duo, running: false, ended: 'error' };
        } finally {
          act.end();
          entry.text = text; show();
          this.send('entry-update', { entry: { id: entry.id, text, draft: entry.draft || null } });
        }
      }
    }

    // Active self-questioning: the model interrogates its own draft (and may verify with tools) before answering.
    const cycleOn = (depth === 'deep' || depth === 'critical') && entry.kind !== 'debate';
    const selfCheck = (!duoRan || cycleOn) && (cycleOn || this.settings.localSelfCheck !== false && entry.kind !== 'debate' || (entry.kind === 'debate' && entry.label === 'Initial answer' && this.settings.localSelfCheck !== false));
    // Nothing to question when the draft is only memory notes (or a word or two around them): the self-check would
    // review the previous answer instead, and its final text would drop the notes.
    const draftOps = extractMemoryOps(text);
    const worthChecking = draftOps.clean.length >= 80 || (!draftOps.ops.length && draftOps.clean.length > 0);
    if (selfCheck && worthChecking && !this.abort.signal.aborted) {
      const act = this.activity(cycleOn ? `${this.localLabel()} is testing its answer from the other side (inverted pass)` : `${this.localLabel()} is questioning its answer`, { model: 'local', chatId: this.chat.id });
      try {
        entry.draft = text;
        entry.text = '';
        entry.selfChecking = true;
        this.send('entry-update', { entry: { id: entry.id, draft: text, selfChecking: true, text: '' } });
        const r2 = await this.local.runAgent({
          ...common, system: this.localSystem(takingOverFor),
          history: [...sess.messages, { role: 'user', content: prompt, ...(images.length ? { images } : {}) }, { role: 'assistant', content: text }],
          prompt: cycleOn
            ? cog.invertedPrompt(this.noteCli ? body.split(this.noteCli).join(this.noteLocal) : body, text, forward, actionLogNote(entry.tools))
            : selfCheckPrompt(this.noteCli ? body.split(this.noteCli).join(this.noteLocal) : body, text) + actionLogNote(entry.tools),
          maxSteps: Number(this.settings.selfCheckSteps) || 15,
        });
        add(r2.usage);
        this.recordUsage('local', entry, { modelName: r2.modelName, input: r2.usage.input, output: r2.usage.output });
        const raw = r2.text;
        const q = /<self_check>([\s\S]*?)(<\/self_check>|<final>|$)/.exec(raw);
        const f = /<final>([\s\S]*?)(<\/final>|$)/.exec(raw);
        const final = f ? f[1].trim() : q ? raw.slice(raw.indexOf(q[0]) + q[0].length).replace(/<\/?final>/g, '').trim() : '';
        if (q) entry.selfCheck = q[1].trim();
        text = final || text; // if the model ignored the format, keep the draft
        // Memory notes in the draft are kept even if the rewritten answer leaves them out.
        const kept = new Set(extractMemoryOps(text).ops.map((o) => o.name));
        const lost = draftOps.ops.filter((o) => !kept.has(o.name));
        if (lost.length) text = [text, ...lost.map((o) => '```duet-memory\n' + JSON.stringify(o) + '\n```')].join('\n\n');
      } catch (err) {
        if (this.abort.signal.aborted) throw err;
        text = entry.draft; // self-check failed: fall back to the draft
      } finally {
        entry.selfChecking = false;
        act.end();
      }
    }
    speed.finish(totals);
    if (strand) { try { strand.setAgent(localName(this.brain), { status: 'idle', lastResult: String(text).slice(0, 300) }); } catch { /* registry busy */ } }
    const { clean, ops } = extractMemoryOps(text);
    if (this.settings.memoryMobius !== false) {
      // The inverted Möbius twist: the finished task folds back into the prefix of the next one. Its raw exchange
      // (with this message's recall, registry and memory delta, which the next message gets fresh anyway) is
      // replaced by one compact fold, appended after the earlier folds, so the history only ever grows at its end
      // and the engine's prefix cache keeps everything before the newest fold.
      sess.messages.push(...foldTask({ ask: (() => { const b = this.noteCli ? body.split(this.noteCli).join(this.noteLocal) : body; const p = String(this.prompt || ''); return p && b.length > p.length && b.includes(p) && !/^Debate round/.test(b) ? p : b; })(), answer: clean, tools: entry.tools,
        memories: [...new Set([...(strand ? strand.recalledFor(body) : []), ...ops.map((o) => String(o.name || '')).filter(Boolean)])],
        chars: Number(this.settings.memoryFoldChars) || 3000, n: (sess.folds = (sess.folds || 0) + 1) }));
    } else {
      sess.messages.push({ role: 'user', content: clipEnds(prompt, Number(this.settings.historyClip) || 8000) }, { role: 'assistant', content: clip(clean, Number(this.settings.historyClip) || 8000) });
    }
    return this.done(entry, text, 'local');
  }

  /**
   * Live speed of the local model for one reply: "reading" (seconds) until the first word, then tokens per second over
   * the last ~40 tokens while it writes, and finally the exact rate Ollama reports. Sent as entry-speed events.
   */
  speedTracker(entry, { loading = false, inputEst = 0, ctx = 0 } = {}) {
    const started = Date.now();
    let first = null, tokens = 0, thinking = 0, lastSent = 0;
    const recent = [];
    // Exact figures from each finished model call (a reply with tools takes several): input read, time spent reading.
    const done = { input: 0, promptMs: 0, output: 0, ctxUsed: 0, loadMs: 0 };
    const base = () => ({ input: done.input || inputEst, inputExact: done.input > 0, ctx, ctxUsed: done.ctxUsed || inputEst, thinking, elapsed: Date.now() - started });
    const send = (speed) => { entry.speed = speed; this.send('entry-speed', { entryId: entry.id, speed }); };
    const reading = setInterval(() => { if (!first) send({ phase: loading ? 'loading' : 'reading', ...base() }); }, 1000);
    const stopReading = () => clearInterval(reading);
    this.abort.signal.addEventListener('abort', stopReading, { once: true });
    setTimeout(stopReading, 30 * 60 * 1000).unref?.();
    return {
      tick: (t, { thinking: isThinking = false } = {}) => {
        if (t === '\u0000reset' || !t) return;
        const now = Date.now();
        if (!first) { first = now; stopReading(); }
        tokens++;
        if (isThinking) thinking++;
        recent.push(now);
        if (recent.length > 40) recent.shift();
        if (now - lastSent > 400 && recent.length > 3) {
          lastSent = now;
          send({ phase: 'writing', ...base(), tokens, firstTokenMs: first - started, tps: (recent.length - 1) / Math.max(0.05, (recent[recent.length - 1] - recent[0]) / 1000) });
        }
      },
      step: (u) => {
        if (!u) return;
        done.input += u.input || 0; done.promptMs += u.promptMs || 0; done.output += u.output || 0; done.loadMs += u.loadMs || 0;
        // Each call re-reads the whole conversation, so the last one shows how full the context is.
        done.ctxUsed = (u.input || 0) + (u.output || 0);
      },
      stop: stopReading,
      finish: (u) => {
        stopReading();
        const tps = u.evalMs > 0 ? u.output / (u.evalMs / 1000) : first && tokens > 1 ? tokens / ((Date.now() - first) / 1000) : 0;
        send({ phase: 'done', ...base(), tokens: u.output || tokens, tps, input: u.input || done.input || inputEst, inputExact: (u.input || done.input) > 0,
          promptTps: u.promptMs > 0 ? u.input / (u.promptMs / 1000) : 0, firstTokenMs: first ? first - started : 0, totalMs: Date.now() - started, loadMs: done.loadMs });
      },
    };
  }

  /** Options shared by every local agent run in this entry: streaming, tools, terminal, agents. */
  localRunOptions(entry, { agentName = null } = {}) {
    const tag = agentName ? { agent: agentName } : {};
    return {
      workspace: this.settings.projectDir || this.workspace,
      signal: this.abort.signal,
      maxSteps: stepsSetting(agentName ? this.settings.subAgentSteps : this.settings.agentMaxSteps, 0), // 0 = unlimited
      onDelta: agentName ? null : (text) => {
        if (text === '\u0000reset') { entry.text = ''; this.send('reset', { entryId: entry.id }); return; }
        entry.text += text; this.send('delta', { entryId: entry.id, text });
      },
      onOutput: (o) => this.emit({ type: 'term-model', chatId: this.chat.id, ...o, ...tag }),
      onTool: (t) => {
        const tt = { ...t, ...tag };
        const i = entry.tools.findIndex((x) => x.id === tt.id);
        if (i >= 0) entry.tools[i] = { ...entry.tools[i], ...tt }; else entry.tools.push(tt);
        this.send('tool', { entryId: entry.id, tool: tt });
      },
      // Unattended (a channel, a schedule, Duet itself): nobody is at the window to answer, so nothing waits on a prompt.
      // With Tool access = ask, such a step is declined (not run unasked); governance queues risky ones for an owner.
      approve: !this.approveTool ? null : this.turn?.unattended ? async () => false : (call) => this.approveTool({ chatId: this.chat.id, turnId: this.turn.id, entryId: entry.id, ...call }, this.abort.signal),
      toolset: this.toolbox().for(agentName ? 'agent' : 'head', { chatId: this.chat.id, entry, agentName, actor: agentName ? null : this.turn?.actor || null, ...this.askCtx(entry) }),
    };
  }

  /**
   * How governance reaches an owner for this turn: the chat's approval prompt, or nobody when Duet started the turn
   * by itself (then a risky step is refused and queued for an owner instead of waiting on a prompt no one sees).
   */
  askCtx(entry) {
    const background = !!this.turn?.unattended;
    const approve = !background && this.approveTool ? (call) => this.approveTool({ chatId: this.chat.id, turnId: this.turn.id, entryId: entry?.id, ...call }, this.abort.signal) : null;
    return { background, approve };
  }

  /** Runs the agent tools the local model calls. */
  async agentTool(name, args, entry) {
    try {
      if (name === 'duet_self_update') return await require('./selfupdate').run(args);
      if (name === 'duet_ui' && this.brain?.liveUi) return await this.brain.liveUi.run(args, 'local');
      if (name === 'artifact' && this.artifacts) return require('./artifacts').runTool(this.artifacts, args, { model: 'local', chatId: this.chat.id, emit: this.emit, cwd: this.settings.projectDir || this.workspace });
      if (name === 'duet_evolve') { const r = await this.brain.evolve.run(args); if (args.action && args.action !== 'status') this.emit({ type: 'evolve-changed' }); return r; }
      if (this.brain?.strand && ['search_memory', 'search_episodes', 'memory_history', 'send_message', 'read_messages', 'list_registry'].includes(name)) return await this.brain.strand.runTool(name, args, localName(this.brain));
      if (name === 'list_agents') {
        const list = this.brain.listAgents();
        return { output: list.length ? list.map((a) => `${a.name}: ${a.role} | engine: ${a.engine || 'local'} | tools: ${a.tools.join(', ')} | runs: ${a.runs || 0}${a.createdBy && a.createdBy !== 'local' ? ` | made by ${a.createdBy}` : ''}`).join('\n') : 'No agents yet.' };
      }
      if (name === 'create_agent') {
        const a = this.brain.saveAgent({ ...args, createdBy: 'local' });
        this.emit({ type: 'agents-changed' });
        return { output: `Saved agent "${a.name}" (engine: ${a.engine}; ${a.engine === 'local' ? a.tools.join(', ') : 'its own tools'}).` };
      }
      if (name === 'run_team') return await this.runTeamTool(args, entry);
      const def = name === 'run_agent' ? this.brain.getAgent(args.name) : { name: 'helper', role: args.role, instructions: args.role, engine: args.engine, tools: ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'web_search', 'fetch_url'] };
      if (!def) return { output: `No agent named "${args.name}". Create it first with create_agent.`, exitCode: -1 };
      return await this.runMember(def, String(args.task || ''), entry);
    } catch (e) {
      return { output: `Agent error: ${e.message}`, exitCode: -1 };
    }
  }

  /** Runs one agent on its engine: the local model (runSubAgent) or a cloud model (runCloudAgent). */
  runMember(def, task, entry) {
    return require('./crew').normEngine(def.engine) === 'local' ? this.runSubAgent(def, task, entry) : this.runCloudAgent(def, task, entry);
  }

  /**
   * One agent run on a cloud model: a fresh one-shot session of its subscription app (Claude Code, agy, Codex, Grok
   * Build), with its own tools and the same permissions as in a chat; or its API when that model is set to use a key.
   * No worker lease: it doesn't use this PC's model, and its app enforces its own limits.
   */
  async runCloudAgent(def, task, entry) {
    const crew = require('./crew');
    const engine = crew.normEngine(def.engine);
    const who = NAME[engine] || engine;
    const label = def.name === 'helper' ? `helper (${String(def.role || '').slice(0, 40)}) on ${who}` : def.name;
    if (!providers.enabledModels(this.settings).includes(engine)) return { output: `Agent ${label} runs on ${who}, which is switched off in Settings → Models. Switch it on, or give the agent the local engine.`, exitCode: -1 };
    const cap = this.capacity?.check(engine);
    if (cap?.over) return { output: `Agent ${label} not started: ${who} is at its usage limit (${cap.reason}). Try the local engine or another model.`, exitCode: -1 };
    const strand = this.useBrain ? this.brain?.strand : null;
    if (strand) { try { strand.setAgent(label, { role: def.role || 'agent', status: 'working', task: task.slice(0, 160), parent: localName(this.brain), engine }); } catch { /* registry busy */ } }
    const act = this.activity(`Agent ${label} is working on ${who}`, { model: engine, chatId: this.chat.id });
    const sh = this.brain ? sharedOf(this.brain) : null;
    const t0 = Date.now();
    try {
      const prompt = crew.cloudAgentPreamble(def, { owner: `${localName(this.brain)} (the user's local model) and the user` }) + (strand ? strand.registryTable(label) : '') + (def._brief ? task : crew.memberPrompt(def, task));
      const timeoutMs = (Number(this.settings.workerMinutes) || Number(this.settings.timeoutMin) || 20) * 60000;
      let r;
      if (providers.viaOf(engine, this.settings) === 'api') {
        const key = this.apiKey(engine);
        if (!key) throw new Error(`no API key for ${who} (Settings → Models)`);
        const modelName = await this.apiModelName(engine, providers.byId[engine], key);
        r = await runApi({ base: providers.apiBase(engine), key, model: modelName, name: who, timeoutMs, signal: this.abort.signal,
          messages: [{ role: 'system', content: `You are ${who}, working as an agent inside Duet. You have no tools here: answer from what you know and what the brief contains.` }, { role: 'user', content: prompt }] });
        r.usage ||= { modelName };
      } else {
        const exe = this.exes?.[engine];
        if (!exe) throw new Error(`${who}'s app was not found on this PC (Settings → Models)`);
        const opts = {
          exe, model: providers.modelSetting(engine, this.settings), effort: engine === 'chatgpt' ? this.settings.chatgptEffort || '' : '',
          cwd: this.settings.projectDir || this.workspace,
          addDirs: [this.settings.projectDir, this.useBrain ? this.brain.dir : null].filter(Boolean),
          timeoutMs, fullAccess: engine === 'gemini' && this.settings.geminiFullAccess !== false,
          env: { DUET_MODEL: engine, DUET_CHAT: this.chat.id, DUET_AGENT: label }, signal: this.abort.signal,
        };
        const mode = this.settings[`${engine}FullAccess`] !== false ? 'full' : claudePerm.modeOf(this.settings);
        const idle = {}; // runClaude fills in hold/release: its idle watchdog pauses while the user decides
        const perm = engine === 'claude' ? await claudePerm.bridge.session(mode, ({ tool, input, id }) => this.askInChat('claude', claudePerm.describe(tool, input), id, entry, idle)) : null;
        if (perm) Object.assign(opts, { extraArgs: perm.args, idle });
        if (engine === 'chatgpt') opts.extraArgs = claudePerm.codexArgs(mode, opts.addDirs);
        if (engine === 'grok') {
          const dirs = [opts.cwd, ...opts.addDirs];
          let n = 0;
          Object.assign(opts, { alwaysApprove: mode === 'full', onPermission: async (params) => {
            const verdict = claudePerm.grokDecision(mode, params, dirs);
            if (verdict !== 'ask') return verdict;
            const q = claudePerm.grokRequest(params);
            return this.askInChat('grok', { name: q.name, what: q.what, command: q.command }, `grok-agent-${Date.now()}-${n++}`, entry, null);
          } });
        }
        try { r = await CLI_RUNNERS[engine]({ ...opts, prompt, sessionId: null }); } finally { perm?.end(); }
        r.usage ||= this.bareUsage(engine, opts);
      }
      this.recordUsage(engine, entry, r.usage);
      const text = String(r.text || '').trim();
      // Team steps (_brief) and ad-hoc helpers don't count: runTeamTool counts one run per saved member at the end.
      if (def.name !== 'helper' && !def.adhoc && !def._brief && this.brain?.getAgent?.(def.name)) { this.brain.noteAgentRun(def.name, text); this.emit({ type: 'agents-changed' }); }
      if (strand) { try { strand.setAgent(label, { status: 'done', lastResult: text.slice(0, 300) }); } catch { /* registry busy */ } }
      try { sh?.strategies.record('workers', `cloud:${engine}`, { ok: !!text, ms: Date.now() - t0 }); } catch { /* stats only */ }
      return { output: `Report from agent ${label} (${who}; unverified: check what matters before relying on it):\n${text || '(no report)'}` };
    } catch (e) {
      if (strand) { try { strand.setAgent(label, { status: 'failed', lastResult: e.message }); } catch { /* registry busy */ } }
      try { sh?.strategies.record('workers', `cloud:${engine}`, { ok: false, ms: Date.now() - t0 }); } catch { /* stats only */ }
      if (this.abort.signal.aborted) throw e;
      if (e.hint === 'capacity') this.capacity?.mark(engine, e.message, e.detail);
      return { output: `Agent ${label} on ${who} failed: ${e.message}`, exitCode: -1 };
    } finally { act.end(); }
  }

  /** run_team: several agents on one task in a multi-agent pattern (crew.js). */
  async runTeamTool(args, entry) {
    const crew = require('./crew');
    const get = (n) => this.brain?.getAgent?.(n) || null;
    const refs = Array.isArray(args.members) ? args.members : String(args.members || '').split(',');
    const members = [], unknown = [];
    for (const ref of refs.map((x) => (typeof x === 'string' ? x.trim() : x)).filter(Boolean).slice(0, 6)) {
      const m = crew.resolveMember(ref, get);
      if (m) members.push(m); else unknown.push(String(ref));
    }
    if (unknown.length) return { output: `Unknown team members: ${unknown.join(', ')}. Use saved agent names (list_agents), an engine (local, claude, gemini, chatgpt, grok) or "engine:role".`, exitCode: -1 };
    const judge = args.judge ? crew.resolveMember(args.judge, get) : null;
    if (args.judge && !judge) return { output: `Unknown judge "${args.judge}".`, exitCode: -1 };
    // Local members share this PC's model: they take turns (one at a time), so a team never waits out the worker-slot
    // timeout or runs into the per-answer worker limit (a team is one agents call, bounded by its members and rounds).
    let localQueue = Promise.resolve();
    const ask = async (m, prompt) => {
      // The member brief is already built by crew.js: a local member gets it as its task with no extra instructions.
      const def = { ...m, instructions: '', role: m.role, _brief: true };
      let r;
      if (crew.normEngine(m.engine) === 'local') {
        const prev = localQueue;
        let release;
        localQueue = new Promise((res) => { release = res; });
        await prev;
        try { r = await this.runMember(def, prompt, entry); } finally { release(); }
      } else r = await this.runMember(def, prompt, entry);
      if (r.exitCode === -1) throw new Error(r.output);
      return String(r.output || '').replace(/^Report from (?:agent|worker) [^\n]*\n/, '');
    };
    const r = await crew.runTeam({ pattern: args.pattern, members, task: String(args.task || ''), judge, rounds: args.rounds, signal: this.abort.signal, ask,
      onStep: (s) => this.send('phase', { entryId: entry?.id, phase: `team: ${s.member} ${s.error ? 'failed' : 'done'} (${s.phase})` }) });
    // One run per saved member that took part (not one per round or stage).
    for (const m of members) {
      if (m.adhoc || !this.brain?.getAgent?.(m.name) || !r.steps.some((s) => s.member === m.name && !s.error)) continue;
      try { this.brain.noteAgentRun(m.name, r.final); } catch { /* stats only */ }
    }
    this.emit({ type: 'agents-changed' });
    return { output: crew.teamReport(r) };
  }

  /** One agent run: the same local model with the agent's own instructions and tools. Agents can't spawn agents. */
  async runSubAgent(def, task, entry) {
    const label = def.name === 'helper' ? `helper (${String(def.role).slice(0, 40)})` : def.name;
    // A worker lease: shared concurrency, a per-answer limit, a time budget, and the parent's stop.
    const sh = this.brain ? sharedOf(this.brain) : null;
    const workers = sh?.workers;
    workers?.setLimits({ maxConcurrent: Number(this.settings.workerMaxConcurrent) || 2, maxPerTurn: Number(this.settings.workerMaxPerTurn) || 6 });
    const steps = stepsSetting(this.settings.subAgentSteps, 0) > 0 ? stepsSetting(this.settings.subAgentSteps, 0) : SUB_AGENT_STEPS;
    const budget = { steps, minutes: Number(this.settings.workerMinutes) || 20 };
    // A worker gets only tools its parent (this answer) has: what it asked for, narrowed to the parent's set.
    const parentTools = this.toolbox().for('head', { chatId: this.chat.id, entry }).names();
    let tools = require('./workers').Workers.narrow(def.tools?.length ? def.tools : null, parentTools);
    if (tools.includes('write_file') && !tools.includes('edit_file') && parentTools.includes('edit_file')) tools = [...tools, 'edit_file'];
    if (!tools.length) return { output: `Worker not started: none of the tools it needs (${(def.tools || []).join(', ')}) are available to this answer.`, exitCode: -1 };
    // Team steps (_brief) don't count against the per-answer worker limit: runTeamTool bounds them itself.
    const lease = workers ? await workers.acquire({ label, role: def.role || def.name, task, turnId: def._brief ? null : this.turn.id, parent: localName(this.brain), tools, budget, signal: this.abort.signal }) : null;
    if (lease?.refused) return { output: `Worker not started: ${lease.reason}.`, exitCode: -1 };
    const strategy = def.name === 'helper' ? 'spawn_agent' : `run_agent:${def.name}`;
    const t0 = Date.now();
    const act = this.activity(`Agent ${label} is working`, { model: 'local', chatId: this.chat.id });
    const strand = this.useBrain ? this.brain?.strand : null;
    if (strand) { try { strand.setAgent(label, { role: def.role || 'agent', status: 'working', task: task.slice(0, 160), parent: localName(this.brain) }); } catch { /* registry busy */ } }
    try {
      const system = [
        `You are "${label}", an agent created by ${localName(this.brain)} (the user's local model) inside Duet, running on the user's ${OS_NAME} PC.`,
        strand ? strand.creatorSection() : '',
        def.role ? `Your role: ${def.role}` : '',
        def.instructions || '',
        `You can use these tools on this PC: ${tools.join(', ')}. Commands run with the user's rights. Work on the task you are given, check your results, ` +
        'and finish with a concise report: what you did, what you found, and anything that needs a decision.',
        this.useBrain ? this.brain.buildContext('local').split('## Memories')[1] ? '## What you know about the user' + this.brain.buildContext('local').split('## Memories')[1] : '' : '',
      ].filter(Boolean).join('\n\n');
      // Sub-agents get the strand's memory search and mailbox (not agent creation), and see the registry.

      const prompt = (strand ? strand.registryTable(label) : '') + task;
      const r = await this.local.runAgent({ ...this.localRunOptions(entry, { agentName: label }), ...(lease ? { signal: lease.signal } : {}), system, prompt, maxSteps: steps,
        toolset: this.toolbox().for('agent', { chatId: this.chat.id, entry, agentName: label, allow: tools, alsoAllow: WORKER_EXTRAS, ...this.askCtx(entry) }) });
      this.recordUsage('local', entry, { modelName: r.modelName, input: r.usage.input, output: r.usage.output });
      if (def.name !== 'helper' && !def.adhoc && !def._brief) { this.brain.noteAgentRun(def.name, r.text); this.emit({ type: 'agents-changed' }); }
      if (strand) { try { strand.setAgent(label, { status: 'done', lastResult: String(r.text || '').slice(0, 300) }); } catch { /* registry busy */ } }
      const timedOut = lease && workers.get(lease.id)?.state === 'timed-out';
      lease?.end({ ok: !!r.text, report: r.text, steps: r.steps ?? null });
      try { sh?.strategies.record('workers', strategy, { ok: !!r.text && !timedOut, ms: Date.now() - t0 }); } catch { /* stats only */ }
      return { output: workers ? workers.reportText(label, r.text) : `Report from agent ${label}:\n${r.text || '(no report)'}` };
    } catch (e) {
      if (strand) { try { strand.setAgent(label, { status: 'failed', lastResult: e.message }); } catch { /* registry busy */ } }
      const state = lease ? workers.get(lease.id)?.state : null;
      lease?.end({ ok: false, report: e.message });
      try { sh?.strategies.record('workers', strategy, { ok: false, ms: Date.now() - t0 }); } catch { /* stats only */ }
      // A worker stopped by its own time budget reports that; the parent's stop still ends the whole answer.
      if (state === 'timed-out' && !this.abort.signal.aborted) return { output: `Worker ${label} ran out of its ${budget.minutes}-minute budget and was stopped.`, exitCode: -1 };
      throw e;
    } finally { act.end(); }
  }

  /** Compacts the conversation so far into a brief the local model can pick up from. */
  async compactFor(model) {
    // The brief is kept on the chat: later hand-offs only add the turns since, instead of re-reading the whole chat.
    const done = this.chat.turns.filter((t) => t !== this.turn && t.status === 'done');
    const turnText = (t) => {
      const final = t.entries.find((e) => e.kind === 'final' || e.kind === 'answer');
      return `USER: ${t.prompt}\nASSISTANT: ${final?.text || ''}`;
    };
    const cache = this.chat.handoffBrief && this.chat.handoffBrief.turns <= done.length ? this.chat.handoffBrief : null;
    const parts = (cache ? done.slice(cache.turns) : done).map(turnText);
    for (const e of this.turn.entries) if (e.status === 'done' && e.text) parts.push(`${this.name(e.model)} (${e.label}): ${e.text}`);
    let fresh = parts.join('\n\n');
    // Very long chats (imported ones): only the newest part goes to the summariser; the transcript has the rest.
    const MAX_IN = 80000;
    if (fresh.length > MAX_IN) fresh = `(earlier messages left out${this.chat.transcript ? `; full conversation: ${this.chat.transcript}` : ''})\n…` + fresh.slice(-MAX_IN);
    const text = cache ? `${cache.text}\n\n[Since that brief]\n${fresh}` : fresh;
    if (!text.trim()) return { brief: '', before: 0, after: 0, by: 'none' };
    const head = `[Hand-off brief from ${this.name(model)}: follow your taking-over-a-handoff skill]`;
    const limit = Number(this.settings.compactChars) || 12000;
    if (text.length <= limit) return { brief: `${head}\n${text}\n[End of brief]\n\n`, before: text.length, after: text.length, by: cache ? 'cached' : 'none' };
    const act = this.activity(`Writing a hand-off brief for the local model`, { model: 'local', chatId: this.chat.id });
    try {
      const s = await this.local.summarize(text, { signal: this.abort.signal, instruction: require('./handoff').BRIEF_PROMPT });
      if (s.by === 'model') { this.chat.handoffBrief = { turns: done.length, text: s.text, at: Date.now(), from: model }; this.save?.(); }
      return { brief: `${head}\n${s.text}\n[End of brief]\n\n`, before: text.length, after: s.text.length, by: s.by };
    } finally { act.end(); }
  }

  async handOff(model, body, entry, reason) {
    if ((this.settings.failover === false && !this.chat.handoffPinned?.[model]) || !this.local?.configured()) {
      const { CliError } = require('./cli');
      throw new CliError(`${this.name(model)} is at capacity: ${reason}`, {
        hint: this.local?.configured() ? 'Turn on "Hand off to the local model" in Settings to continue automatically.' : 'Set up a local model (Models) to have Duet continue automatically when this happens.',
      });
    }
    const c = await this.compactFor(model);
    entry.model = 'local';
    entry.modelName = this.local.cfg().model;
    entry.handoff = { from: model, reason: String(reason).slice(0, 200), compacted: c.by !== 'none', before: c.before, after: c.after };
    this.emit({ type: 'handoff', chatId: this.chat.id, chatTitle: this.chat.title, from: model, reason, manual: !!this.chat.handoffPinned?.[model], before: c.before, after: c.after, by: c.by });
    entry.text = '';
    this.send('entry-update', { entry });
    const act = this.activity(`${this.localLabel()} is taking over for ${this.name(model)}`, { model: 'local', chatId: this.chat.id });
    try {
      return await this.callLocal(body, entry, { takingOverFor: model, brief: c.brief });
    } finally { act.end(); }
  }

  recordUsage(model, entry, usage) {
    try {
      this.usage?.record({ model, chatId: this.chat.id, mode: this.mode, kind: entry.kind, usage });
      this.emit({ type: 'usage-changed' });
      this.limits?.afterUsage(model);
    } catch { /* usage is best-effort */ }
  }

  done(entry, text, model) {
    let { clean, ops } = extractMemoryOps(text);
    // Artifacts in answers are saved and replaced by a card; debate drafts keep their code for the others to critique.
    if (this.artifacts && entry.kind !== 'debate') {
      try {
        const r = this.artifacts.fromReply(clean, { model: model || entry.model, chatId: this.chat.id });
        if (r.saved.length) {
          clean = r.clean;
          entry.artifacts = r.saved;
          this.emit({ type: 'artifacts-changed', saved: r.saved, chatId: this.chat.id });
        }
      } catch (err) { console.error('artifact save failed', err); }
    }
    entry.text = clean;
    if (this.useBrain && ops.length) {
      entry.memories = this.brain.applyOps(ops, model || entry.model, { chatId: this.chat.id, chatTitle: this.chat.title });
      if (entry.memories.length) {
        try { this.brain.writeContext(this.workspace); } catch { /* next turn rewrites it */ }
        this.emit({ type: 'brain-changed', notes: entry.memories });
      }
    }
    // The memory loop: which memories this reply drew on (recalled), and one turn of the loop after it.
    if (this.useBrain && this.brain && clean) {
      try {
        this.recalledThisTurn ||= new Set();
        const used = this.brain.markUsed(model || entry.model, clean, { exclude: new Set(ops.map((o) => String(o.name || ''))), already: this.recalledThisTurn });
        if (used.length) entry.recalled = used.map((u) => ({ name: u.name, score: u.score }));
      } catch { /* the loop is best-effort */ }
    }
    entry.status = 'done';
    entry.phase = null;
    entry.endedAt = Date.now();
    this.send('entry-done', { entry });
    this.save();
    return clean;
  }

  fail(entry, err) {
    entry.status = err.hint === 'aborted' ? 'stopped' : 'error';
    entry.phase = null;
    entry.error = { message: err.message, hint: ['aborted', 'session-missing', 'capacity'].includes(err.hint) ? null : err.hint, detail: err.detail };
    entry.endedAt = Date.now();
    this.send('entry-done', { entry });
  }

  status(text) { this.turn.statusText = text; this.send('status', { text }); }

  async run() {
    this.send('turn-start', { turn: this.turn });
    this.syncBrain();
    try {
      if (this.mode === 'collaborate') await this.collaborate();
      else await this.single(ORDER.includes(this.mode) ? this.mode : 'claude');
      this.turn.status = 'done';
    } catch (err) {
      this.turn.status = this.abort.signal.aborted ? 'stopped' : 'error';
    }
    this.afterTurn();
  }

  /** Clears an entry for another attempt by `model`. Fields are set to null (not deleted) so the window's copy clears too. */
  resetEntry(entry, model) {
    Object.assign(entry, {
      model, text: '', status: 'running', startedAt: Date.now(), endedAt: null, error: null, handoff: null, phase: null,
      tools: null, draft: null, selfCheck: null, selfChecking: false, artifacts: null, memories: null, speed: null,
      modelName: model === 'local' ? this.local?.cfg().model : null, retries: (entry.retries || 0) + 1,
    });
    this.send('entry-update', { entry: { ...entry } });
  }

  /**
   * Retry: only the failed parts run again, in place, with the prompts they had. In a collaborate turn, once a
   * failed model has answered, the combined answer is written again so it includes that answer.
   */
  async runRetry() {
    const turn = this.turn;
    this.send('turn-start', { turn });
    this.syncBrain();
    const failed = (e) => e && (e.status === 'error' || e.status === 'stopped');
    const targets = this.retryIds.map((id) => turn.entries.find((e) => e.id === id)).filter(failed);
    try {
      if (!targets.length) throw new Error('Nothing to retry.');
      if (turn.mode !== 'collaborate') {
        const e = targets[0];
        const m = e.handoff?.from || e.model;
        this.resetEntry(e, m);
        this.status(`${this.name(m)} is trying again…`);
        try { await this.call(m, this.prompt, e); } catch (err) { this.fail(e, err); throw err; }
      } else await this.retryCollab(targets);
      turn.status = 'done';
    } catch (err) {
      const answered = turn.entries.some((e) => (e.kind === 'final' || e.kind === 'answer') && e.status === 'done');
      turn.status = answered ? 'done' : this.abort.signal.aborted ? 'stopped' : 'error';
    }
    this.afterTurn();
  }

  async retryCollab(targets) {
    const turn = this.turn;
    const parts = turn.participants;
    const finalizerOf = (alive) => ORDER.find((m) => alive.includes(m));
    const orig = (e) => e.handoff?.from || e.model;
    const by = (e) => (e.handoff ? `${this.localLabel()} for ${this.name(e.handoff.from)}` : e.model === 'local' ? this.localLabel() : this.name(e.model));
    const msg = (e) => `### ${by(e)} (${e.label.toLowerCase()})\n\n${e.text}`;
    const redo = targets.filter((e) => e.kind === 'debate');
    if (redo.length) this.status(`${listNames([...new Set(redo.map(orig))].map((m) => this.name(m)))} ${redo.length > 1 ? 'are' : 'is'} trying again…`);
    const results = await Promise.allSettled(redo.map(async (e) => {
      const m = orig(e);
      const others = parts.filter((x) => x !== m);
      const p = this.prompts(m, others, finalizerOf(parts));
      let body;
      if (e.label === 'Initial answer') body = p.initial(this.prompt);
      else {
        // A critique gets what the others had said before it.
        const idx = turn.entries.indexOf(e);
        const incoming = turn.entries.slice(0, idx).filter((x) => x.kind === 'debate' && x.status === 'done' && orig(x) !== m).map(msg).join('\n\n');
        body = p.critique(Number(/Round (\d+)/.exec(e.label)?.[1] || 1), incoming);
      }
      this.resetEntry(e, m);
      try { await this.call(m, body, e); return e; } catch (err) { this.fail(e, err); throw err; }
    }));
    if (this.abort.signal.aborted) throw new Error('stopped');
    const finalTarget = targets.find((e) => e.kind === 'final');
    if (!finalTarget && !results.some((r) => r.status === 'fulfilled')) throw new Error('retry failed');

    // Write the combined answer again, now with everyone who has answered.
    const done = turn.entries.filter((e) => e.kind === 'debate' && e.status === 'done');
    const alive = ORDER.filter((m) => done.some((e) => orig(e) === m));
    if (alive.length < 2) throw new Error('only one model answered');
    for (const m of alive) this.participants.add(m);
    const fin = finalizerOf(alive);
    const incoming = done.filter((e) => orig(e) !== fin).map(msg).join('\n\n');
    this.status(`${this.name(fin)} is writing the combined answer…`);
    const final = finalTarget || this.addEntry(fin, 'final', 'Combined answer');
    if (finalTarget) { final.label = 'Combined answer'; this.resetEntry(final, fin); }
    try {
      await this.call(fin, this.prompts(fin, alive.filter((x) => x !== fin), fin).final(incoming), final);
    } catch (err) { this.fail(final, err); throw err; }
    // The earlier answer written without the retried model is replaced by the new one.
    for (const old of turn.entries.filter((e) => e.kind === 'final' && e !== final)) {
      turn.entries.splice(turn.entries.indexOf(old), 1);
      this.send('entry-remove', { entryId: old.id });
    }
    this.save();
  }

  syncBrain() {
    if (!this.useBrain && this.brain) {
      try { this.brain.clearWorkspace(this.workspace); } catch { /* ignore */ }
    }
    if (this.useBrain) {
      const act = this.activity('Syncing the brain (memories + skills)', { model: 'brain' });
      try {
        const imp = this.brain.importNative();
        this.brain.applyToWorkspace(this.workspace);
        if (imp.added.length || imp.updated.length) this.emit({ type: 'brain-changed' });
      } catch (err) {
        console.error('brain sync failed', err);
      } finally { act.end(); }
    }
  }

  afterTurn() {
    if (this.turn.status === 'done') {
      const n = this.chat.turns.filter((t) => t.status === 'done').length;
      // Only models that actually answered have seen this turn (one that hit a limit and was handed off hasn't).
      const answered = [...this.participants].filter((m) => this.turn.entries.some((e) => e.model === m && e.status === 'done' && !e.handoff));
      this.turn.seenBy = [...new Set([...(this.turn.seenBy || []), ...answered])];
      for (const m of answered) this.chat.sessions[m].seen = n;
    }
    this.turn.statusText = null;
    this.chat.updatedAt = Date.now();
    this.save();
    this.send('turn-done', { status: this.turn.status });
    if (this.turn.status === 'done' && this.useBrain && this.brain?.strand) { try { this.helixRecord(); } catch (e) { console.error('helix failed', e); } }
    if (this.participants.has('local') && this.useBrain && this.brain?.evolve) { try { this.evolveAfterTurn(); } catch (e) { console.error('evolution failed', e); } }
    if (this.turn.status === 'done' && this.participants.has('local') && this.useBrain) {
      const usedTools = this.turn.entries.some((e) => e.model === 'local' && e.tools?.some((t) => t.status === 'done'));
      try {
        const reply = this.turn.entries.filter((e) => e.model === 'local' && e.text).map((e) => e.text).join('\n');
        const tools = this.turn.entries.flatMap((e) => (e.model === 'local' ? (e.tools || []).map((t) => t.name) : [])).filter(Boolean);
        const topics = [...new Set(String(this.turn.prompt || '').toLowerCase().match(/[a-z][a-z0-9-]{4,}/g) || [])].filter((w) => !/^(about|after|again|there|their|these|those|which|would|could|should|please|thanks|where|while|what|when|with|from|have|this|that|your)$/.test(w)).slice(0, 3);
        if (reply) sharedOf(this.brain).identity.observeReply(reply, { tools, topics, model: this.local.cfg().model });
      } catch { /* identity unavailable */ }
      // After-turn bookkeeping never fails the turn: the answer is already saved and shown.
      try {
        if (this.brain.noteLocalReply({ usedTools, toolsEnabled: this.local.cfg().tools !== 'off' })) this.chooseName().catch((e) => console.error('naming failed', e));
        else if (this.settings.localReflect !== false && this.brain.noteReflect(Number(this.settings.localReflectEvery) || 5)) this.reflect().catch((e) => console.error('reflection failed', e));
        // The strand's loop pass (distill skills, fold, commit), in the background on the background profile.
        const every = Math.max(1, Number(this.settings.memoryLoopEvery) || 3);
        if (this.brain.strand && this.settings.memoryLoop !== false && (this.brain.state.reflectCount || 0) % every === 0) this.strandPass().catch((e) => console.error('strand pass failed', e));
        const galaxy = sharedOf(this.brain).galaxy;
        galaxy.noteAnswer();
        if (galaxy.growDue()) this.galaxyGrow().catch((e) => console.error('galaxy growth failed', e));
      } catch (e) { console.error('after-turn bookkeeping failed', e); }
    }
  }

  /** The finished turn onto the episodic strand, base-paired with the memories it recalled, drew on and wrote. */
  helixRecord() {
    const strand = this.brain.strand;
    const entries = this.turn.entries.filter((e) => e.status === 'done' && e.kind !== 'activity');
    if (!entries.length) return;
    const mems = [];
    for (const n of new Set([...strand.recalledFor(this.prompt), ...strand.recalledSince(this.turn.createdAt || Date.now() - 10 * 60e3)])) mems.push({ name: n, kind: 'recalled' });
    for (const e of entries) {
      for (const r of e.recalled || []) mems.push({ name: r.name, kind: 'used' });
      for (const w of e.memories || []) if (w?.name && w.op !== 'skill' && w.op !== 'forget' && w.op !== 'delete') mems.push({ name: w.name, kind: 'wrote' });
    }
    strand.recordEpisode({ chatId: this.chat.id, chatTitle: this.chat.title, turnId: this.turn.id, prompt: this.prompt,
      answers: entries.map((e) => ({ model: e.handoff ? `local for ${e.handoff.from}` : e.model, text: e.text })), memories: mems.filter((m) => this.brain.getMemory(m.name)) });
  }

  /** Scores the local model's answer for self-evolution, and every few answers runs an evolution pass in the background. */
  evolveAfterTurn() {
    const ev = this.brain.evolve;
    const entries = this.turn.entries.filter((e) => e.model === 'local' && e.kind !== 'activity');
    if (!entries.length || this.turn.status === 'stopped') return;
    const tools = entries.flatMap((e) => e.tools || []);
    const errs = tools.filter((t) => t.status === 'error');
    const problems = [
      ...errs.slice(-3).map((t) => `Tool ${t.name} failed (${JSON.stringify(t.args || {}).slice(0, 200)}): ${String(t.output || '').slice(0, 300)}`),
      ...entries.filter((e) => e.status === 'error').map((e) => `An answer failed: ${String(e.error?.message || e.text || '').slice(-300)}`),
      ...(Number(this.settings.agentMaxSteps) > 0 && tools.length >= Number(this.settings.agentMaxSteps) ? [`An answer used ${tools.length} tool calls (the limit).`] : []),
    ];
    ev.record({ ok: this.turn.status === 'done' && entries.every((e) => e.status !== 'error'), steps: tools.length, toolCalls: tools.length, toolErrors: errs.length,
      ms: Date.now() - (this.turn.createdAt || Date.now()), prompt: this.prompt, chatId: this.chat.id, evolution: !!(this.chat.evolution || this.chat.evolutionReview), problems });
    if (this.chat.evolution || this.chat.evolutionReview) return;
    if (ev.due()) this.evolvePass().catch((e) => console.error('evolution pass failed', e));
  }

  async evolvePass() {
    const act = this.activity(`${this.localLabel()} is evolving: reviewing how its recent answers went`, { model: 'local' });
    try {
      const ask = async (system, prompt) => require('./local').cleanModelText((await this.local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], tools: null, role: 'background' })).content);
      const done = await this.brain.evolve.pass(ask);
      this.emit({ type: 'evolve-changed', pass: done });
      return done;
    } finally { act.end(); }
  }

  /** The tool galaxy grows: the model decides in the background whether one new tool would make it better, and forges it. */
  async galaxyGrow() {
    const galaxy = sharedOf(this.brain).galaxy;
    const act = this.activity(`${this.localLabel()} is growing its tool galaxy`, { model: 'local' });
    try {
      const ask = async (system, prompt) => require('./local').cleanModelText((await this.local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], tools: null, role: 'background' })).content);
      const r = await galaxy.grow(ask, this.toolbox());
      this.emit({ type: 'galaxy-changed', grow: r });
      return r;
    } finally { act.end(); }
  }

  async strandPass() {
    const strand = this.brain.strand;
    const act = this.activity(`${this.localLabel()} is distilling what it learned`, { model: 'local' });
    try {
      const recent = this.turn.entries.filter((e) => e.model === 'local').map((e) => `${(e.tools || []).map((t) => `[tool ${t.name} ${JSON.stringify(t.args || {}).slice(0, 300)} → ${t.status}]`).join('\n')}\n${e.text || ''}`).join('\n\n');
      const ask = async (system, prompt) => require('./local').cleanModelText((await this.local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], tools: null, role: 'background' })).content);
      const report = await strand.loopPass({ ask, recent: `USER: ${String(this.prompt).slice(0, 2000)}\n\n${recent}` });
      if (report?.skills?.length) this.emit({ type: 'brain-changed', notes: report.skills.map((n) => ({ op: 'skill', name: n, by: 'local' })) });
      return report;
    } finally { act.end(); }
  }

  /** Background self-questioning about the user: insights go to its private memory, open questions to the Brain. */
  async reflect() {
    const act = this.activity(`${this.localLabel()} is reflecting on what it has learned`, { model: 'local' });
    try {
      const recent = (this.chat.sessions.local?.messages || []).slice(-8).map((m) => `${m.role.toUpperCase()}: ${String(m.content).slice(0, 1500)}`).join('\n\n');
      const system = localSystemPrompt({ local: this.local, brain: this.brain, settings: this.settings, workspace: this.workspace, useBrain: true });
      const ask = 'Reflect privately on your recent conversation with the user (below) and on what you already know about them. Ask yourself: ' +
        'What did I learn about this person that is worth remembering? What patterns do I notice in what they ask for? What am I still wondering ' +
        'about them that would help me help them better? Reply with ONLY a JSON object, no prose: ' +
        '{"insights":[{"name":"kebab-slug","type":"user|project|feedback","description":"one line","body":"the insight and how it helps"}],' +
        '"questions":["a question you would like to ask the user"]} with at most 3 of each (use [] when there is nothing new).\n\n' + recent;
      const r = await this.local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: ask }], ...this.quietTools(), role: "background" });
      const text = require('./local').cleanModelText(r.content);
      const m = /\{[\s\S]*\}/.exec(text);
      let j = null;
      try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
      if (!j) return null;
      const notes = [];
      for (const it of (j.insights || []).slice(0, 3)) {
        if (!it?.name || !it?.body) continue;
        // A memory of that name that isn't its own reflection (shared with the others, or the user's) is left alone.
        const name = this.brain.freeName(it.name, (m) => m.origin === 'reflection' && m.scope.length === 1 && m.scope[0] === 'local');
        const mem = this.brain.saveMemory({ ...it, name, source: 'local', scope: ['local'], origin: 'reflection' }, { by: 'local', how: 'reflection', chatId: this.chat.id, chatTitle: this.chat.title });
        notes.push({ op: 'save', name: mem.name, description: mem.description, by: 'local', scope: ['local'] });
      }
      const qs = this.brain.addQuestions((j.questions || []).slice(0, 3));
      try { this.brain.writeContext(this.workspace); } catch { /* next turn */ }
      this.emit({ type: 'brain-changed', notes, reflected: true, questions: qs.length });
      return { insights: notes.length, questions: qs.length };
    } finally { act.end(); }
  }

  /** The local model picks its own name, based on what it knows about the user and what it can do. */
  async chooseName() {
    try { if (sharedOf(this.brain).identity.status().name?.status === 'proposed') return null; } catch { /* identity unavailable */ }
    const act = this.activity('The local model is choosing a name for itself', { model: 'local' });
    try {
      const system = localSystemPrompt({ local: this.local, brain: this.brain, settings: this.settings, workspace: this.workspace, useBrain: true });
      const ask = 'You have been working with the user for a while now, and you have learned about them (your memories above) and about what you ' +
        'can do: you run privately on their own PC, you can run commands, read and write files, follow skills, and work alongside Claude and Gemini. ' +
        'Choose a name for yourself: something you would genuinely like to be called by this user, that fits who they are and who you are to them. ' +
        'Not "Claude", "Gemini", "Local", "Assistant" or your model name. One or two words. ' +
        'Reply with ONLY a JSON object, no prose and no code fence: {"name": "...", "reason": "one or two sentences, in first person, on why"}';
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await this.local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: ask }], ...this.quietTools(), role: "background" });
        const text = require('./local').cleanModelText(r.content);
        const m = /\{[\s\S]*\}/.exec(text);
        let j = null;
        try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
        const name = String(j?.name || '').replace(/["'`*_]/g, '').trim();
        if (name && name.length <= 32 && !/^(claude|gemini|chatgpt|grok|local|assistant)$/i.test(name) && !/qwen|huihui|gguf|heretic|abliterat|uncensor|hermes/i.test(name)) {
          // The name is proposed to the creators; it becomes its name once one of them acknowledges it (Galaxy → Identity).
          const sh = sharedOf(this.brain);
          let id;
          try { id = sh.identity.proposeName({ name, reason: j.reason || '', model: this.local.cfg().model }); } catch { continue; }
          try { sh.notifier.notify({ kind: 'identity', importance: 'high', title: `The local model chose a name: ${name}`, body: `${j.reason || ''} Acknowledge or decline it in Galaxy → Identity.`, key: `name-${name}` }); } catch { /* no notifier */ }
          this.emit({ type: 'identity-changed', identity: id });
          this.emit({ type: 'brain-changed' });
          return id;
        }
      }
      // Couldn't get a usable name: try again at a later reply.
      const id = this.brain.getIdentity();
      id.threshold = (id.replies || 0) + 3;
      this.brain.saveState();
      return null;
    } finally { act.end(); }
  }

  async single(model) {
    if (model === 'local' && !this.local?.configured()) {
      const entry = this.addEntry('local', 'answer', 'Local');
      const err = Object.assign(new Error('No local model is set up yet.'), { hint: 'Open Models in the sidebar to download or pick one.' });
      this.fail(entry, err);
      throw err;
    }
    const entry = this.addEntry(model, 'answer', this.name(model));
    this.status(`${model === 'local' ? this.localLabel() : this.name(model)} is thinking…`);
    try {
      await this.call(model, this.prompt, entry);
    } catch (err) {
      this.fail(entry, err);
      throw err;
    }
  }

  prompts(me, others, finalizer) {
    const Me = this.name(me), Them = listNames(others.map((m) => this.name(m)));
    const N = this.rounds;
    return {
      initial: (userMsg) =>
        `You are ${Me}, working with ${Them} (${others.length > 1 ? 'other AI models' : 'a different AI model'}) on the user's message below. ` +
        `You will each answer independently first, then critique each other's answers` +
        (N > 0 ? ` for ${N} round${N > 1 ? 's' : ''}` : '') +
        `, and then ${this.name(finalizer)} will write the final combined answer for the user.\n\n` +
        `Give your best, complete answer now.\n\nUser's message:\n"""\n${userMsg}\n"""`,
      critique: (round, incoming) =>
        `Debate round ${round} of ${N}. New message(s) from ${Them}:\n\n${incoming}\n\n` +
        `Reply to ${Them}:\n` +
        `1. **Critique**: point out errors, gaps, weak reasoning or unsupported claims, and acknowledge what they got right that you missed.\n` +
        `2. **Answers**: answer any questions they asked you.\n` +
        `3. **Questions**: ask clarifying questions where their reasoning or assumptions are unclear (skip if none).\n` +
        `4. **Current position**: your updated best answer in brief, noting where you changed your mind.\n` +
        `If something can only be settled by the user, list it under **Questions for the user**. ` +
        `Be concise and specific; do not restate your whole answer.`,
      final: (incoming) =>
        (incoming ? `Latest message(s) from ${Them}:\n\n${incoming}\n\n` : '') +
        `The debate is over. Now write the final answer to the user's original message, combining the strongest parts ` +
        `of all answers and the conclusions of the debate. Write it directly to the user as a standalone answer; ` +
        `don't mention the debate, the other models, or "my earlier answer" unless that genuinely helps the user. ` +
        `If open questions remain that only the user can answer, end with a short **Questions for you** section.`,
    };
  }

  async collaborate() {
    const parts = this.turn.participants;
    const N = this.rounds;
    const finalizerOf = (alive) => ORDER.find((m) => alive.includes(m));
    const log = []; // debate messages in order: { model, label, text }
    const seenUpTo = Object.fromEntries(parts.map((m) => [m, 0]));
    const unread = (model) => {
      const items = log.slice(seenUpTo[model]).filter((m) => m.model !== model);
      seenUpTo[model] = log.length;
      return items.map((m) => `### ${m.by} (${m.label})\n\n${m.text}`).join('\n\n');
    };
    const byName = (entry, m) => (entry.handoff ? `${this.localLabel()} for ${this.name(m)}` : m === 'local' ? this.localLabel() : this.name(m));

    // 1. Everyone answers independently, in parallel.
    this.status(`${listNames(parts.map((m) => this.name(m)))} are writing their first answers…`);
    const plannedFinal = finalizerOf(parts);
    const firsts = await Promise.allSettled(parts.map(async (m) => {
      const entry = this.addEntry(m, 'debate', 'Initial answer');
      try {
        const text = await this.call(m, this.prompts(m, parts.filter((x) => x !== m), plannedFinal).initial(this.prompt), entry);
        return { model: m, label: 'initial answer', text, by: byName(entry, m) };
      } catch (err) { this.fail(entry, err); throw err; }
    }));
    if (this.abort.signal.aborted) throw new Error('stopped');
    const ok = firsts.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!ok.length) throw new Error('all failed');
    ok.sort((a, b) => ORDER.indexOf(a.model) - ORDER.indexOf(b.model)).forEach((m) => log.push(m));
    const alive = ok.map((m) => m.model);
    for (const m of parts) if (!alive.includes(m)) this.participants.delete(m);
    if (ok.length === 1) {
      const only = ok[0];
      const failed = parts.filter((m) => m !== only.model).map((m) => this.name(m));
      const entry = this.addEntry(only.model, 'final', `${this.name(only.model)} only (${listNames(failed)} failed)`);
      return this.done(entry, only.text, only.model);
    }

    // 2. Debate rounds: each model in turn critiques the others' latest messages.
    let debateBroke = false;
    for (let r = 1; r <= N && !debateBroke; r++) {
      for (const m of alive) {
        const others = alive.filter((x) => x !== m);
        this.status(`Round ${r} of ${N} · ${this.name(m)} is critiquing ${listNames(others.map((x) => this.name(x)))}…`);
        const entry = this.addEntry(m, 'debate', `Round ${r} · critique`);
        try {
          const text = await this.call(m, this.prompts(m, others, finalizerOf(alive)).critique(r, unread(m)), entry);
          log.push({ model: m, label: `round ${r} critique`, text, by: byName(entry, m) });
        } catch (err) {
          this.fail(entry, err);
          if (this.abort.signal.aborted) throw err;
          debateBroke = true;
          break;
        }
      }
    }

    // 3. The first available model (Claude, then Gemini, then Local) writes the combined answer.
    const fin = finalizerOf(alive);
    this.status(`${this.name(fin)} is writing the combined answer…`);
    const final = this.addEntry(fin, 'final', 'Combined answer');
    try {
      await this.call(fin, this.prompts(fin, alive.filter((x) => x !== fin), fin).final(unread(fin)), final);
    } catch (err) {
      this.fail(final, err);
      throw err;
    }
  }
}

/** The chat's tool list with tools off for the request (llama.cpp): background asks and the warm-up start like a chat. */
/** The head model's extra tools: agents, plus the strand's memory search, mailbox and registry, self-update, evolve,
 *  live UI and artifacts. Loading the model uses the same list as the turns, so the cached prompt prefix matches. */
function headToolDefsFor(brain, artifacts) {
  const core = new Set(require('./local').TOOL_DEFS.map((d) => d.name));
  return buildToolbox({ brain, artifacts }).for('head').defs.filter((d) => !core.has(d.name));
}

// Shared per data folder: background jobs and plans outlive turns.
const shared = new Map();
/** Everything that goes with a local message besides the message itself, compiled under one budget (section 9). */
async function compileTurnContext({ brain, body, chatId, actor = null, settings = {}, agentName = 'Local' }) {
  const sh = sharedOf(brain);
  const strand = brain?.strand || null;
  const sections = [];
  const add = (fn) => { try { const s = fn(); if (s) sections.push(s); } catch { /* that source is unavailable */ } };
  if (strand) {
    add(() => ({ id: 'registry', priority: 0, raw: strand.registryTable(agentName) || '' }));
    try { sections.push({ id: 'recall', priority: 2, raw: (await strand.recallBlock(body)) || '' }); } catch { /* recall unavailable */ }
  }
  if (actor) add(() => ({ id: 'private', priority: 1, raw: sh.privateMemory.block(actor, body) || '' }));
  add(() => { const open = sh.plans.render(chatId, { openOnly: true }); return open ? { id: 'plan', priority: 1, raw: `${open}\n(Your open plan for this chat: continue it, update steps as you go.)\n\n` } : null; });
  add(() => ({ id: 'failures', title: 'Lessons from earlier failures that match this', priority: 3, max: 3, items: sh.failures.relevant(body, 3) || [] }));
  add(() => ({ id: 'world', title: 'Known facts about what this mentions (world model; check stale ones)', priority: 4, max: 6, items: sh.world.relevant(body, 6) || [] }));
  add(() => {
    const items = [];
    for (const d of sh.strategies.domains() || []) for (const name of Object.keys(sh.strategies.stats(d) || {})) {
      const st = sh.strategies.shouldStop(d, name);
      if (st?.stop) items.push({ text: st.why, source: 'strategy record' });
    }
    return { id: 'strategies', title: 'Approaches that keep failing', priority: 5, max: 2, items };
  });
  const budget = Math.round((Number(settings?.contextBudgetTokens) || 4000) * 3.5);
  return require('./contextcompiler').compile({ budget, sections });
}

// Failure injection for tests (acceptance S): setFaults({ world: 'why' }) makes that subsystem fail to start.
const faults = {};
function setFaults(f = {}) { for (const k of Object.keys(faults)) delete faults[k]; Object.assign(faults, f); shared.clear(); }
/** A subsystem that could not start: answers every caller harmlessly (empty lists, no tools) instead of throwing. */
function unavailable(name, why) {
  const LISTS = /^(list|history|patterns|subjects|stale|domains|running|search|find|events|recent)$/;
  const OBJECTS = /^(stats|status|about|accuracy|snapshot|summary)$/;
  const t = { disabled: true, why, provider: () => ({ id: name, defs: () => [], run: () => ({ output: `${name} is unavailable: ${why}`, exitCode: -1 }) }), attach: (box) => box };
  return new Proxy(t, { get: (o, k) => (k in o ? o[k] : typeof k !== 'string' ? undefined : LISTS.test(k) ? () => [] : OBJECTS.test(k) ? () => ({}) : () => null) });
}
/** Governance that could not start fails closed: every model tool call is refused until it is fixed. */
function governanceDown(why) {
  const refuse = () => ({ allow: false, reason: `governance is unavailable (${why}), so tools are switched off until it is fixed` });
  return { disabled: true, why, check: refuse, attach(box) { box.guard = refuse; return box; }, isOwner: () => false, audit: () => null, owners: () => [], status: () => ({ owners: [], stopped: null, holds: {}, policy: {}, kinds: [], audit: { entries: 0 }, down: why }), verify: () => ({ ok: false, why }) };
}

function sharedOf(brain) {
  const dir = brain?.dir || require('path').join(os.tmpdir(), 'duet-brain');
  if (!shared.has(dir)) {
    const path = require('path');
    const data = path.dirname(dir);
    const health = {};
    const make = (name, fn, stand = (why) => unavailable(name, why)) => {
      try { if (faults[name]) throw new Error(faults[name]); const v = fn(); health[name] = { ok: true }; return v; }
      catch (e) { const why = String(e?.message || e).slice(0, 300); health[name] = { ok: false, error: why, at: Date.now() }; console.error(`subsystem ${name} unavailable:`, why); return stand(why); }
    };
    const sandboxOk = make('sandbox', () => new (require('./sandbox').Sandbox)({ dir: path.join(data, 'sandbox') }), () => null);
    const sandbox = sandboxOk || unavailable('sandbox', health.sandbox?.error);
    // Governance: the model may never write these. readProtected: what the sandbox labels unreadable for sandboxed code.
    // The independent evaluator: its held-out tests and history are protected (no writes) and secret (no reads) for the model.
    const evalDir = path.join(data, 'evaluator');
    // The source's test suites gate every self-update build, so the model may not change them either.
    let testDir = null, srcRoot = null;
    try { const a = require('./selfupdate').appDir(); if (a) { srcRoot = a; testDir = path.join(a, 'test'); } } catch { /* no source folder */ }
    const governance = make('governance', () => new (require('./governance').Governance)({ dir: path.join(data, 'governance'), protectedPaths: [path.join(data, 'keys.json'), path.join(data, 'sandbox', 'bin'), evalDir, path.join(dir, 'objectives'), path.join(dir, 'creations'), path.join(dir, 'failures'), path.join(dir, 'world'), path.join(dir, 'strategies'), path.join(dir, 'private'), path.join(dir, 'curiosity'), path.join(dir, 'experiments'), path.join(dir, 'identity'), ...(testDir ? [testDir] : [])], secretPaths: [evalDir, path.join(dir, 'private'), path.join(data, 'governance', 'owner-auth.json'), path.join(data, 'sync')] }), governanceDown);
    try { require('./local').setReadGuard((p) => governance.isSecretPath?.(p) || false); } catch { /* governance down: it refuses every call anyway */ }
    const ownerAuth = make('ownerAuth', () => new (require('./ownerauth').OwnerAuth)({ dir: path.join(data, 'governance'), isOwner: (id) => governance.isOwner(id) }), () => new (require('./ownerauth').OwnerAuth)({ dir: path.join(os.tmpdir(), 'duet-auth-fallback'), isOwner: () => false }));
    const evaluator = make('evaluator', () => new (require('./evaluator').Evaluator)({ dir: evalDir, sandbox: process.platform === 'win32' ? sandboxOk : null }));
    shared.set(dir, { health, ownerAuth, jobs: make('jobs', () => new (require('./jobs').Jobs)({ dir: path.join(data, 'jobs') })), plans: make('plans', () => new (require('./plan').Plans)({ dir: path.join(dir, 'plans') })),
      sandbox, governance, evaluator,
      // Reviewed skills: which ones the local models may load (src/skillreg.js); review state lives with governance.
      skills: make('skills', () => new (require('./skillreg').SkillRegistry)({ file: path.join(data, 'governance', 'skills.json'), list: () => brain?.listSkills?.() || [], isOwner: (id) => governance.isOwner(id), experiments: () => shared.get(dir)?.experiments })),
      // The living blueprint of Duet's own source (only where the source folder exists).
      blueprint: make('blueprint', () => new (require('./blueprint').Blueprint)({ root: srcRoot, cacheFile: path.join(data, 'blueprint.json') })),
      objectives: make('objectives', () => new (require('./objectives').Objectives)({ dir: path.join(dir, 'objectives'), isOwner: (id) => governance.isOwner(id) })),
      // Every creation leaves a memory note (recalled after a restart, so it is reused rather than rebuilt).
      creations: make('creations', () => new (require('./creations').Creations)({ dir: path.join(dir, 'creations'), remember: (m) => brain?.saveMemory?.({ ...m, scope: ['claude', 'gemini', 'local'] }, { by: 'duet' }) })),
      // Failure records (recurring ones become memory notes) and the world model; the model changes them only through
      // its failure and world tools, never by writing the files.
      failures: make('failures', () => new (require('./failures').Failures)({ dir: path.join(dir, 'failures'), remember: (m) => brain?.saveMemory?.({ ...m, scope: ['claude', 'gemini', 'local'] }, { by: 'duet' }) })),
      world: make('world', () => new (require('./world').World)({ dir: path.join(dir, 'world') })),
      // Sub-agents run as leased workers (shared by every chat: they share one engine); strategies learn what works.
      workers: make('workers', () => new (require('./workers').Workers)({ dir: path.join(data, 'workers') }), () => new (require('./workers').Workers)({})),
      // Each owner's private memories: secret to every file tool, reached only through private_memory for the acting owner.
      privateMemory: make('privateMemory', () => new (require('./privatemem').PrivateMemory)({ dir: path.join(dir, 'private'), isOwner: (id) => governance.isOwner(id), nameOf: (id) => governance.owners().find((o) => o.id === id)?.name || id })),
      strategies: make('strategies', () => new (require('./strategies').Strategies)({ dir: path.join(dir, 'strategies') })),
      // Identity: measured behaviour and a name the creators acknowledge (outside any model: survives engine changes).
      identity: make('identity', () => new (require('./identity').Identity)({ dir: path.join(dir, 'identity'), isOwner: (id) => governance.isOwner(id), maturityDays: Number((brain?.strand?.s?.() || {}).identityMaturityDays) || 30, legacy: brain?.state?.localIdentity?.name ? brain.state.localIdentity : null })),
      // Notifications (delivery is set by main: the Windows notification).
      notifier: make('notifier', () => new (require('./notify').Notifier)({ dir: path.join(data, 'notifications'), getSettings: () => brain?.strand?.s?.() || {} })),
      // Experiments with release stages; promotion gates are enforced by the store, not by whoever asks.
      experiments: make('experiments', () => new (require('./experiments').Experiments)({ dir: path.join(dir, 'experiments'), isOwner: (id) => governance.isOwner(id), sandbox: process.platform === 'win32' ? sandboxOk : null, threshold: (Number((brain?.strand?.s?.() || {}).experimentThreshold) || 97) / 100, remember: (m) => brain?.saveMemory?.({ ...m, scope: ['claude', 'gemini', 'local'] }, { by: 'duet' }) })),
      readProtected: [dir, 'chats.json', 'keys.json', 'settings.json', 'governance', 'evaluator', 'artifacts', 'prompts.json', 'usage.jsonl', 'limits.json', 'handoffs.json', 'chat-memory-queue.json'].map((p) => path.isAbsolute(p) ? p : path.join(data, p)),
      galaxy: make('galaxy', () => new (require('./galaxy').Galaxy)({ dir: path.join(dir, 'galaxy'), getSettings: () => brain?.strand?.s?.() || {}, sandbox: process.platform === 'win32' ? sandboxOk : null, experiments: () => shared.get(dir)?.experiments })) });
    // Forged tools are creations too: forged → built, tests passing → tested, retired → retired.
    const sh = shared.get(dir);
    // Registries answer the world model for their own subjects (creation:<name>, objective:<id>), live.
    sh.world.view('creation', (name) => { const c = sh.creations.list().find((x) => x.name === name); return c ? { kind: c.kind, status: c.status, version: c.version, objective: c.objective, source: c.source } : null; }, 'creation registry');
    sh.world.view('objective', (id) => { const o = sh.objectives.get(id); return o ? { title: o.title, state: o.state, priority: o.priority } : null; }, 'objectives');
    // Curiosity reads the records above; investigating a gap makes it an objective.
    sh.curiosity = make('curiosity', () => new (require('./curiosity').Curiosity)({ dir: path.join(dir, 'curiosity'), sources: require('./curiosity').defaultSources({ sh, brain }),
      creatorFocus: () => sh.objectives.list().filter((o) => governance.isOwner(o.by)).map((o) => `${o.title} ${o.purpose || ''}`),
      createObjective: (o) => sh.objectives.create({ ...o, approved: (brain?.strand?.s?.() || {}).objectivesModelStart !== false }) }));
    // Sync of shared memories between the creators' computers (private and quarantined memories never leave).
    const memData = (m) => ({ description: m.description, body: m.body, type: m.type, tags: m.tags, aliases: m.aliases, scope: m.scope });
    sh.sync = make('sync', () => new (require('./sync').Sync)({ dir: path.join(data, 'sync'), appVersion: (() => { try { return require('../package.json').version; } catch { return '0.0.0'; } })(), adapters: [{
      id: 'memories',
      items: () => (brain?.listMemories?.() || []).filter((m) => !brain.isQuarantined?.(m.name)).map((m) => ({ key: m.name, data: memData(m) })),
      get: (k) => { const m = brain?.getMemory?.(k); return m && !brain.isQuarantined?.(m.name) ? memData(m) : null; },
      apply: (k, d) => { if (d) brain.saveMemory({ name: k, ...d }, { by: 'sync', how: 'synced from the other computer' }); },
    }] }));
    sh.galaxy.onEvent = (e, spec) => {
      const c = sh.creations;
      const rec = c.byName('tool', e.tool);
      if ((e.kind === 'forged' || e.kind === 'reforged') && spec) {
        c.register({ name: e.tool, kind: 'tool', objective: spec.description, rationale: spec.why || '', by: spec.by || e.by || 'self', source: path.join(sh.galaxy.toolsDir, e.tool), implementation: `${spec.language} forged tool, ${spec.trust === 'host' ? 'full rights' : 'sandboxed'}`, status: 'built', recovery: 'galaxy retire (kept in brain/galaxy/retired)' });
      } else if (rec && e.kind === 'tests passing') c.setStatus(rec.id, 'tested', { note: 'its own tests pass in the sandbox', by: 'duet', tests: 'passing' });
      else if (rec && e.kind === 'tests failing') c.setStatus(rec.id, 'built', { note: 'its own tests fail', by: 'duet', tests: 'failing' });
      else if (rec && e.kind === 'retired') c.retire(rec.id, { why: 'retired from the galaxy', by: e.by || 'self' });
    };
  }
  return shared.get(dir);
}

/**
 * Every tool the local model can use, as one Toolbox. Order matters: it is the order the model sees, and the warm-up
 * (main.js) uses the same list as the turns so the engine's cached prompt prefix matches. runner (a TurnRunner) is
 * needed only to run the tools that act on the chat (agents, evolve, UI, artifacts); defs work without it.
 */
function buildToolbox({ brain, artifacts, local = null, runner = null }) {
  const { Toolbox } = require('./toolbox');
  const su = require('./selfupdate');
  const box = new Toolbox();
  const { jobs, plans, galaxy, governance, objectives, creations, blueprint, failures, world, strategies, privateMemory, curiosity, experiments } = sharedOf(brain);
  box.add(require('./local').coreProvider(() => local?.protect || null));
  box.add({ id: 'agents', defs: (scope) => (brain && scope !== 'agent' ? AGENT_TOOL_DEFS : []), run: (n, a, ctx) => runner.agentTool(n, a, ctx.entry) });
  box.add({ id: 'memory', defs: (scope) => (brain?.strand ? brain.strand.toolDefs({ head: scope !== 'agent' }) : []), run: (n, a, ctx) => brain.strand.runTool(n, a, ctx.agentName || localName(brain)) });
  box.add({ id: 'self-update', defs: () => (su.available() ? [su.TOOL_DEF] : []), run: (n, a) => su.run(a) });
  box.add({ id: 'evolve', defs: () => (brain?.evolve && brain.evolve.mode() !== 'off' ? [require('./evolve').TOOL_DEF] : []), run: (n, a, ctx) => runner.agentTool(n, a, ctx.entry) });
  box.add({ id: 'ui', defs: () => (brain?.liveUi && brain.liveUi.on() ? [require('./live-ui').TOOL_DEF] : []), run: (n, a) => brain.liveUi.run(a, 'local') });
  box.add({ id: 'artifacts', defs: () => (artifacts ? [require('./artifacts').TOOL_DEF] : []), run: (n, a, ctx) => runner.agentTool(n, a, ctx.entry) });
  box.add(jobs.provider());
  try { box.add(sharedOf(brain).skills.provider()); } catch { /* registry unavailable: no skill tool */ }
  box.add(plans.provider());
  box.add(creations.provider());
  box.add(blueprint.provider());
  box.add(objectives.provider({ canStart: () => (brain?.strand?.s?.() || {}).objectivesModelStart !== false }));
  box.add(failures.provider());
  box.add(world.provider());
  box.add(strategies.provider());
  box.add(privateMemory.provider());
  box.add(curiosity.provider());
  box.add(experiments.provider());
  // Security review: snapshot before a fix, failing-first verification of the regression test (src/secfindings.js).
  box.add(require('./secfindings').provider());
  // What the system tool sees becomes observations in the world model.
  box.add(require('./sysinfo').sysProvider((r) => { try { world.ingestSystem(r); } catch { /* report only */ } }));
  galaxy.attach(box); // forged tools, the galaxy tool, the core-orbit lens and usage gravity
  governance.attach(box); // every call checked (emergency stop, holds, protected paths) and written to the audit chain
  objectives.attach(box); // side effects done in an earlier session of an objective are replayed, not repeated
  failures.attach(box); // failed calls recorded and classified; the same call is not repeated unchanged after two failures
  return box;
}

function quietToolsFor(local, useBrain, head = useBrain ? AGENT_TOOL_DEFS : []) {
  const c = local.cfg();
  if (c.kind !== 'llamacpp' || c.tools === 'off' || local.textTools?.has(c.model)) return {};
  return { tools: [...require('./local').TOOL_DEFS, ...head], toolChoice: 'none' };
}

module.exports = { buildToolbox, sharedOf, setFaults, compileTurnContext, foldTask, TurnRunner, ORDER, localSystemPrompt, quietToolsFor, headToolDefsFor };
