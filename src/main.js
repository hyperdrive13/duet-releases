const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, protocol, Notification, safeStorage } = require('electron');
// Only Duet's own top-level pages may use IPC (src/permissions.js).
require('./permissions').guardIpc(ipcMain);
const path = require('path');
const crypto = require('crypto');
const { Store } = require('./store');
const logins = require('./logins');
const selfupdate = require('./selfupdate');
const { TurnRunner, localSystemPrompt, quietToolsFor, headToolDefsFor, buildToolbox, sharedOf } = require('./orchestrator');
const { resolveExe, checkClis, runAgy, runClaude, cleanEnv } = require('./cli');
const providers = require('./providers');
const { Keys } = require('./keys');
const { listModels } = require('./api-model');
// The Terminal panel's PowerShell runs in a separate host process (src/ptyhost.js): a ConPTY crash ends the
// terminals, not Duet (Duet once died with heap corruption 0xc0000374 right after loading conpty.node).
const pty = require('./ptyhost');
const { Brain } = require('./brain');
const { Usage } = require('./usage');
const { Limits, resetFromError } = require('./limits');
const { LocalModel, isElevated, findOllama } = require('./local');
const ollamaServer = require('./ollama-server');
const { LlamaCpp } = require('./llamacpp');
let llama = null;
let helper = null; // the CPU helper model (src/helper.js)
// The original Duet's data folder (this build installs beside it and has its own folder). DUET_IMPORT_SOURCE overrides it for testing.
const importSource = () => process.env.DUET_IMPORT_SOURCE || path.join(app.getPath('appData'), 'Duet');
let watchdog = null; // crash restart and run state (src/watchdog.js)
let polystrata = null; // PolyStrata engine (localKind polystrata)
let strata = null; // Strata engine (localKind strata): Duet starts the chosen Strata preset (src/strata.js)
// Set once the local model is set up: rebuilds its memory snapshot during a quiet moment (see below).
let refreshLocalBriefing = () => {};
const { Artifacts, SCHEME: ARTIFACT_SCHEME, CSP: ARTIFACT_CSP } = require('./artifacts');
const { createUpdater } = require('./updater');
const { attachContextMenu } = require('./context-menu');
const { Attachments, SCHEME: ATTACH_SCHEME, mimeOf } = require('./attachments');
const backup = require('./backup');
const duetImport = require('./duetimport');
const { Prompts } = require('./prompts');
const exporter = require('./export');
const { setupQuick } = require('./quick');

let appQuitting = false; // true once Duet is really quitting (the close button may only hide it to the tray)
let quick = null;
let remote = null; // phone remote control (src/remote.js), off until an owner turns it on
let liveDir; // a live window overlay (src/liveupdate.js): set at start-up, replaced by a live update
const rendererDir = () => {
  if (liveDir === undefined) { try { liveDir = require('./liveupdate').activeOverlay({ dataDir: app.getPath('userData'), installed: selfupdate.installedCommit() }); } catch { liveDir = null; } }
  return liveDir ? path.join(liveDir, 'src', 'renderer') : path.join(__dirname, 'renderer');
};
let powerOnLocal = null; // set where the local model's Load is defined; the phone's "Turn on" uses it

// Artifacts are served from their own origin (duet-artifact://<id>/v<N>) into a sandboxed frame;
// attachment thumbnails from duet-attach://<chatId>/<file>.
protocol.registerSchemesAsPrivileged([
  { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: ATTACH_SCHEME, privileges: { standard: true, secure: true } },
]);

// Duet Matrix runs beside the original Duet: its own name, so its own %APPDATA%\Duet Matrix and single-instance lock.
app.setName(require('./appid').NAME);
// Taskbar grouping and Windows notifications: the installed app must use the installer's id (build.appId).
app.setAppUserModelId(app.isPackaged ? require('./appid').APP_ID : 'DuetMatrix.Dev');
if (process.env.DUET_USER_DATA) app.setPath('userData', process.env.DUET_USER_DATA);
// Main-process log (duet-main.log in Duet's folder): what happened before a crash or a stuck turn.
try { require('fs').mkdirSync(app.getPath('userData'), { recursive: true }); require('./mainlog').install(path.join(app.getPath('userData'), 'duet-main.log')); } catch (e) { console.error('main log', e.message); }
// One Duet per data folder: opening it again (shortcut, Start menu) brings the running one forward.
// (After setPath, so a test copy with its own data folder never mistakes itself for your Duet.)
// Started as Administrator while a normal Duet is running (often in the tray): the normal one closes and this one
// takes over, instead of this one quitting and leaving you in the window without Administrator rights.
const takeoverData = { elevated: true };
let gotLock = app.requestSingleInstanceLock(takeoverData);
const takeOver = !gotLock && isElevated();
if (!gotLock && !takeOver) app.quit();

/** Waits for the normal Duet to close and hand over the single-instance lock (up to 30 s). */
async function takeOverLock() {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (app.requestSingleInstanceLock(takeoverData)) return true;
  }
  return false;
}
nativeTheme.themeSource = 'dark';

let win, store, brain, usage, local, artifacts, updater, attachments, prompts, limits, keys, strand, handoff, chatMemory, liveUi, ctl;
let pulling = null; // { name, controller, progress }
let loadingModel = null; // promise while the local model is being loaded
const terms = new Map(); // id -> pty (the Terminal panel's PowerShell)
const capacityMarks = new Map(); // model -> { until, reason }
const pendingApprovals = new Map(); // tool id -> { resolve(boolean), req }
const { allowRule } = require("./claude-perm");
let learning = null; // running 'learn from Gemini history' job
let learningClaude = null; // running 'learn from Claude history' job
const running = new Map(); // turnId -> TurnRunner
let evolution = null;           // self-evolution engine (evolve.js)
let lastUserTurnAt = Date.now(); // the last message you sent (code evolution waits for Duet to be idle)

/** Starts the next self-evolution code change in its own chat. force = an id the user chose to run now. */
function runEvolutionCode(force = null) {
  if (!evolution || !selfupdate.available()) return force ? { error: 'Duet\'s source folder was not found (Matrix → Self-update).' } : null;
  if (running.size) return force ? { error: 'Wait until the current answer finishes.' } : null;
  if (!local?.configured()) return force ? { error: 'Load a local model first.' } : null;
  const c = evolution.nextCode({ idleMs: Date.now() - lastUserTurnAt, force });
  if (!c) return force ? { error: 'Nothing to run.' } : null;
  const chat = createChat();
  chat.title = `Self-evolution: ${c.goal}`.slice(0, 100);
  chat.titleByUser = true;
  chat.evolution = c.id;
  store.saveChats();
  evolution.codeStarted(c.id, chat.id);
  const res = startTurn({ chatId: chat.id, mode: 'local', rounds: 1, prompt: evolution.codePrompt(c), participants: ['local'], unattended: !force });
  emit({ type: 'chats-changed', chatId: chat.id, turnId: res.turnId });
  return { ...res, chatId: chat.id };
}

/** One autonomous self-review, in the "Self-evolution: review" chat (reused, so its history builds up). */
function runEvolutionReview({ force = false } = {}) {
  if (!evolution) return { error: 'Evolution is not ready yet.' };
  if (running.size) return { error: 'Wait until the current answer finishes.' };
  if (!force && !evolution.reviewDue({ idleMs: Date.now() - lastUserTurnAt })) return null;
  let chat = evolution.data.reviewChat && findChat(evolution.data.reviewChat);
  if (!chat) {
    chat = createChat();
    chat.title = 'Self-evolution: review';
    chat.titleByUser = true;
  }
  chat.evolutionReview = true;
  store.saveChats();
  evolution.reviewStarted(chat.id);
  const res = startTurn({ chatId: chat.id, mode: 'local', rounds: 1, prompt: evolution.reviewPrompt(), participants: ['local'], unattended: !force });
  emit({ type: 'chats-changed', chatId: chat.id, turnId: res.turnId });
  return { ...res, chatId: chat.id };
}

/** Full autonomy: while the model is loaded and you're idle, it builds its queued code changes, then reviews itself. */
let autonomyBusy = false;
/** The autonomy mode allows Duet to start work by itself (Autonomous or Development). */
const backgroundAllowed = () => { try { return require('./modes').allowsBackground(sharedOf(brain).governance.mode()); } catch { return false; } };
async function autonomyTick() {
  if (autonomyBusy || !evolution?.autonomous() || running.size || !local?.configured() || !backgroundAllowed()) return;
  autonomyBusy = true;
  try {
    if (!(await local.loaded()).length) return; // only while the model is on; never loads it by itself
    if (running.size) return;
    if (!(await admitBackground('evolution'))) return;
    if (runEvolutionCode()) return;
    if (runEvolutionReview()) return;
    if (evolution.teachersDue({ idleMs: Date.now() - lastUserTurnAt })) await runTeachers();
  } catch (e) { console.error('autonomy tick failed', e.message); } finally { autonomyBusy = false; }
}

// ---- Independent evaluator in the background: daily runs, and the check after an installed self-update ----
const updateEvalFile = () => path.join(app.getPath('userData'), 'update-eval.json');
const modelOnFile = () => path.join(app.getPath('userData'), 'update-model-on.json');
/** The model counts as available only when it is already on and Duet has been idle `min` minutes (never loads it). */
const idleUp = (min, kind = null) => async () => !running.size && Date.now() - lastUserTurnAt > min * 60e3 && !!local?.configured() && (await local.loaded()).length > 0 && (!kind || (await admitBackground(kind)));
// Resource economics: background work stays within its budget (about 10% while you use Duet, up to 100% idle) and
// backs off on low memory, a hot GPU or a saturated CPU.
const isBackgroundChat = (c) => !!(c && (c.evolution || c.evolutionReview || c.objective));
const resources = new (require('./resources').Resources)({
  getSettings: () => store?.settings || {},
  isActive: () => Date.now() - lastUserTurnAt < (Number(store?.settings?.bgActiveMin) || 5) * 60e3 || [...running.values()].some((r) => !isBackgroundChat(r.chat)),
});
let lastAdmit = null;
async function admitBackground(kind) { const a = await resources.admit(kind); lastAdmit = { ...a, kind, at: Date.now() }; return a.ok; }
// Every evaluator request has the same fixed budget: thinking off and a token cap unless set otherwise. Without it a
// model that thinks writes thousands of tokens per short item (a 45-item run took hours and held the engine), and runs
// with different budgets would not be comparable.
const evalOpts = () => ({ pinMain: true, ...(store.settings.evaluatorThink === true ? {} : { quick: true }), maxTokens: Math.max(64, Number(store.settings.evaluatorMaxTokens) || 1024) });
const evalBudget = () => `${store.settings.evaluatorThink === true ? 'think' : 'direct'}/${evalOpts().maxTokens}`;
const evalAsk = (signal) => async (prompt) => require('./local').cleanModelText((await local.chatOnce({ messages: [{ role: 'user', content: prompt }], tools: null, role: 'background', signal, ...evalOpts() })).content);
let evalTickBusy = false;
async function evaluatorTick() {
  if (evalTickBusy || !brain) return;
  evalTickBusy = true;
  try {
    const { dailyDue, afterUpdate } = require('./evaluator');
    const sh = sharedOf(brain), ev = sh.evaluator;
    let marker = null;
    try { marker = JSON.parse(require('fs').readFileSync(updateEvalFile(), 'utf8')); } catch { /* no update to check */ }
    if (marker) {
      const r = await afterUpdate({ evaluator: ev, marker, result: selfupdate.readResult(), ask: evalAsk(), isUp: idleUp(5, 'update check'), n: Number(store.settings.evolveEvalN) || 30 });
      if (r.action === 'wait' || r.action === 'none') return;
      require('fs').rmSync(updateEvalFile(), { force: true });
      sh.governance.audit({ actor: 'duet', action: 'update-eval', detail: `${marker.commit} ${r.action}: ${r.why}`.slice(0, 800) });
      emit({ type: 'galaxy-changed' });
      if (r.action === 'rollback' && store.settings.updateEvalRollback !== false) {
        emit({ type: 'toast', text: `The update ${marker.commit} made answers worse (${r.why}). Rolling back to the previous version.` });
        try { sh.notifier.notify({ kind: 'update', importance: 'critical', title: `Rolled back update ${marker.commit}`, body: r.why, key: `rb-${marker.commit}` }); } catch { /* no notifier */ }
        const rb = await selfupdate.run({ action: 'rollback' });
        if (!rb.exitCode) selfupdate.onTurnDone();
      }
      return;
    }
    if (store.settings.evaluatorDaily !== false && dailyDue(ev) && (await idleUp(10, 'evaluator')())) {
      const end = resources.track('evaluator');
      let run;
      try { run = await ev.run({ ask: evalAsk(), n: Number(store.settings.evolveEvalN) || 30, label: 'daily' }); } finally { end(); }
      sh.governance.audit({ actor: 'duet', action: 'evaluate', detail: `daily: ${run.passed}/${run.n} at level ${run.level}` });
      emit({ type: 'galaxy-changed' });
    }
  } catch (e) { console.error('evaluator tick failed', e.message); } finally { evalTickBusy = false; }
}

// ---- Durable objectives: one working session at a time, while the model is on and Duet is idle ----
function runObjectiveSession(force = null) {
  if (!brain || running.size) return force ? { error: 'Wait until the current answer finishes.' } : null;
  const objs = sharedOf(brain).objectives;
  const o = force ? objs.get(force) : objs.next();
  if (!o) return force ? { error: 'Nothing to run.' } : null;
  let chat = o.chatId && findChat(o.chatId);
  if (!chat) { chat = createChat(); chat.title = `Objective: ${o.title}`.slice(0, 100); chat.titleByUser = true; }
  chat.objective = o.id;
  store.saveChats();
  try { objs.begin(o.id, { chatId: chat.id }); } catch (e) { emit({ type: 'objectives-changed' }); return force ? { error: e.message } : null; }
  const res = startTurn({ chatId: chat.id, mode: 'local', rounds: 1, prompt: objs.brief(o.id), participants: ['local'], unattended: !force });
  emit({ type: 'chats-changed', chatId: chat.id, turnId: res.turnId });
  emit({ type: 'objectives-changed' });
  return { ...res, chatId: chat.id };
}
let objectiveBusy = false;
// Curiosity: a scan of Duet's own records (no model); with curiosityAuto 'propose' the best gap becomes one objective a day.
let curiosityBusy = false;
async function curiosityTick() {
  if (curiosityBusy || !brain || running.size || !backgroundAllowed()) return;
  curiosityBusy = true;
  try {
    if (!(await admitBackground('curiosity'))) return;
    const sh = sharedOf(brain);
    const open = () => sh.curiosity.openKeys((id) => sh.objectives.get(id)?.state).length;
    const r = sh.curiosity.auto({ mode: store.settings.curiosityAuto || 'off', openCount: open });
    if (r.objective) { emit({ type: 'objectives-changed' }); sh.notifier.notify({ kind: 'curiosity', importance: 'low', title: `Investigating: ${r.title}`.slice(0, 120), key: `cu-${r.key}` }); }
    else sh.curiosity.scan();
  } catch (e) { console.error('curiosity tick failed', e.message); } finally { curiosityBusy = false; }
}
// Experiments that carry their change are measured by the evaluator itself (paired, same fresh items), while idle.
let expEvalBusy = false;
async function experimentEvalTick() {
  if (expEvalBusy || !brain) return;
  const sh = sharedOf(brain);
  const due = sh.experiments.dueForEvaluation();
  if (!due.length) return;
  expEvalBusy = true;
  try {
    if (!(await idleUp(10, 'experiment evaluation')())) return;
    const e = due[0];
    const ask = (on) => async (prompt) => {
      const v = on ? e.variant : null;
      let llamaRequest;
      if (v?.kind === 'setting') { const [, role, field] = v.key.split('.'); llamaRequest = JSON.parse(JSON.stringify(store.settings.llamaRequest || {})); (llamaRequest[role] ||= {})[field] = v.value; }
      const system = v?.kind === 'prompt' ? v.text : null;
      return require('./local').cleanModelText((await local.chatOnce({ messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }], tools: null, role: 'background', ...evalOpts(), ...(llamaRequest ? { llamaRequest } : {}) })).content);
    };
    const end = resources.track('experiment evaluation');
    let r;
    try { r = await sh.experiments.autoEvaluate(e.id, { evaluator: sh.evaluator, askFor: ask, n: Number(store.settings.evolveEvalN) || 30 }); } finally { end(); }
    sh.governance.audit({ actor: 'evaluator', action: 'experiment-evaluate', detail: `${e.id}: ${r.why}`.slice(0, 600) });
    if (!r.pending) sh.notifier.notify({ kind: 'experiment', importance: r.pass ? 'low' : 'normal', title: `Experiment ${r.pass ? 'passed' : 'failed'} its evaluation: ${e.problem.slice(0, 60)}`, body: r.why, key: `exp-eval-${e.id}` });
    emit({ type: 'galaxy-changed' });
  } catch (err) { console.error('experiment evaluation failed', err.message); } finally { expEvalBusy = false; }
}
async function objectiveTick() {
  if (objectiveBusy || store?.settings?.objectivesAuto === false || !backgroundAllowed()) return;
  objectiveBusy = true;
  try { if (await idleUp(Number(store.settings.evolveIdleMin) || 10, 'objective')()) runObjectiveSession(); }
  catch (e) { console.error('objective tick failed', e.message); } finally { objectiveBusy = false; }
}

/** Teachers review: each signed-in, switched-on cloud model coaches the local model; Duet applies their plans as trials. */
let teachersRunning = null;
function runTeachers() {
  if (teachersRunning) return teachersRunning;
  const { runCodex, runGrok } = require('./cli-more');
  const providers = require('./providers');
  const runners = { claude: [runClaude, 'claude', 'claudePath'], gemini: [runAgy, 'agy', 'agyPath'], chatgpt: [runCodex, 'codex', 'codexPath'], grok: [runGrok, 'grok', 'grokPath'] };
  const s = store.settings;
  const bg = backgroundSignal(); // quitting Duet stops the teachers' CLIs
  // A model at its usage limit sits this review out; one that hits its limit now is marked, like in a chat.
  const askers = providers.enabledModels(s).filter((m) => runners[m] && providers.viaOf?.(m, s) !== 'api' && !capacity.check(m).over).map((m) => {
    const [run, bin, key] = runners[m];
    const exe = resolveExe(bin, s[key]);
    if (!exe) return null;
    const name = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' }[m];
    return {
      id: m, name,
      // A review takes minutes: 30 at most (Codex once ran 90 min until the watchdog's cap). The error keeps the
      // CLI's own last line, so "Claude CLI failed." says why.
      ask: async (prompt) => {
        const limit = AbortSignal.timeout(30 * 60000);
        try {
          return (await run({ exe, prompt, model: providers.modelSetting(m, s) || undefined, cwd: store.workspace, signal: AbortSignal.any([bg.signal, limit]),
            addDirs: [brain.dir, evolution.sourceDir].filter(Boolean), timeoutMs: 15 * 60000, fullAccess: s[`${m}FullAccess`] !== false })).text;
        } catch (e) {
          if (e.hint === 'capacity') { try { capacity.mark(m, e.message, e.detail); } catch { /* best effort */ } }
          if (limit.aborted && !bg.signal.aborted) throw new Error(`${name} took longer than 30 min, so the review stopped it.`);
          const why = String(e.detail || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('{')).pop();
          throw new Error(why && !e.message.includes(why) ? `${e.message} (${why.slice(0, 160)})` : e.message);
        }
      },
    };
  }).filter(Boolean);
  teachersRunning = evolution.teachers(askers)
    .then((r) => { emit({ type: 'evolve-changed', teachers: r.teachers }); return r; })
    .catch((e) => { console.error('teachers review failed', e.message); return { teachers: [], error: e.message }; })
    .finally(() => { bg.done(); teachersRunning = null; });
  return teachersRunning;
}

/**
 * Runs one crew agent outside a chat turn (duetctl agent run/team, called by any model or you): a cloud engine as a
 * one-shot session of its subscription app with its own tools, the same way the teachers review runs; the local
 * engine as a plain answer (in a chat, the local model's run_agent gives local agents Duet's tools).
 */
// Background model runs outside a chat turn (crew runs from duetctl or the Station, the teachers review): each gets
// a stop signal from here, so quitting Duet (or Stop in the Station) ends them instead of leaving CLIs running.
const backgroundRuns = new Set();
function backgroundSignal() {
  const ac = new AbortController();
  backgroundRuns.add(ac);
  return { signal: ac.signal, done: () => backgroundRuns.delete(ac), abort: () => ac.abort() };
}
function stopBackgroundRuns() { for (const ac of backgroundRuns) { try { ac.abort(); } catch { /* gone */ } } backgroundRuns.clear(); }

async function crewAsk(member, prompt, { by = 'user', signal = null } = {}) {
  const crew = require('./crew');
  const providers = require('./providers');
  const claudePerm = require('./claude-perm');
  const s = store.settings;
  const engine = crew.normEngine(member.engine);
  const who = crew.ENGINE_NAMES[engine];
  if (signal?.aborted) throw new Error('Stopped.');
  const brief = crew.cloudAgentPreamble(member, { owner: by === 'user' ? 'the user' : `${({ claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'the local model' })[by] || by} and the user` }) + prompt;
  if (engine === 'local') {
    if (!local?.configured()) throw new Error('The local model is not loaded.');
    // The main model (not the small CPU helper), and told plainly it has no tools on this path.
    const r = await local.chatOnce({ messages: [{ role: 'system', content: `You are "${member.name}", an agent in the user's Duet crew${member.role ? `: ${member.role}` : ''}. You have no tools in this run: answer the brief directly and completely from what you know, and say what you would need to check.` }, { role: 'user', content: brief }], tools: null, role: 'background', pinMain: true, signal });
    return require('./local').cleanModelText(r.content);
  }
  if (!providers.enabledModels(s).includes(engine)) throw new Error(`${who} is switched off (Settings → Models).`);
  const cap = capacity?.check?.(engine);
  if (cap?.over) throw new Error(`${who} is at its usage limit right now (${cap.reason}).`);
  const record = (u) => { try { usage.record({ model: engine, chatId: null, mode: 'agent', kind: 'agent', usage: u }); emit({ type: 'usage-changed' }); } catch { /* best effort */ } };
  try {
    if (providers.viaOf(engine, s) === 'api') {
      const key = keys.get(engine);
      const model = providers.modelSetting(engine, s);
      if (!key || !model) throw new Error(`${who} uses an API key here; pick its model and key in Settings → Models.`);
      const { runApi } = require('./api-model');
      const r = await runApi({ base: providers.apiBase(engine), key, model, name: who, timeoutMs: 14 * 60000, signal, messages: [{ role: 'user', content: brief }] });
      record(r.usage || { modelName: model });
      return String(r.text || '').trim();
    }
    const { runCodex, runGrok } = require('./cli-more');
    const runners = { claude: [runClaude, 'claude', 'claudePath'], gemini: [runAgy, 'agy', 'agyPath'], chatgpt: [runCodex, 'codex', 'codexPath'], grok: [runGrok, 'grok', 'grokPath'] };
    const [run, bin, keyName] = runners[engine];
    const exe = resolveExe(bin, s[keyName]);
    if (!exe) throw new Error(`${who}'s app was not found on this PC.`);
    // The same permissions as in a chat (Settings → Models → Permissions). Nobody can answer an "ask" here, so it
    // runs as "edit" (file edits allowed, anything riskier declined).
    let mode = s[`${engine}FullAccess`] !== false ? 'full' : claudePerm.modeOf(s);
    if (mode === 'ask') mode = 'edit';
    const cwd = s.projectDir || store.workspace;
    const addDirs = [s.projectDir, brain.dir].filter(Boolean);
    const opts = { exe, prompt: brief, model: providers.modelSetting(engine, s) || undefined, cwd, addDirs, timeoutMs: 14 * 60000, signal,
      fullAccess: engine === 'gemini' && s.geminiFullAccess !== false, env: { DUET_MODEL: engine, DUET_AGENT: member.name } };
    const perm = engine === 'claude' ? await claudePerm.bridge.session(mode, async () => false) : null;
    if (perm) opts.extraArgs = perm.args;
    if (engine === 'chatgpt') opts.extraArgs = claudePerm.codexArgs(mode, addDirs);
    if (engine === 'grok') Object.assign(opts, { alwaysApprove: mode === 'full', onPermission: async (params) => { const v = claudePerm.grokDecision(mode, params, [cwd, ...addDirs]); return v === 'ask' ? false : v; } });
    let r;
    try { r = await run(opts); } finally { perm?.end(); }
    record(r.usage || { modelName: providers.modelSetting(engine, s) || null });
    return String(r.text || '').trim();
  } catch (e) {
    if (e.hint === 'capacity') { try { capacity.mark(engine, e.message, e.detail); } catch { /* best effort */ } }
    throw e;
  }
}

/** Evolution panel → "Evolve now": one evolution pass outside a turn. */
async function evolveNow() {
  if (!local?.configured()) throw new Error('Load a local model first.');
  const ask = async (system, prompt) => require('./local').cleanModelText((await local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], tools: null, role: 'background' })).content);
  return evolution.pass(ask);
}

// Running as Administrator, visible at a glance: "Administrator: Duet" as the window title (Alt+Tab, taskbar
// hover) and an amber shield on the taskbar button. The page shows its own badge too.
function markAsAdmin(w) {
  w.on('page-title-updated', (e) => { e.preventDefault(); w.setTitle('Administrator: Duet Matrix'); });
  const badge = require('electron').nativeImage.createFromBuffer(require('./admin-badge').adminBadgePng(32));
  const apply = () => { try { w.setOverlayIcon(badge, 'Running as Administrator'); } catch { /* not on Windows */ } };
  w.once('ready-to-show', apply);
  w.on('show', apply);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    backgroundColor: '#262624',
    title: isElevated() ? 'Administrator: Duet Matrix' : 'Duet Matrix',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1f1e1d', symbolColor: '#a6a39b', height: 40 },
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });  // Self-edit playground copy (src/playground.js): never shows a window.
  if (process.env.DUET_PLAYGROUND) { win.show = () => {}; win.showInactive = () => {}; win.focus = () => {}; }

  win.removeMenu();
  if (isElevated()) markAsAdmin(win);
  attachContextMenu(win);
  // Close hides to the tray, except when an update is waiting: then Duet quits so the update installs.
  win.on('close', (e) => quick?.onWindowClose(e, appQuitting || updater?.status().status === 'ready'));
  win.on('closed', () => app.quit()); // the hidden quick-ask window must not keep Duet alive
  win.on('focus', () => win.flashFrame(false));
  // Text size you chose (Ctrl + / Ctrl - / Ctrl 0), kept between sessions.
  win.webContents.on('did-finish-load', () => { const z = Number(store.settings.zoom) || 1; if (z !== 1) win.webContents.setZoomFactor(z); });
  win.loadFile(path.join(rendererDir(), 'index.html'));
  // Links in answers open in the default browser, never inside the app.
  // A page opened from an artifact (its own code can call window.open without a click) asks first, so an artifact
  // can't send data to a site or open tabs on its own.
  win.webContents.setWindowOpenHandler(({ url, frame }) => {
    if (!/^https?:/i.test(url)) return { action: 'deny' };
    const fromFrame = frame && win && frame !== win.webContents.mainFrame;
    if (!fromFrame) { shell.openExternal(url); return { action: 'deny' }; }
    dialog.showMessageBox(win, { type: 'question', buttons: ['Open', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Open a web page?',
      message: 'An artifact wants to open a web page in your browser.', detail: url.slice(0, 500) })
      .then((r) => { if (r.response === 0) shell.openExternal(url); }).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  // An artifact frame can only show artifact pages; web links in it open in the browser.
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame || e.url.startsWith(ARTIFACT_SCHEME + ':') || e.url === 'about:blank') return;
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(e.url)) return; // the Code panel's preview of a local dev server
    e.preventDefault();
    if (/^https?:/i.test(e.url)) shell.openExternal(e.url);
  });
  if (process.env.DUET_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

// Streaming text (reply tokens, a command's live output) arrives a few characters at a time; sending each piece as
// its own IPC message made the window do hundreds of updates a second. Pieces for the same reply or command are
// joined and sent every ~30 ms; any other event first flushes them, so the order stays the same.
const joined = new Map();
let joinTimer = null;
function flushJoined() {
  clearTimeout(joinTimer); joinTimer = null;
  const evs = [...joined.values()];
  joined.clear();
  for (const ev of evs) sendNow(ev);
}
function sendNow(ev) { if (win && !win.isDestroyed()) win.webContents.send('turn:event', ev); }
const emit = (ev) => {
  const streamy = ev.type === 'delta' || (ev.type === 'term-model' && typeof ev.text === 'string' && !ev.start && !ev.end);
  if (streamy) {
    const k = `${ev.type}|${ev.chatId}|${ev.turnId}|${ev.entryId || ev.id}`;
    const p = joined.get(k);
    if (p) p.text += ev.text; else joined.set(k, { ...ev });
    joinTimer ||= setTimeout(flushJoined, 30);
    return;
  }
  if (joined.size) flushJoined();
  sendNow(ev);
  if (ev.type === 'handoff') { try { handoff?.record(ev); if (win && !win.isDestroyed()) win.webContents.send('turn:event', { type: 'handoff-changed' }); } catch { /* log only */ } }
  if (ev.type === 'turn-done') { try { selfupdate.onTurnDone(); } catch { /* not loaded yet */ } }
  if (ev.type === 'turn-done' && liveUi?.pendingReload) { liveUi.pendingReload = false; setTimeout(() => liveUi.reload(), 1500); }
  if (ev.type === 'turn-done') {
    // An objective session that ended without done/fail goes back in the queue for its next session.
    try { const objs = brain && sharedOf(brain).objectives; const o = objs?.forChat(ev.chatId); if (o) { objs.endSession(o.id); sendNow({ type: 'objectives-changed' }); } } catch (e) { console.error('objective session end failed', e.message); }
    notifyTurnDone(ev);
    autoTitle(ev).catch((err) => console.error('auto title failed', err.message))
      .finally(() => suggestNext(ev).catch((err) => console.error('suggestion failed', err.message)));
  }
};

/**
 * A small background question (a chat title, a next-message suggestion), asked of a model that took part: the local
 * model alone if that's who answered, else Claude's small model, else Gemini, else the local model.
 */
async function quickAsk(parts, ask, maxTokens) {
  const dir = path.join(app.getPath('userData'), 'titles'); // a Duet folder, so history learning skips these calls
  require('fs').mkdirSync(dir, { recursive: true });
  const viaLocal = async () => (await local.chatOnce({ messages: [{ role: 'user', content: ask }], tools: null, quick: true, maxTokens })).content;
  // A local model you haven't turned on (manual start) is skipped, not started.
  const localUp = () => !['llamacpp', 'polystrata', 'strata'].includes(store.settings.localKind) || !llama?.manual() || (['polystrata', 'strata'].includes(store.settings.localKind) ? !!llama.armed : llama.running());
  if (parts.length === 1 && parts[0] === 'local') return localUp() ? viaLocal() : '';
  if (parts.includes('claude') && !capacity.check('claude').over) return (await runClaude({ exe: resolveExe('claude', store.settings.claudePath), prompt: ask, model: 'haiku', cwd: dir, timeoutMs: 90000 })).text;
  if (parts.includes('gemini') && !capacity.check('gemini').over) return (await runAgy({ exe: resolveExe('agy', store.settings.agyPath), prompt: ask, model: store.settings.agyModel || undefined, cwd: dir, timeoutMs: 120000 })).text;
  if ((parts.includes('local') || local.configured()) && localUp()) return viaLocal();
  return '';
}

// ---- next-message suggestion: after a reply, the message you'd most likely send next, shown greyed in the message
// box (Tab puts it in). Settings: "Suggest my next message".
const SUGGEST_PROMPT = 'Below is the latest exchange in a chat between a user and an AI assistant. Predict the next message the user is most ' +
  'likely to send. Write it exactly as the user would type it: first person, plain, one request or question (never two), at most 12 words, no quotes. If the assistant asked ' +
  'the user a question, answer it the way the user probably would. If there is no natural next message, reply NONE. Reply with only the message.';
async function suggestNext(ev) {
  if (ev.status !== 'done' || store.settings.suggestNext === false) return;
  const chat = findChat(ev.chatId);
  const turn = chat?.turns.find((t) => t.id === ev.turnId);
  if (!turn || chat.turns.at(-1) !== turn) return;
  const final = turn.entries.find((e) => e.kind === 'final' && e.text);
  const answer = (final || [...turn.entries].reverse().find((e) => e.kind !== 'debate' && e.text))?.text || '';
  if (!answer) return;
  const clipped = answer.length > 3000 ? `${answer.slice(0, 1200)}\n…\n${answer.slice(-1800)}` : answer;
  const ask = `${SUGGEST_PROMPT}\n\nUser: ${String(turn.prompt || '').slice(0, 1500)}\n\nAssistant: ${clipped}`;
  const raw = await quickAsk(turn.participants || [turn.mode], ask, 60);
  const line = String(raw).replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
  const text = line.replace(/^(user|next message|suggestion)\s*:\s*/i, '').replace(/^["'“”*\s]+|["'“”*\s]+$/g, '').slice(0, 160);
  if (!text || /^none\.?$/i.test(text) || chat.turns.at(-1) !== turn) return; // nothing useful, or you already moved on
  chat.suggestion = { turnId: turn.id, text };
  store.saveChats();
  emit({ type: 'suggestion', chatId: chat.id, turnId: turn.id, text });
}

// ---- short chat titles: after the first reply, the model that answered names the chat (unless you renamed it) ----
const TITLE_PROMPT = 'Write a 3 to 6 word title for this conversation. Reply with only the title: no quotes, no "Title:", no full stop.';
async function autoTitle(ev) {
  if (ev.status !== 'done' || store.settings.autoTitles === false) return;
  const chat = findChat(ev.chatId);
  if (!chat || chat.titleByUser || chat.autoTitled) return;
  const turn = chat.turns.find((t) => t.id === ev.turnId);
  if (!turn || chat.turns.indexOf(turn) !== 0) return;
  const answer = [...turn.entries].reverse().find((e) => e.kind !== 'debate' && e.text)?.text || '';
  const ask = `${TITLE_PROMPT}\n\nUser: ${String(turn.prompt || (turn.attachments || []).map((a) => a.name).join(', ')).slice(0, 800)}\n\nAssistant: ${answer.slice(0, 1200)}`;
  const raw = await quickAsk(turn.participants || [turn.mode], ask, 40);
  const title = String(raw).replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
  const clean = title.replace(/^(title\s*:\s*)/i, '').replace(/^["'“”*#\s]+|["'“”*.\s]+$/g, '').slice(0, 60);
  if (!clean || chat.titleByUser) return;
  chat.title = clean;
  chat.autoTitled = true;
  store.saveChats();
  emit({ type: 'chat-renamed', chatId: chat.id, title: clean });
}

// ---- "it's done" notification when a reply finishes while you're in another window ----
/** A usage-limit warning: a toast in Duet, plus a Windows notification when Duet is in the background. */
let lastLimitNotification = null;
function notifyLimit(w) {
  emit({ type: 'limit-warning', warning: w });
  emit({ type: 'limits-changed' });
  try {
    if (!win || win.isDestroyed() || (win.isFocused() && !win.isMinimized())) return;
    const NotificationClass = process.env.DUET_TEST_NOTIFY ? global.__DuetTestNotification : Notification;
    const n = new NotificationClass({ title: w.pct >= 95 ? 'Duet: a limit is almost used up' : 'Duet: usage limit warning', body: w.text, icon: path.join(__dirname, '..', 'build', 'icon.png') });
    n.on('click', () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
    n.show();
    lastLimitNotification = n;
  } catch (err) { console.error('limit notification failed', err); }
}

function notifyTurnDone(ev) {
  try {
    if (!win || win.isDestroyed() || store.settings.notifyWhenDone === false) return;
    if (win.isFocused() && !win.isMinimized()) return;
    if (ev.status !== 'done' && ev.status !== 'error') return;
    const chat = findChat(ev.chatId);
    const turn = chat?.turns.find((t) => t.id === ev.turnId);
    if (!turn) return;
    const final = [...turn.entries].reverse().find((e) => e.kind !== 'debate' && e.text);
    const who = turn.mode === 'collaborate' ? 'The combined answer' : `${turn.mode === 'local' ? 'Your local model' : providers.byId[turn.mode]?.name || 'Duet'}'s reply`;
    const NotificationClass = process.env.DUET_TEST_NOTIFY ? global.__DuetTestNotification : Notification; // tests record instead of showing
    const n = new NotificationClass({
      title: ev.status === 'error' ? `Duet: a reply failed in "${chat.title}"` : `${who} is ready`,
      body: (final?.text || chat.title).replace(/```[\s\S]*?```/g, ' [code] ').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180),
      icon: path.join(__dirname, '..', 'build', 'icon.png'),
      silent: false,
    });
    n.on('click', () => {
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      emit({ type: 'open-chat', chatId: chat.id, turnId: turn.id });
    });
    n.show();
    lastNotification = n; // keep a reference so the click handler isn't garbage-collected
    win.flashFrame(true);
  } catch (err) { console.error('notification failed', err); }
}
let lastNotification = null;
const findChat = (id) => store.chats.find((c) => c.id === id);

// ---- activity: what is working right now (shown live in the UI) ----
const activities = new Map();
let activitySeq = 0;
const pushActivity = () => emit({ type: 'activity', list: [...activities.values()] });
/** Starts an activity; returns { update(label), end() }. meta.model = 'claude' | 'gemini' | 'brain'. */
function activity(label, meta = {}) {
  const id = ++activitySeq;
  activities.set(id, { id, label, startedAt: Date.now(), ...meta });
  pushActivity();
  return {
    update: (l) => { const a = activities.get(id); if (a) { a.label = l; pushActivity(); } },
    end: () => { if (activities.delete(id)) pushActivity(); },
  };
}
// ---- capacity: when Claude/Gemini count as unavailable and steps go to the local model ----
const capacity = {
  check(model) {
    const mark = capacityMarks.get(model);
    if (mark && mark.until > Date.now()) return { over: true, reason: `${mark.reason} (skipping until ${new Date(mark.until).toLocaleTimeString()})` };
    const lim = limits?.over(model);
    if (lim?.over) return lim;
    const budget = Number(store.settings[`${model}DailyBudget`]) || 0;
    if (budget > 0) {
      const used = usage.todayTokens(model);
      if (used >= budget) return { over: true, reason: `daily budget reached (${used.toLocaleString()} of ${budget.toLocaleString()} tokens today)` };
    }
    return { over: false };
  },
  mark(model, reason, detail = '') {
    // How much it had used today when it ran out: Duet's estimate of its allowance, for warnings next time.
    try { limits?.learn(model, usage.todayTokens(model)); emit({ type: 'limits-changed' }); } catch { /* best-effort */ }
    // When the error says when the model is back ("Resets in 74h13m"), skip it until then instead of retrying every hour.
    const back = resetFromError(`${reason}\n${detail}`);
    const cooldown = Date.now() + (Number(store.settings.capacityCooldownMin) || 60) * 60000;
    if (back) { try { limits?.ranOut(model, back); emit({ type: 'limits-changed' }); } catch { /* best-effort */ } }
    capacityMarks.set(model, { until: Math.max(cooldown, back || 0), reason: String(reason).slice(0, 160) });
    emit({ type: 'capacity-changed' });
  },
  status() {
    const out = {};
    for (const mdl of ['claude', 'gemini', 'chatgpt', 'grok']) {
      const c = capacity.check(mdl);
      const budget = Number(store.settings[`${mdl}DailyBudget`]) || 0;
      out[mdl] = { ...c, until: capacityMarks.get(mdl)?.until || null, budget, usedToday: usage.todayTokens(mdl) };
    }
    return out;
  },
};

/** Asks the UI to approve a command (when tool access is set to 'ask'). */
function approveTool(req, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    // "Always allow" earlier in this chat covers it: no question.
    const rule = allowRule(req);
    const chat = store.chats.find((c) => c.id === req.chatId);
    if (rule && chat?.allowRules?.includes(rule.key)) return resolve(true);
    pendingApprovals.set(req.id, { resolve, req });
    emit({ type: 'approve-tool', ...req, always: rule?.label || null });
    // Stop (or deleting the chat) while it waits: answer "no" so the turn can finish.
    signal?.addEventListener('abort', () => { if (pendingApprovals.delete(req.id)) { emit({ type: 'approve-done', id: req.id }); resolve(false); } }, { once: true });
  });
}

/** Runs fn while showing an activity. */
async function withActivity(label, meta, fn) {
  const a = activity(label, meta);
  try { return await fn(a); } finally { a.end(); }
}

function registerIpc() {
  ipcMain.handle('chats:list', () => store.chats);

  ipcMain.handle('chats:create', (_e, folderId) => createChat(folderId || null));
  ipcMain.handle('chats:move', (_e, { ids, folderId }) => {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    const to = folderId && chatFolder(folderId) ? folderId : null;
    for (const c of store.chats) if (set.has(c.id)) { if (to) c.folderId = to; else delete c.folderId; }
    store.saveChats();
    return true;
  });
  ipcMain.handle('folders:pickDir', async (_e, current) => {
    const r = await dialog.showOpenDialog(win, { title: 'Folder on your PC for this project', defaultPath: current || store.settings.projectDir || app.getPath('documents'), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  // A folder that is removed sends its chats back to the main list (they are not deleted).
  ipcMain.handle('folders:remove', (_e, id) => {
    for (const c of store.chats) if (c.folderId === id) delete c.folderId;
    store.saveChats();
    store.saveSettings({ chatFolders: (store.settings.chatFolders || []).filter((f) => f.id !== id) });
    return store.settings.chatFolders;
  });

  ipcMain.handle('chats:delete', (_e, id) => {
    for (const r of running.values()) if (r.chat.id === id) r.stop();
    let kept = false;
    try { kept = chatMemory?.enqueue(findChat(id)) || false; } catch (e) { console.error('chat memory', e.message); }
    store.chats = store.chats.filter((c) => c.id !== id);
    store.saveChats();
    attachments.removeChat(id);
    return { deleted: true, kept };
  });
  ipcMain.handle('chats:deleteMany', (_e, ids) => {
    const set = new Set(Array.isArray(ids) ? ids : []);
    for (const r of running.values()) if (set.has(r.chat.id)) r.stop();
    let kept = 0;
    for (const c of store.chats) if (set.has(c.id)) { try { if (chatMemory?.enqueue(c)) kept++; } catch { /* skip */ } }
    store.chats = store.chats.filter((c) => !set.has(c.id));
    store.saveChats();
    for (const id of set) attachments.removeChat(id);
    return { deleted: set.size, kept };
  });

  // ---- attachments ----
  ipcMain.handle('attach:bytes', (_e, { chatId, name, bytes }) => attachments.saveBytes(chatId, name, bytes));
  ipcMain.handle('attach:pick', async (_e, chatId) => {
    const r = await dialog.showOpenDialog(win, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    const out = [];
    for (const f of r.filePaths) { try { out.push(attachments.saveFile(chatId, f)); } catch (err) { out.push({ error: err.message, name: path.basename(f) }); } }
    return out;
  });
  ipcMain.handle('attach:remove', (_e, { chatId, file }) => { attachments.remove(chatId, file); return true; });
  ipcMain.handle('attach:open', (_e, { chatId, file }) => { const p = attachments.resolve(chatId, file); return p ? shell.openPath(p) : 'not found'; });

  ipcMain.handle('chats:rename', (_e, { id, title }) => {
    const c = findChat(id);
    if (c) { c.title = String(title).slice(0, 120) || c.title; c.titleByUser = true; store.saveChats(); }
    return c;
  });
  // Project folder per chat: null = use the default from Settings, '' = no folder, otherwise a path.
  ipcMain.handle('chats:folder', async (_e, { id, mode }) => {
    const c = findChat(id);
    if (!c) return null;
    if (mode === 'pick') {
      const r = await dialog.showOpenDialog(win, { title: `Project folder for "${c.title}"`, defaultPath: c.projectDir || store.settings.projectDir || app.getPath('documents'), properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled) return { projectDir: c.projectDir ?? null };
      c.projectDir = r.filePaths[0];
    } else if (mode === 'none') c.projectDir = '';
    else c.projectDir = null; // default
    store.saveChats();
    return { projectDir: c.projectDir };
  });
  // A folder dropped onto the window: must be a real folder on disk.
  ipcMain.handle('chats:setFolder', (_e, { id, dir }) => {
    const c = findChat(id);
    if (!c) throw new Error('That chat no longer exists.');
    const full = path.resolve(String(dir || ''));
    let ok = false;
    try { ok = require('fs').statSync(full).isDirectory(); } catch { /* missing */ }
    if (!dir || !ok) throw new Error('That is not a folder Duet can open.');
    c.projectDir = full;
    store.saveChats();
    return { projectDir: c.projectDir };
  });
  // Folders only: openPath on a file would run it (.exe, .bat, .lnk).
  ipcMain.handle('chats:openFolder', (_e, dir) => { try { return dir && require('fs').statSync(String(dir)).isDirectory() ? shell.openPath(String(dir)) : 'missing'; } catch { return 'missing'; } });
  // "Always allow" rules of a chat: forget one (key) or all (no key).
  ipcMain.handle('chats:forgetAllowed', (_e, { id, key }) => {
    const c = findChat(id);
    if (!c) return [];
    c.allowRules = key ? (c.allowRules || []).filter((k) => k !== key) : [];
    store.saveChats();
    emit({ type: 'allow-rules', chatId: c.id, rules: c.allowRules });
    return c.allowRules;
  });
  // Pinning puts the chat at the top of the pinned ones; unpinning forgets its place.
  ipcMain.handle('chats:pin', (_e, { id, pinned }) => {
    const c = findChat(id);
    if (!c) return false;
    c.pinned = !!pinned;
    if (c.pinned) c.pinOrder = Math.min(0, ...store.chats.filter((x) => x.pinned && x !== c && x.pinOrder != null).map((x) => x.pinOrder)) - 1;
    else delete c.pinOrder;
    store.saveChats();
    return { pinned: c.pinned, pinOrder: c.pinOrder ?? null };
  });
  // The pinned chats in the order you dragged them to (ids, top first).
  ipcMain.handle('chats:pinOrder', (_e, ids) => {
    (ids || []).forEach((id, i) => { const c = findChat(id); if (c?.pinned) c.pinOrder = i; });
    store.saveChats();
    return true;
  });

  ipcMain.handle('turn:send', (_e, params) => startTurn(params));

  // Edit and resend: replaces a message (and every message after it) with the edited one, then sends it
  // the same way as before: same models, rounds and attachments. Claude, Gemini and the local model start
  // fresh sessions with a recap of the messages that remain, so they don't remember the replaced exchange.
  // Try again only the model(s) that failed in a message, in place.
  ipcMain.handle('turn:retry', (_e, { chatId, turnId, entryIds }) => startTurn({ chatId, retry: { turnId, entryIds: Array.isArray(entryIds) ? entryIds.map(String) : [] } }));

  ipcMain.handle('turn:edit', (_e, { chatId, turnId, prompt }) => {
    const chat = findChat(chatId);
    if (!chat) throw new Error('Chat not found');
    if ([...running.values()].some((r) => r.chat.id === chatId)) throw new Error('Wait for the current reply to finish.');
    const i = chat.turns.findIndex((t) => t.id === turnId);
    if (i < 0) throw new Error('That message is no longer in this chat.');
    const text = String(prompt || '');
    const old = chat.turns[i];
    if (!text.trim() && !(old.attachments || []).length) throw new Error('The message is empty.');
    const removed = chat.turns.length - i;
    // If the new message can't start (a model switched off, say), the chat goes back exactly as it was.
    const before = { turns: structuredClone(chat.turns), sessions: structuredClone(chat.sessions), title: chat.title, autoTitled: chat.autoTitled };
    chat.turns = chat.turns.slice(0, i);
    // Fresh sessions for every model, and the earlier messages count as unseen so each one gets them as a recap.
    for (const m of providers.IDS) if (m !== 'local') chat.sessions[m] = { id: null, seen: 0 };
    if (chat.sessions.local) chat.sessions.local = { messages: [], seen: 0 };
    for (const t of chat.turns) delete t.seenBy;
    // Editing the first message: let the title follow the new text unless you named the chat yourself.
    if (i === 0 && !chat.titleByUser) { chat.title = 'New chat'; chat.autoTitled = false; }
    let res;
    try {
      res = startTurn({
        chatId, mode: old.mode, rounds: old.rounds, prompt: text,
        participants: old.participants || ['claude', 'gemini'],
        files: (old.attachments || []).map((a) => a.file),
      });
    } catch (e) {
      Object.assign(chat, before);
      store.saveChats();
      throw e;
    }
    // Files attached to the later messages go with them; the edited message keeps its own.
    const keepFiles = new Set((old.attachments || []).map((a) => a.file));
    for (const t of before.turns.slice(i + 1)) for (const a of t.attachments || []) if (!keepFiles.has(a.file)) { try { attachments.remove(chatId, a.file); } catch { /* already gone */ } }
    store.saveChats();
    return { ...res, removed, keep: i };
  });

  ipcMain.handle('turn:stop', (_e, turnId) => { running.get(turnId)?.stop(); return true; });

  ipcMain.handle('settings:get', () => ({ ...store.settings, workspace: store.workspace }));
  registerRest();
}

function createChat(folderId = null) {
  const chat = {
    id: crypto.randomUUID(), title: 'New chat', createdAt: Date.now(), updatedAt: Date.now(),
    sessions: { claude: { id: null, seen: 0 }, gemini: { id: null, seen: 0 } }, turns: [],
  };
  if (folderId && chatFolder(folderId)) chat.folderId = folderId;
  store.chats.unshift(chat);
  store.saveChats();
  return chat;
}

/** Sidebar folders (Settings → chatFolders): { id, name, dir, collapsed }. A folder's dir is the project folder of its chats. */
function chatFolder(id) { return (store.settings.chatFolders || []).find((f) => f.id === id) || null; }
/** The project folder a chat works in: its own, else its sidebar folder's, else none (null = the default from Settings). */
function chatProjectDir(chat) { return chat?.projectDir != null ? chat.projectDir : chatFolder(chat?.folderId)?.dir || null; }

/** Starts a message in a chat (from the main window or the quick-ask window). */
function startTurn({ chatId, mode, rounds, prompt, participants, files, retry = null, actor = null, unattended = false, noActor = false }) {
  {
    const chat = findChat(chatId);
    if (!chat) throw new Error('Chat not found');
    if ([...running.values()].some((r) => r.chat.id === chatId)) throw new Error('This chat is already busy');
    // Cloud models switched off by an owner: nothing is sent to them, whatever the window asked for.
    if (!retry && !require('./providers').externalOn() && [mode, ...(participants || [])].some((m) => m && m !== 'local' && require('./providers').byId[m])) throw new Error('Cloud models are switched off by an owner (Galaxy → Governance). Use the local model.');
    // Retrying failed parts of a message: everything comes from the message itself, never from the window.
    if (retry) {
      const turn = chat.turns.find((t) => t.id === retry.turnId);
      if (!turn) throw new Error('That message is no longer in this chat.');
      const ids = (retry.entryIds || []).filter((id) => turn.entries.some((e) => e.id === id && (e.status === 'error' || e.status === 'stopped')));
      if (!ids.length) throw new Error('There is nothing to retry in that message.');
      retry = { turn, entryIds: ids };
      ({ mode, rounds, prompt } = turn);
      participants = turn.participants;
      files = (turn.attachments || []).map((a) => a.file);
      const need = [...new Set(turn.entries.filter((e) => ids.includes(e.id)).map((e) => e.handoff?.from || e.model))];
      const off = need.filter((m) => !providers.enabledModels(store.settings).includes(m));
      if (off.length) throw new Error(`${off.map((m) => providers.byId[m]?.name || m).join(' and ')} is switched off. Turn it on in Settings → Models.`);
    }
    // Attachments are looked up here by name, never trusted as paths from the window.
    const attached = (files || []).map((f) => { try { return attachments.info(chatId, path.basename(f)); } catch { return null; } }).filter(Boolean);
    if (!retry && ((!chat.turns.length && !chat.titleByUser) || chat.title === 'New chat')) {
      chat.title = (prompt.replace(/\s+/g, ' ').trim() || attached.map((a) => a.name).join(', ')).slice(0, 60) || 'New chat';
    }
    // Only the models switched on in Settings → Models can answer.
    const on = providers.enabledModels(store.settings);
    const allowed = (m) => on.includes(m);
    if (!retry && mode !== 'collaborate' && !allowed(mode)) throw new Error(`${providers.byId[mode]?.name || mode} is switched off. Turn it on in Settings → Models.`);
    if (mode === 'collaborate' && !retry) {
      participants = (participants || []).filter(allowed);
      if (participants.length < 2) participants = on.filter((m) => m !== 'local').slice(0, 2);
      if (participants.length < 2) participants = on.slice(0, 2);
      if (participants.length < 2) throw new Error('Collaborate needs at least two models. Turn on another one in Settings → Models.');
    }
    const exes = {
      claude: resolveExe('claude', store.settings.claudePath),
      gemini: resolveExe('agy', store.settings.agyPath),
      chatgpt: allowed('chatgpt') ? resolveExe('codex', store.settings.codexPath) : null,
      grok: allowed('grok') ? resolveExe('grok', store.settings.grokPath) : null,
    };
    // This chat's own project folder, when it has one, replaces the default from Settings.
    const pdir = chatProjectDir(chat);
    const settings = pdir != null ? { ...store.settings, projectDir: pdir } : store.settings;
    const runner = new TurnRunner({
      chat, mode, rounds, prompt, participants, settings, exes, emit, save: () => store.saveChats(),
      brain, workspace: store.workspace, activity, usage, local, capacity, approveTool, artifacts, attached, limits,
      apiKey: (id) => keys.get(id),
      // A model picked automatically for an API key is remembered, so the next message asks for the same one.
      onModelPicked: (id, name) => { if (!store.settings[`${id}Model`]) { store.saveSettings({ [`${id}Model`]: name }); emit({ type: 'settings-changed' }); } },
      retry,
    });
    // Who is talking (the owner chosen in the window); only a real owner counts. Background turns have none.
    // noActor: a task from a channel or a schedule speaks for no owner (no private memories, no owner session kept alive).
    if (!retry) { try { runner.turn.actor = isBackgroundChat(chat) || noActor ? null : sharedOf(brain).ownerAuth.actorFor(actor ? String(actor) : null); } catch { runner.turn.actor = null; } }
    // Started by Duet itself while idle (not by an owner): risky steps are refused and queued, never asked about.
    runner.turn.unattended = !!unattended;
    running.set(runner.turn.id, runner);
    if (!isBackgroundChat(chat)) lastUserTurnAt = Date.now();
    const bgEnd = isBackgroundChat(chat) ? resources.track(chat.objective ? 'objective' : 'evolution') : null;
    (retry ? runner.runRetry() : runner.run()).finally(() => {
      bgEnd?.();
      running.delete(runner.turn.id);
      refreshLocalBriefing();
      const last = runner.turn.entries.filter((e) => e.model === 'local').at(-1);
      const ok = runner.turn.status === 'done' && last?.status !== 'error';
      const note = String(last?.error?.message || last?.text || '').slice(-600);
      if (chat.evolution) evolution?.codeEnded(chat.id, ok, note);
      if (chat.evolutionReview) evolution?.reviewEnded(ok, note);
    });
    return { turnId: runner.turn.id, turn: runner.turn, title: chat.title };
  }
}

function registerRest() {
  // ---- brain ----
  const refreshContext = () => { try { if (store.settings.useBrain !== false) brain.writeContext(store.workspace); } catch { /* next turn */ } };
  ipcMain.handle('brain:stats', () => ({ ...brain.stats(), learning: !!learning, learningClaude: !!learningClaude }));
  ipcMain.handle('brain:memories', () => brain.listMemories());
  ipcMain.handle('brain:loop', () => brain.loop());
  ipcMain.handle('brain:setTags', (_e, { kind, id, tags }) => { const r = kind === 'skill' ? brain.setSkillTags(id, tags) : brain.setMemoryTags(id, tags); refreshContext(); return r; });
  ipcMain.handle('brain:keepPrivate', (_e, name) => { const r = brain.keepPrivate(name); refreshContext(); return r; });
  // Changes that rewrite or remove memories are committed before and after, so History can always put them back.
  const snap = async (msg, fn) => { try { await strand?.commit(`before ${msg}`); } catch { /* no git */ } const r = fn(); refreshContext(); strand?.commit(msg).catch(() => {}); return r; };
  ipcMain.handle('brain:merge', (_e, { a, b }) => snap(`merging ${b} into ${a}`, () => brain.mergeMemories(a, b)));
  ipcMain.handle('brain:renameMemory', (_e, { from, to }) => snap(`renaming ${from} to ${to}`, () => brain.renameMemory(String(from), String(to), { by: 'user' })));
  ipcMain.handle('brain:acceptLink', (_e, { from, to, phrase }) => { const r = brain.acceptLink(String(from), String(to), String(phrase || '')); refreshContext(); return r; });
  ipcMain.handle('brain:dismissLink', (_e, { from, to }) => brain.dismissLink(String(from), String(to)));
  ipcMain.handle('brain:memoryHistory', (_e, name) => strand.memoryHistory(String(name), 20));
  ipcMain.handle('brain:restoreMemory', async (_e, { name, hash }) => { const r = await strand.restoreMemory(String(name), String(hash), 'user'); refreshContext(); return r; });
  ipcMain.handle('brain:dismissMerge', (_e, { a, b }) => brain.dismissMerge(a, b));
  ipcMain.handle('brain:loopStep', () => brain.loopStep());
  // Your edits keep where a memory came from; the change goes into its history.
  ipcMain.handle('brain:saveMemory', (_e, mem) => {
    const isNew = !brain.getMemory(mem.name || mem.description);
    // Creating a new one with a name that's taken would overwrite that memory: say so instead.
    if (mem.isNew && !isNew) throw new Error(`A memory named "${brain.getMemory(mem.name || mem.description).name}" already exists. Pick another name, or open that one to edit it.`);
    delete mem.isNew;
    const m = brain.saveMemory({ ...mem, source: 'user' }, { by: 'user', how: isNew ? 'written' : 'edited' });
    refreshContext();
    return m;
  });
  ipcMain.handle('brain:deleteMemory', (_e, name) => snap(`forgetting ${name}`, () => brain.deleteMemory(name)));
  // Shows the file a memory was imported from (only paths recorded on a memory, never one from the window).
  ipcMain.handle('brain:revealOrigin', (_e, name) => {
    const m = brain.getMemory(name);
    const file = m?.provenance?.file;
    if (!file || !require('fs').existsSync(file)) return false;
    shell.showItemInFolder(file);
    return true;
  });
  ipcMain.handle('brain:skills', () => brain.listSkills());
  const syncSkills = () => withActivity('Syncing skills to both models', { model: 'brain' }, () => {
    if (store.settings.useBrain !== false) brain.applyToWorkspace(store.workspace);
  });
  ipcMain.handle('brain:setSkill', async (_e, { id, model, enabled }) => { brain.setSkill(id, model, enabled); await syncSkills(); return brain.listSkills(); });
  ipcMain.handle('brain:readSkill', (_e, id) => brain.readSkill(id));
  ipcMain.handle('brain:createSkill', async (_e, input) => { const s = brain.createSkill(input); await syncSkills(); return s; });
  ipcMain.handle('brain:importSkills', async (_e, dir) => { const names = brain.importSkillFolder(dir); await syncSkills(); return names; });
  ipcMain.handle('brain:deleteSkill', async (_e, id) => { brain.deleteSkill(id); await syncSkills(); return true; });
  ipcMain.handle('activity:list', () => [...activities.values()]);
  ipcMain.handle('usage:summary', (_e, opts) => usage.summary(opts || {}));
  ipcMain.handle('limits:status', () => limits.status());
  // ---- local models ----
  ipcMain.handle('local:status', async () => ({
    ...(await local.status()), loadedModels: await local.loaded(), loading: !!loadingModel,
    pulling: pulling && { name: pulling.name, progress: pulling.progress },
    helper: helper?.status() || null, // the CPU helper model: on, port, failures, last error
  }));
  // Load = bring the model into GPU/RAM and prime it with the brain (memories, tools, skills).
  const loadLocalModel = () => {
    if (loadingModel) return loadingModel;
    llama.arm(); // you turned it on (Power, Load, or "Load when Duet starts")
    const name = store.settings.localModel;
    const act = activity(`Loading ${name} into memory (with the brain)`, { model: 'local' });
    emit({ type: 'local-state' });
    loadingModel = local.load(localSystemPrompt({ local, brain, settings: store.settings, workspace: store.workspace, useBrain: store.settings.useBrain !== false }), quietToolsFor(local, store.settings.useBrain !== false, store.settings.useBrain !== false ? headToolDefsFor(brain, artifacts) : []))
      .finally(() => { loadingModel = null; act.end(); emit({ type: 'local-state' }); });
    return loadingModel;
  };
  ipcMain.handle('local:load', () => loadLocalModel());
  powerOnLocal = loadLocalModel;
  // After a turn: if the local model's memory updates have grown (memories saved by any model, imports, reflection),
  // rebuild its snapshot and read it in now, while nobody is waiting, instead of on your next message. Only when
  // llama.cpp is already running and no turn is in progress.
  let refreshTimer = null;
  refreshLocalBriefing = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        if (store.settings.localKind !== 'llamacpp' || !llama?.running() || running.size || loadingModel || store.settings.useBrain === false) return;
        const b = brain.localBriefing({ noRebase: true });
        if (b.deltaTokens < 500) return;
        brain.rebaseLocal();
        await loadLocalModel();
      } catch { /* the next message reads it instead */ }
    }, 4000);
  };
  // Optional: load the local model as soon as Duet starts, so the first message doesn't wait for it.
  if (store.settings.localAutoLoad && store.settings.localModel) {
    setTimeout(() => loadLocalModel().catch((err) => emit({ type: 'toast', text: `Couldn't load the local model at start-up: ${err.message}` })), 4000);
  }
  ipcMain.handle('local:speedTest', async () => {
    const system = localSystemPrompt({ local, brain, settings: store.settings, workspace: store.workspace, useBrain: store.settings.useBrain !== false });
    llama.arm();
    const r = await withActivity(`Speed-testing ${store.settings.localModel}`, { model: 'local' }, () => local.speedTest(system));
    emit({ type: 'local-state' });
    return r;
  });
  // Release = unload from GPU/RAM so the memory is free while you're not using Duet.
  ipcMain.handle('local:release', async () => {
    llama.disarm();
    const r = await withActivity('Releasing the local model from memory', { model: 'local' }, () => local.release());
    emit({ type: 'local-state' });
    return r;
  });
  ipcMain.handle('local:start', () => { llama.arm(); return withActivity(local.cfg().kind === 'llamacpp' ? 'Starting llama.cpp' : local.cfg().kind === 'polystrata' ? 'Starting PolyStrata (a big model can take a few minutes)' : local.cfg().kind === 'strata' ? 'Starting the Strata preset (a big model can take a few minutes)' : 'Starting the local server', { model: 'local' }, () => local.ensureServer()); });
  ipcMain.handle('local:use', (_e, name) => store.saveSettings({ localModel: name }));
  ipcMain.handle('local:remove', async (_e, name) => {
    await local.remove(name);
    if (store.settings.localModel === name) store.saveSettings({ localModel: '' });
    return true;
  });
  ipcMain.handle('local:pull', async (_e, name) => {
    if (pulling) throw new Error(`Already downloading ${pulling.name}.`);
    const controller = new AbortController();
    pulling = { name, controller, progress: { status: 'starting' } };
    const act = activity(`Downloading ${name}`, { model: 'local' });
    let last = 0;
    try {
      await local.pull(name, (p) => {
        pulling.progress = p;
        if (Date.now() - last > 250 || p.status === 'success') {
          last = Date.now();
          if (p.total) act.update(`Downloading ${name} · ${Math.floor((p.completed || 0) / p.total * 100)}%`);
          emit({ type: 'pull-progress', name, ...p });
        }
      }, controller.signal);
      if (!store.settings.localModel) store.saveSettings({ localModel: name });
      return true;
    } finally {
      pulling = null;
      act.end();
      emit({ type: 'pull-progress', name, status: 'done' });
    }
  });
  ipcMain.handle('local:cancelPull', () => { pulling?.controller.abort(); return true; });

  // ---- llama.cpp built in (no Ollama) ----
  // Long jobs (installing, downloading a model, auto-tune) report progress as events and can be cancelled.
  let llamaJob = null;
  const llamaRun = async (kind, label, fn) => {
    if (llamaJob) throw new Error(`Busy: ${llamaJob.label}. Wait for it or cancel it first.`);
    const controller = new AbortController();
    llamaJob = { kind, label, controller, progress: { status: 'starting' } };
    const act = activity(label, { model: 'local' });
    let last = 0;
    const progress = (p) => {
      llamaJob.progress = p;
      if (Date.now() - last > 250 || p.status === 'success' || p.row) {
        last = Date.now();
        if (p.total) act.update(`${label} · ${Math.floor((p.completed || 0) / p.total * 100)}%`);
        else if (p.status) act.update(p.status);
        emit({ type: 'llama-progress', job: kind, label, ...p });
      }
    };
    try { return await fn(progress, controller.signal); }
    finally { llamaJob = null; act.end(); emit({ type: 'llama-progress', job: kind, status: 'done' }); emit({ type: 'local-changed' }); }
  };
  ipcMain.handle('llama:job', () => (llamaJob ? { kind: llamaJob.kind, label: llamaJob.label, ...llamaJob.progress } : null));
  ipcMain.handle('llama:cancel', () => { llamaJob?.controller.abort(); return true; });
  ipcMain.handle('llama:gpu', () => llama.gpu());
  ipcMain.handle('llama:latest', async () => { try { return await llama.latest(); } catch (e) { return { error: e.message }; } });
  ipcMain.handle('llama:install', () => llamaRun('install', 'Installing llama.cpp', (p, signal) => llama.install(p, signal)));
  ipcMain.handle('llama:hfFiles', (_e, repo) => llama.hfFiles(repo));
  ipcMain.handle('llama:hfSearch', (_e, opts) => llama.hfSearch(opts || {}));
  // GPU memory and system RAM, so the Hugging Face list can say which files fit.
  ipcMain.handle('llama:system', async () => {
    const g = await llama.gpu().catch(() => ({}));
    return { gpu: g.name || null, vramMiB: g.memMiB || 0, ramMiB: Math.round(require('os').totalmem() / 2 ** 20), ctx: Number(store.settings.localCtx) || 32768 };
  });
  ipcMain.handle('llama:download', (_e, { repo, file, use }) => llamaRun('download', `Downloading ${file}`, async (p, signal) => {
    const r = await llama.hfDownload(repo, file, p, signal);
    // Installed by you: always listed, even when "uncensored only" hides other models.
    const mine = new Set(store.settings.userInstalled || []);
    mine.add(r.name);
    const patch = { userInstalled: [...mine] };
    if (use || !store.settings.localModel || store.settings.localKind === 'llamacpp' && !llama.resolve(store.settings.localModel)) patch.localModel = r.name;
    store.saveSettings(patch);
    return { ...r, used: !!patch.localModel };
  }));
  // ---- Models → Control (modded build) ----
  ipcMain.handle("strand:stats", () => strand.stats());
  // ---- Galaxy: the tool galaxy, with the memory helix and the chat's Möbius folds at its heart ----
  const galaxyBox = () => buildToolbox({ brain, artifacts });
  ipcMain.handle('galaxy:snapshot', (_e, chatId) => {
    const g = sharedOf(brain).galaxy;
    const snap = g.snapshot(galaxyBox());
    const helix = strand?.helix;
    const quar = brain.quarantined();
    const mems = brain.listMemories().slice(0, 160).map((m) => { const c = brain.confidence(m.name) || {}; return { name: m.name, type: m.type, description: String(m.description || '').slice(0, 160), links: (m.outlinks || []).length, confidence: c.score, basis: c.basis, quarantine: quar[m.name] || null }; });
    const eps = helix ? helix.episodes().slice(-60).map((e) => ({ id: e.id, at: e.at, chat: e.chatTitle, prompt: String(e.prompt || '').slice(0, 160) })) : [];
    const epIds = new Set(eps.map((e) => e.id));
    const pairs = helix ? Object.entries(helix.pairs).map(([k, p]) => { const i = k.indexOf('|'); return { ep: k.slice(0, i), mem: k.slice(i + 1), w: p.w }; }).filter((p) => epIds.has(p.ep)).slice(-400) : [];
    const chat = chatId ? findChat(chatId) : null;
    const folds = (chat?.sessions?.local?.messages || []).filter((m) => m.role === 'user' && /^\[Folded task \d+\]/.test(String(m.content || ''))).map((m) => String(m.content).replace(/^\[Folded task (\d+)\]\s*/, '#$1 ').slice(0, 140));
    const imm = brain.state.immune || null;
    const immune = { quarantine: Object.entries(quar).map(([name, q]) => ({ name, ...q })), contradictions: (imm?.contradictions || []).slice(0, 12), at: imm?.at || null, scanned: imm?.scanned || 0 };
    return { ...snap, immune, model: brain.state?.localIdentity?.name || 'Local', helix: { memories: mems, episodes: eps, pairs, stats: helix?.stats() || null }, folds, chatTitle: chat?.title || null };
  });
  // ---- Governance: equal owners, emergency stop, holds, policy, audit ----
  const gov = () => sharedOf(brain).governance;
  // The mode a Duet without one gets comes from the old tool switch; the project folders are the write scope.
  try {
    gov().settings = () => store.settings;
    require('./providers').setExternalAllowed(() => gov().external());
    gov().roots = () => [store.workspace, store.settings.projectDir, ...(store.settings.chatFolders || []).map((f) => f.dir)].filter(Boolean);
  } catch (e) { console.error('governance scope setup failed', e.message); }
  /** The old tool switch follows the mode, so Assisted asks once (through governance) and Chat declares no tools. */
  const syncToolSwitch = (mode) => { const v = mode === 'chat' ? 'off' : 'full'; if (store.settings.localTools !== v) store.saveSettings({ localTools: v }); };
  ipcMain.handle('governance:mode', (_e, by, mode) => { ownerGate(by); gov().setMode(String(by), String(mode)); syncToolSwitch(String(mode)); emit({ type: 'governance-changed' }); emit({ type: 'settings-changed' }); return gov().status(); });
  // ---- Skill registry: owners review which skills the local models may load ----
  const skillReg = () => sharedOf(brain).skills;
  ipcMain.handle('skills:list', () => ({ entries: skillReg().entries().map((e) => ({ ...e, findings: require('./skillreg').scan(e.dir) })), activations: skillReg().activations(30) }));
  ipcMain.handle('skills:approve', (_e, by, id, note) => { ownerGate(by); const r = skillReg().approve(String(by), String(id), String(note || '')); gov().audit({ actor: String(by), action: 'skill-approve', detail: `${id} ${r.checksum.slice(0, 16)}` }); return r; });
  ipcMain.handle('skills:reject', (_e, by, id, why) => { ownerGate(by); const r = skillReg().reject(String(by), String(id), String(why || '')); gov().audit({ actor: String(by), action: 'skill-reject', detail: String(id) }); return r; });
  ipcMain.handle('skills:revoke', (_e, by, id) => { ownerGate(by); skillReg().revoke(String(by), String(id)); gov().audit({ actor: String(by), action: 'skill-revoke', detail: String(id) }); return true; });
  ipcMain.handle('governance:external', (_e, by, on) => { ownerGate(by); gov().setExternal(String(by), !!on); emit({ type: 'governance-changed' }); emit({ type: 'settings-changed' }); return gov().status(); });
  ipcMain.handle('governance:grant', (_e, by, spec) => { ownerGate(by); const g = gov().grant(String(by), spec || {}); emit({ type: 'governance-changed' }); return g; });
  ipcMain.handle('governance:revoke', (_e, by, id) => { ownerGate(by); gov().revoke(String(by), String(id)); emit({ type: 'governance-changed' }); return gov().status(); });
  ipcMain.handle('governance:dismiss', (_e, by, id) => { ownerGate(by); gov().dismiss(String(by), String(id)); emit({ type: 'governance-changed' }); return gov().status(); });
  // Owner sign-in: once any owner has a PIN, owner actions need that owner signed in (the emergency stop never does).
  const auth = () => sharedOf(brain).ownerAuth;
  const ownerOk = (by) => {
    if (auth().allowed(String(by))) return true;
    if (auth().required() && gov().isOwner(String(by))) throw new Error('Sign in as that owner first (Galaxy → Governance).');
    return false;
  };
  const ownerGate = (by) => { if (!ownerOk(by)) throw new Error('only an owner can do that'); };
  ipcMain.handle('auth:status', () => ({ ...auth().status(), owners: gov().owners().map((o) => ({ id: o.id, name: o.name, pin: auth().hasPin(o.id) })) }));
  ipcMain.handle('auth:unlock', (_e, owner, pin) => { const r = auth().unlock(String(owner), String(pin ?? '')); gov().audit({ actor: String(owner), action: 'sign-in', detail: r.ok ? 'ok' : r.reason }); emit({ type: 'governance-changed' }); return r; });
  ipcMain.handle('auth:lock', () => { const was = auth().current(); auth().lock(); if (was) gov().audit({ actor: was, action: 'sign-out', detail: '' }); emit({ type: 'governance-changed' }); return true; });
  ipcMain.handle('auth:setPin', (_e, owner, pin, current) => {
    if (auth().required() && auth().current() !== String(owner)) throw new Error('Sign in as that owner to set or change their PIN.');
    auth().setPin(String(owner), String(pin ?? ''), current == null ? null : String(current));
    auth().unlock(String(owner), String(pin));
    gov().audit({ actor: String(owner), action: 'pin-set', detail: '' });
    emit({ type: 'governance-changed' });
    return auth().status();
  });
  ipcMain.handle('auth:resetPin', (_e, owner, by, byPin) => { auth().resetPin(String(owner), String(by), String(byPin ?? '')); gov().audit({ actor: String(by), action: 'pin-reset', detail: String(owner) }); emit({ type: 'governance-changed' }); return auth().status(); });
  ipcMain.handle('governance:status', () => ({ ...gov().status(), sandbox: process.platform === 'win32' }));
  ipcMain.handle('governance:stop', (_e, by, reason) => {
    const s = gov().stop(String(by), String(reason || ''));
    for (const r of running.values()) { try { r.stop(); } catch { /* already ending */ } }
    try { const jobs = sharedOf(brain).jobs; for (const j of jobs.list()) if (j.running) jobs.stop(j.id); } catch { /* no jobs */ }
    emit({ type: 'governance-changed', stopped: s });
    try { sharedOf(brain).notifier.notify({ kind: 'governance', importance: 'critical', title: 'Emergency stop', body: `by ${by}${reason ? `: ${reason}` : ''}`, key: `stop-${Date.now()}` }); } catch { /* no notifier */ }
    return s;
  });
  ipcMain.handle('governance:resume', (_e, by) => { ownerGate(by); gov().resume(String(by)); emit({ type: 'governance-changed', stopped: null }); return true; });
  ipcMain.handle('governance:hold', (_e, by, kind, reason) => { ownerGate(by); gov().hold(String(by), String(kind), String(reason || '')); emit({ type: 'governance-changed' }); return gov().status(); });
  ipcMain.handle('governance:release', (_e, by, kind) => { ownerGate(by); const r = gov().release(String(by), String(kind)); emit({ type: 'governance-changed' }); return r; });
  ipcMain.handle('governance:policy', (_e, by, kind, value) => { ownerGate(by); gov().setPolicy(String(by), String(kind), String(value)); emit({ type: 'governance-changed' }); return gov().status(); });
  ipcMain.handle('governance:renameOwner', (_e, by, id, name) => { ownerGate(by); gov().renameOwner(String(by), String(id), String(name)); return gov().status(); });
  ipcMain.handle('governance:verify', () => gov().verify());
  ipcMain.handle('governance:recent', (_e, n) => gov().recent(Math.min(200, Number(n) || 50)));
  // ---- Security Center (A14/A17): read-only audit list, live agents, owner-control state; masked, validated ----
  require('./securitycenter').register(ipcMain, {
    gov,
    auditDir: () => gov().dir,
    skills: () => sharedOf(brain).skills,
    sources: () => { const sh = sharedOf(brain); return { running, workers: sh.workers, jobs: sh.jobs, objectives: sh.objectives, activities }; },
  });
  // ---- Independent evaluator: fresh held-out tests scored by code; never starts the model by itself ----
  let evalRun = null;
  ipcMain.handle('evaluator:status', () => { const ev = sharedOf(brain).evaluator; return { history: ev.history(12), verify: ev.verify(), nextLevel: ev.nextLevel(), running: !!evalRun }; });
  ipcMain.handle('evaluator:run', async (_e, by, opts = {}) => {
    if (!ownerOk(by)) throw new Error('only an owner can run the evaluator');
    if (evalRun) throw new Error('an evaluation is already running');
    // Same rule as quick answers: with manual start, the model counts as on only after an owner turned it on.
    const k = store.settings.localKind;
    const up = !['llamacpp', 'polystrata', 'strata'].includes(k) || !llama?.manual() || (k === 'polystrata' || k === 'strata' ? !!llama.armed : llama.running());
    if (!up) throw new Error('Turn the model on first: the evaluator never starts it by itself.');
    const ev = sharedOf(brain).evaluator;
    const ctl = new AbortController();
    evalRun = ctl;
    gov().audit({ actor: String(by), action: 'evaluate', detail: `n ${opts.n || 30}` });
    try {
      const ask = evalAsk(ctl.signal);
      const run = await ev.run({ ask, n: Math.max(5, Math.min(200, Number(opts.n) || 30)), level: opts.level ? Number(opts.level) : undefined, label: String(opts.label || 'manual'), signal: ctl.signal });
      const { results, seed, ...summary } = run;
      return summary;
    } finally { evalRun = null; }
  });
  ipcMain.handle('evaluator:stop', () => { evalRun?.abort(); return true; });
  // Möbius cycle vs direct answers on the same fresh items (owner; the model must already be on).
  const cogFile = () => path.join(sharedOf(brain).evaluator.dir, 'cognition.json');
  ipcMain.handle('cognition:last', () => { try { return JSON.parse(require('fs').readFileSync(cogFile(), 'utf8')); } catch { return null; } });
  ipcMain.handle('cognition:measure', async (_e, by) => {
    if (!ownerOk(by)) throw new Error('only an owner can run the comparison');
    if (evalRun) throw new Error('an evaluation is already running');
    if (!(await idleUp(0)())) throw new Error('Turn the model on first (and let the current answer finish): the comparison never starts it by itself.');
    const ctl = new AbortController();
    evalRun = ctl;
    try {
      const ask = async (system, user) => require('./local').cleanModelText((await local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], tools: null, role: 'head', signal: ctl.signal, ...evalOpts() })).content);
      const m = await require('./cognition').measure({ evaluator: sharedOf(brain).evaluator, ask, n: Number(store.settings.evolveEvalN) || 30 });
      require('fs').writeFileSync(cogFile(), JSON.stringify(m, null, 1));
      try {
        const st = sharedOf(brain).strategies;
        st.recordMany('answer', 'direct', { n: m.direct.n, ok: m.direct.passed, ms: m.cost.msPerItem.direct * m.direct.n, calls: m.cost.callsPerItem.direct * m.direct.n, unseen: true });
        st.recordMany('answer', 'cycle', { n: m.cycle.n, ok: m.cycle.passed, ms: m.cost.msPerItem.cycle * m.cycle.n, calls: m.cost.callsPerItem.cycle * m.cycle.n, unseen: true });
      } catch (e) { console.error('strategy record', e.message); }
      gov().audit({ actor: String(by), action: 'cognition-measure', detail: `${m.verdict}: ${m.why}` });
      return m;
    } finally { evalRun = null; }
  });
  ipcMain.handle('evaluator:compare', (_e, a, b) => sharedOf(brain).evaluator.compare(String(a), String(b)));
  // ---- Resources, workers and strategies (read-only views for owners) ----
  ipcMain.handle('resources:status', async () => {
    await resources.sample();
    const sh = sharedOf(brain);
    return { ...resources.status(), lastAdmit, workers: { running: sh.workers.running(), queued: sh.workers.queued(), recent: sh.workers.history(6).reverse(), stats: sh.workers.stats() }, strategies: sh.strategies.domains().slice(0, 8).map((d) => sh.strategies.advice(d)) };
  });
  // ---- Failure intelligence and the world model (read-only views for owners) ----
  ipcMain.handle('failures:summary', () => {
    const sh = sharedOf(brain);
    const acc = sh.world.accuracy();
    return { health: Object.entries(sh.health || {}).filter(([, h]) => !h.ok).map(([name, h]) => ({ name, error: h.error })), openCount: sh.failures.list({ open: true }).length, total: sh.failures.list().length, patterns: sh.failures.patterns().slice(0, 6), world: { subjects: sh.world.subjects().length, stale: sh.world.stale().length, accuracy: acc } };
  });
  // ---- Curiosity and experiments (owners act from the Galaxy; the model uses its curiosity and experiment tools) ----
  ipcMain.handle('curiosity:status', () => { const cu = sharedOf(brain).curiosity; cu.scan(); return cu.status(); });
  ipcMain.handle('curiosity:act', (_e, by, key, action, why) => {
    ownerGate(by);
    const cu = sharedOf(brain).curiosity;
    const r = action === 'investigate' ? cu.investigate(String(key), { by: String(by) }) : cu.dismiss(String(key), { by: String(by), why: String(why || '') });
    gov().audit({ actor: String(by), action: `curiosity-${action === 'investigate' ? 'investigate' : 'dismiss'}`, detail: String(key).slice(0, 120) });
    if (action === 'investigate') emit({ type: 'objectives-changed' });
    return r;
  });
  ipcMain.handle('experiments:list', () => { const ex = sharedOf(brain).experiments; return ex.list().slice(-20).reverse().map((e) => { const { results, ...rest } = e; const next = ['experimental', 'beta', 'stable'][['experimental', 'beta', 'stable'].indexOf(e.stage) + 1]; return { ...rest, stats: ex.stats(e.id), gate: next && e.state === 'open' ? { to: next, ...ex.canPromote(e.id, next, { by: 'duet' }) } : null }; }); });
  ipcMain.handle('experiments:act', (_e, by, id, action, arg) => {
    ownerGate(by);
    const ex = sharedOf(brain).experiments; by = String(by); id = String(id);
    if (action === 'promote') ex.promote(id, String(arg), { by });
    else if (action === 'preauthorize') ex.preauthorize(id, { by });
    else if (action === 'backup') {
      // a fresh backup of Duet's data, checked file by file, before anything goes stable
      const r = backup.autoBackup(dataDir(), backupDir(), { version: appVersion, flush: () => store.flush() });
      const v = backup.verifyBackup(r.file);
      ex.setBackup(id, { ref: r.file, verified: v.ok && !v.unverified });
      if (!v.ok) throw new Error(`The backup did not verify (${v.bad.length} damaged, ${v.missing.length} missing).`);
    }
    else if (action === 'evaluate') ex.evaluate(id, { pass: arg !== false, by, detail: 'recorded by an owner' });
    else if (action === 'rollback') ex.rollback(id, { by, why: String(arg || 'owner rollback') });
    else if (action === 'conclude') ex.conclude(id, { outcome: String(arg || 'inconclusive'), by, lesson: 'concluded by an owner' });
    else throw new Error('unknown action');
    gov().audit({ actor: by, action: `experiment-${action}`, detail: `${id} ${arg ?? ''}`.trim() });
    return true;
  });
  // ---- Identity: measured behaviour; the name it proposes becomes its name once a creator acknowledges it ----
  ipcMain.handle('identity:status', () => sharedOf(brain).identity.status());
  ipcMain.handle('identity:act', (_e, by, action, why) => {
    ownerGate(by);
    const id = sharedOf(brain).identity;
    if (action === 'acknowledge') {
      const nm = id.acknowledge({ by: String(by) });
      brain.setIdentity({ name: nm.name, reason: nm.reason, model: nm.model || null, chosenBy: 'model' });
    } else if (action === 'decline') { id.decline({ by: String(by), why: String(why || '') }); brain.resetIdentity({ soon: false }); }
    else throw new Error('unknown action');
    gov().audit({ actor: String(by), action: `identity-${action}`, detail: String(id.status().name?.name || '') });
    emit({ type: 'identity-changed' }); emit({ type: 'brain-changed' });
    return id.status();
  });
  // ---- Notifications ----
  ipcMain.handle('notify:recent', () => { const n = sharedOf(brain).notifier; return { recent: n.recent(15), pending: n.pending().length, quiet: n.inQuiet() }; });
  ipcMain.handle('notify:digest', () => sharedOf(brain).notifier.digest());
  // ---- Sync between the creators' computers (owners only; bundles are files the owners carry over) ----
  ipcMain.handle('sync:status', () => sharedOf(brain).sync.status());
  ipcMain.handle('sync:pair', (_e, by) => { ownerGate(by); const code = sharedOf(brain).sync.createPairing(); gov().audit({ actor: String(by), action: 'sync-pair', detail: 'new pairing code' }); return code; });
  ipcMain.handle('sync:join', (_e, by, code) => { ownerGate(by); const r = sharedOf(brain).sync.joinPairing(String(code || '')); gov().audit({ actor: String(by), action: 'sync-join', detail: r.fingerprint }); return r; });
  ipcMain.handle('sync:unpair', (_e, by) => { ownerGate(by); sharedOf(brain).sync.unpair(); gov().audit({ actor: String(by), action: 'sync-unpair', detail: '' }); return true; });
  ipcMain.handle('sync:export', async (_e, by) => {
    ownerGate(by);
    const r = await dialog.showSaveDialog(win, { title: 'Save a sync bundle for the other computer', defaultPath: path.join(app.getPath('documents'), `Duet sync ${new Date().toISOString().slice(0, 10)}.duetsync`), filters: [{ name: 'Duet sync bundle', extensions: ['duetsync'] }] });
    if (r.canceled || !r.filePath) return null;
    const sy = sharedOf(brain).sync;
    const buf = sy.exportBundle();
    require('fs').writeFileSync(r.filePath, buf);
    gov().audit({ actor: String(by), action: 'sync-export', detail: `${sy.inspect(buf).items} items` });
    return { file: r.filePath, items: sy.inspect(buf).items };
  });
  ipcMain.handle('sync:import', async (_e, by) => {
    ownerGate(by);
    const r = await dialog.showOpenDialog(win, { title: 'Open a sync bundle from the other computer', filters: [{ name: 'Duet sync bundle', extensions: ['duetsync'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths?.[0]) return null;
    const res = sharedOf(brain).sync.importBundle(require('fs').readFileSync(r.filePaths[0]));
    gov().audit({ actor: String(by), action: 'sync-import', detail: `applied ${res.applied}, conflicts ${res.conflicts}${res.duplicate ? ' (already imported)' : ''}` });
    emit({ type: 'brain-changed' });
    return res;
  });
  ipcMain.handle('sync:conflicts', () => sharedOf(brain).sync.conflicts().map((c) => ({ id: c.id, key: c.key, local: c.local?.description || '', remote: c.remote?.description || '', at: c.at })));
  ipcMain.handle('sync:resolve', (_e, by, id, take) => { ownerGate(by); const c = sharedOf(brain).sync.resolve(String(id), take === 'remote' ? 'remote' : 'local'); gov().audit({ actor: String(by), action: 'sync-resolve', detail: `${c.key} → ${take}` }); emit({ type: 'brain-changed' }); return true; });
  // ---- Objectives (owners act from the Galaxy; the model uses its objective tool) ----
  const objs = () => sharedOf(brain).objectives;
  ipcMain.handle('objectives:list', () => objs().list().map(({ calls, effects, ...o }) => ({ ...o, checkpoints: o.checkpoints.slice(-5) })));
  ipcMain.handle('objectives:create', (_e, by, spec = {}) => {
    if (!ownerOk(by)) throw new Error('only an owner can create an objective here');
    const o = objs().create({ ...spec, by: String(by) });
    gov().audit({ actor: String(by), action: 'objective-create', detail: o.title });
    return o.id;
  });
  ipcMain.handle('objectives:act', (_e, by, id, action) => {
    by = String(by); id = String(id);
    if (!ownerOk(by)) throw new Error('only an owner can do that');
    if (action === 'run') { const r = runObjectiveSession(id); if (r?.error) throw new Error(r.error); return true; }
    const fn = { approve: 'approve', pause: 'pause', resume: 'resume', cancel: 'cancel' }[action];
    if (fn) objs()[fn](id, by);
    else if (action === 'retry') objs().transition(id, 'queued', { by, why: 'retry by an owner' });
    else if (action === 'more') { const o = objs().get(id); o.budget.sessions += 10; o.budget.minutes += 120; objs().save(); if (o.state === 'blocked') objs().transition(id, 'queued', { by, why: 'budget raised' }); }
    else throw new Error(`unknown action ${action}`);
    gov().audit({ actor: by, action: `objective-${action}`, detail: id });
    return true;
  });
  ipcMain.handle('memory:immune', () => ({ quarantine: brain.quarantined(), last: brain.state.immune || null }));
  ipcMain.handle('memory:immunePass', () => brain.immunePass());
  ipcMain.handle('memory:release', (_e, name, by) => {
    if (!ownerOk(by)) throw new Error('only an owner can release a quarantined memory');
    const ok = brain.releaseQuarantine(String(name), String(by));
    if (ok) gov().audit({ actor: String(by), action: 'memory-release', detail: String(name) });
    return ok;
  });
  ipcMain.handle('galaxy:trust', (_e, name, trust, by) => {
    if (!ownerOk(by)) throw new Error('only an owner can change how a tool runs');
    const t = sharedOf(brain).galaxy.setTrust(String(name), String(trust), String(by));
    gov().audit({ actor: String(by), action: 'tool-trust', tool: String(name), detail: String(trust) });
    return t;
  });
  ipcMain.handle('galaxy:pin', (_e, name, on) => { const g = sharedOf(brain).galaxy; if (on) g.pin(String(name), 'you'); else g.unpin(String(name), 'you'); return true; });
  ipcMain.handle('galaxy:retire', (_e, name) => sharedOf(brain).galaxy.unforge(String(name), 'you'));
  ipcMain.handle('galaxy:growNow', async () => {
    if (!local?.configured()) throw new Error('Load the local model first.');
    const ask = async (system, prompt) => require('./local').cleanModelText((await local.chatOnce({ messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], tools: null, role: 'background' })).content);
    const r = await sharedOf(brain).galaxy.grow(ask, galaxyBox());
    emit({ type: 'galaxy-changed', grow: r });
    return r;
  });
  ipcMain.handle("strand:setCreator", (_e, text) => strand.setCreator(text));
  ipcMain.handle("strand:history", () => strand.history(40));
  ipcMain.handle("strand:recall", async (_e, q) => (await strand.recall(String(q || ""))).map((h) => ({ name: h.m.name, description: h.m.description, score: h.score, via: h.via || null })));
  ipcMain.handle("strand:clearMail", () => { require("fs").writeFileSync(strand.mailFile, "[]"); return true; });
  ipcMain.handle('control:catalog', async () => {
    const { REQUEST_FIELDS } = require('./llama-flags');
    const { CATALOG } = require('./model-catalog');
    let flags = null, version = null;
    if (llama.installed()) { try { const f = await llama.flags(); flags = f.catalog; version = f.version; } catch { /* not runnable */ } }
    return { flags, version, request: REQUEST_FIELDS, models: CATALOG, installed: llama.installed() };
  });
  const psOn = () => store.settings.localKind === 'polystrata' && polystrata;
  ipcMain.handle('control:preview', async () => { try { return psOn() ? polystrata.preview() : await llama.commandLine(store.settings.localModel); } catch (e) { return 'Error: ' + e.message; } });
  ipcMain.handle('control:live', () => (psOn() ? polystrata.live() : llama.live()));
  ipcMain.handle('control:restart', async () => {
    if (psOn()) {
      // PolyStrata: restart only a server Duet started (another one on the port is used, never killed).
      const was = await polystrata.health();
      if (was && !polystrata.ours()) return { ...(await polystrata.live()), note: 'This PolyStrata server was not started by Duet, so it was left running. Stop it, then Apply again to start it with these settings.' };
      polystrata.stop();
      if (was || !llama.manual()) await polystrata.ensure();
      emit({ type: 'local-changed' });
      return polystrata.live();
    } const was = llama.running(); await llama.stop(); if (store.settings.localModel && (was || !llama.manual())) { llama.arm(); await local.ensureServer(); } emit({ type: 'local-changed' }); return llama.live(); });
  ipcMain.handle('control:testTools', async () => {
    // One call with a probe tool: a model whose template and tool parser work answers with a clean tool call.
    const probe = { name: 'probe_tool', description: 'Diagnostic tool. Call it exactly once.', parameters: { type: 'object', properties: { word: { type: 'string' }, number: { type: 'integer' } }, required: ['word', 'number'] } };
    const t0 = Date.now();
    try {
      const r = await local.chatOnce({ messages: [{ role: 'user', content: 'Call probe_tool with word="duet" and number=42. Do not write anything else.' }], tools: [probe], role: 'head' });
      // A call written as text counts when a turn would read it too (the same fallback the agent loop uses).
      const textCall = r.toolCalls[0] ? null : require('./local').parseTextToolCalls(r.content, ['probe_tool'])[0] || null;
      const call = r.toolCalls[0] || textCall;
      const ok = !!call && call.name === 'probe_tool' && call.args?.word === 'duet' && Number(call.args?.number) === 42;
      const viaText = !!textCall;
      return { ok, viaText, call: call || null, content: String(r.content || '').slice(0, 800), ms: Date.now() - t0, usage: r.usage };
    } catch (e) { return { ok: false, error: e.message, hint: e.hint, ms: Date.now() - t0 }; }
  });
  ipcMain.handle('llama:stop', async () => { llama.disarm(); await llama.stop(); try { polystrata?.stop(); } catch { /* not running */ } try { if (strata?.preset) await strata.stop(); } catch { /* not running */ } emit({ type: 'local-changed' }); return true; });
  ipcMain.handle('llama:log', () => { try { return require('fs').readFileSync(llama.logFile, 'utf8').split(/\r?\n/).slice(-80).join('\n'); } catch { return ''; } });
  ipcMain.handle('llama:autotune', () => llamaRun('tune', 'Auto-tuning the local model', async (p, signal) => {
    const model = store.settings.localModel;
    const keep = { localCpuMoe: store.settings.localCpuMoe, localGpuLayers: store.settings.localGpuLayers };
    try {
      return await llama.autotune(model, { onProgress: p, signal, apply: (s) => store.saveSettings(s) });
    } catch (e) { store.saveSettings(keep); throw e; }
  }));
  ipcMain.handle('local:elevated', () => isElevated());
  // Models → Configuration: the model's own defaults, and Ollama's server settings.
  ipcMain.handle('local:show', async (_e, name) => { try { return await local.showModel(name); } catch { return null; } });
  ipcMain.handle('ollama:server:get', async () => ({ values: await ollamaServer.readServerSettings(), installed: !!findOllama(), kind: local.cfg().kind }));
  ipcMain.handle('ollama:server:apply', async (_e, { values, restart } = {}) => {
    const saved = await ollamaServer.saveServerSettings(values);
    if (!restart) return { saved };
    return withActivity('Restarting Ollama with the new settings', { model: 'local' }, async () => {
      const r = await ollamaServer.restartOllama(findOllama(), saved, (exe, env) => local.spawnServer(exe, env));
      let s = { running: false };
      for (let i = 0; i < 40 && !s.running; i++) { await new Promise((res) => setTimeout(res, 750)); s = await local.status(); }
      emit({ type: 'local-changed' });
      return { saved, ...r, running: s.running, version: s.version || null };
    });
  });
  ipcMain.handle('capacity:status', () => capacity.status());
  ipcMain.handle('capacity:reset', (_e, model) => { capacityMarks.delete(model); emit({ type: 'capacity-changed' }); return capacity.status(); });
  // ---- Terminal panel: an interactive PowerShell in the project folder (or Duet's workspace) ----
  // The folder a chat's terminal works in: its project folder, else the default project folder, else the workspace.
  const termDir = (chatId) => {
    const chat = chatId && findChat(chatId);
    if (chat?.projectDir === '') return store.workspace;
    return [chatProjectDir(chat), store.settings.projectDir, store.workspace].find((d) => d && require('fs').existsSync(d)) || store.workspace;
  };
  ipcMain.handle('term:dir', (_e, chatId) => termDir(chatId));
  pty.onCrash = (c) => { console.error(`terminal host ended unexpectedly (code ${c.code}, ${c.terminals} terminal(s) open) ${c.stderr || ''}`); if (c.terminals) emit({ type: 'toast', text: 'A terminal crashed and was closed. Duet itself is fine.' }); };
  ipcMain.handle('term:start', (_e, { cols, rows, chatId }) => {
    const id = crypto.randomUUID();
    // Windows: PowerShell. Linux and macOS: the user's login shell ($SHELL), else bash.
    const win32 = process.platform === 'win32';
    const shell = win32 ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : (process.env.SHELL && require('fs').existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/bash');
    // Starts in the current chat's project folder when it has one.
    const p = pty.spawn(shell, win32 ? ['-NoLogo'] : ['-l'], { name: 'xterm-256color', cols: cols || 100, rows: rows || 20, cwd: termDir(chatId), env: cleanEnv() });
    terms.set(id, p);
    p.onData((data) => emit({ type: 'term-data', id, data }));
    p.onExit(() => { terms.delete(id); emit({ type: 'term-exit', id }); });
    return id;
  });
  ipcMain.handle('term:write', (_e, { id, data }) => { terms.get(id)?.write(data); return true; });
  ipcMain.handle('term:resize', (_e, { id, cols, rows }) => { try { terms.get(id)?.resize(cols, rows); } catch { /* exited */ } return true; });
  ipcMain.handle('term:kill', (_e, id) => { try { terms.get(id)?.kill(); } catch { /* exited */ } terms.delete(id); return true; });
  // ---- the local model's self-chosen name ----
  ipcMain.handle('identity:get', () => ({ ...brain.getIdentity(), progress: brain.identityProgress() }));
  ipcMain.handle('identity:set', (_e, name) => { const id = brain.setIdentity({ name, model: store.settings.localModel, chosenBy: 'user' }); try { sharedOf(brain).identity.nameByCreator({ name: id.name }); } catch { /* identity store unavailable */ } brain.writeContext(store.workspace); emit({ type: 'identity-changed', identity: id }); return id; });
  ipcMain.handle('identity:reset', (_e, soon) => { const id = brain.resetIdentity({ soon: !!soon }); try { sharedOf(brain).identity.clearName(); } catch { /* identity store unavailable */ } brain.writeContext(store.workspace); emit({ type: 'identity-changed', identity: id }); return id; });
  ipcMain.handle('tool:approve', (_e, { id, ok, always }) => {
    const p = pendingApprovals.get(id);
    pendingApprovals.delete(id);
    if (!p) return false;
    // "Always allow": remember this kind of request for the rest of the chat.
    const rule = ok && always ? allowRule(p.req) : null;
    const chat = rule && store.chats.find((c) => c.id === p.req.chatId);
    if (chat) { chat.allowRules ||= []; if (!chat.allowRules.includes(rule.key)) chat.allowRules.push(rule.key); store.saveChats(); emit({ type: 'allow-rules', chatId: chat.id, rules: chat.allowRules }); }
    p.resolve(!!ok);
    return true;
  });
  ipcMain.handle('brain:import', () => withActivity('Importing Claude Code memories', { model: 'brain' }, () => { const r = brain.importNative(); refreshContext(); return r; }));
  ipcMain.handle('brain:conversations', () => brain.learnableConversations());
  ipcMain.handle('brain:learn', async () => {
    if (learning) return learning;
    const exe = resolveExe('agy', store.settings.agyPath);
    const cwd = path.join(brain.dir, '.learn');
    require('fs').mkdirSync(cwd, { recursive: true });
    const ask = async (prompt) => {
      const r = await runAgy({ exe, prompt, cwd, model: store.settings.agyModel, timeoutMs: (Number(store.settings.timeoutMin) || 10) * 60000 });
      usage.record({ model: 'gemini', mode: 'brain', kind: 'learn', usage: r.usage });
      return r;
    };
    const act = activity('Gemini is reading your Antigravity history', { model: 'gemini' });
    learning = brain.learnFromGemini(ask, (p) => { act.update(`Gemini is reading your history · batch ${p.batch} of ${p.of}`); emit({ type: 'brain-progress', ...p }); })
      .then((r) => { refreshContext(); emit({ type: 'brain-changed' }); return r; })
      .finally(() => { learning = null; act.end(); });
    return learning;
  });
  ipcMain.handle('brain:learnClaude', async () => {
    if (learningClaude) return learningClaude;
    const exe = resolveExe('claude', store.settings.claudePath);
    const cwd = path.join(brain.dir, '.learn');
    require('fs').mkdirSync(cwd, { recursive: true });
    const ask = async (prompt) => {
      const r = await runClaude({ exe, prompt, cwd, model: store.settings.claudeModel, timeoutMs: (Number(store.settings.timeoutMin) || 10) * 60000 });
      usage.record({ model: 'claude', mode: 'brain', kind: 'learn', usage: r.usage });
      return r;
    };
    const act = activity('Claude is reading your Claude Code history', { model: 'claude' });
    learningClaude = brain.learnFromClaude(ask, (p) => act.update(`Claude is reading your history · batch ${p.batch} of ${p.of}`))
      .then((r) => { refreshContext(); emit({ type: 'brain-changed' }); return r; })
      .finally(() => { learningClaude = null; act.end(); });
    return learningClaude;
  });
  ipcMain.handle('brain:questions', () => brain.listQuestions());
  ipcMain.handle('brain:answerQuestion', (_e, { id, answer }) => { const m = brain.answerQuestion(id, answer); refreshContext(); return m; });
  ipcMain.handle('brain:dismissQuestion', (_e, id) => { brain.dismissQuestion(id); return true; });
  ipcMain.handle('brain:agents', () => brain.listAgents());
  ipcMain.handle('brain:deleteAgent', (_e, name) => { const r = brain.deleteAgent(name); emit({ type: 'agents-changed' }); return r; });
  // Station → Crew → Recruit: an owner adds or changes a crew member (the same store the model's create_agent uses).
  ipcMain.handle('brain:saveAgent', (_e, a) => {
    if (Array.isArray(a?.tools) && !a.tools.length) throw new Error('Pick at least one tool the agent may use.');
    const r = brain.saveAgent({ name: String(a?.name || '').slice(0, 60), role: String(a?.role || '').slice(0, 200), instructions: String(a?.instructions || '').slice(0, 6000), tools: Array.isArray(a?.tools) ? a.tools.map(String) : undefined, engine: a?.engine ? String(a.engine) : undefined, createdBy: 'user' });
    emit({ type: 'agents-changed' });
    return r;
  });
  // Station → Crew: run a crew member or a team now, outside a chat (the same runner duetctl agent uses).
  // Each Station run gets an id the renderer can stop (brain:stopRun); quitting Duet stops them all.
  const stationRuns = new Map(); // runId -> backgroundSignal()
  const stationRun = async (runId, fn) => {
    const bg = backgroundSignal();
    const id = String(runId || crypto.randomUUID());
    stationRuns.set(id, bg);
    try { return await fn(bg.signal); } finally { bg.done(); stationRuns.delete(id); }
  };
  ipcMain.handle('brain:stopRun', (_e, runId) => { const bg = stationRuns.get(String(runId)); if (bg) bg.abort(); return !!bg; });
  ipcMain.handle('brain:runAgent', async (_e, { name, task, runId }) => {
    const crew = require('./crew');
    const m = crew.resolveMember(String(name || ''), (n) => brain.getAgent(n));
    if (!m) throw new Error(`No agent named "${name}".`);
    if (!String(task || '').trim()) throw new Error('Give the agent a task.');
    const text = await stationRun(runId, (signal) => withActivity(`Agent ${m.name} is working on ${crew.ENGINE_NAMES[m.engine]}`, { model: m.engine }, () => crewAsk(m, crew.memberPrompt(m, String(task)), { signal })));
    if (!m.adhoc) brain.noteAgentRun(m.name, text);
    emit({ type: 'agents-changed' });
    return text;
  });
  ipcMain.handle('brain:runTeam', async (_e, { pattern, members, task, judge, rounds, runId }) => {
    const crew = require('./crew');
    const get = (n) => brain.getAgent(n);
    const list = (Array.isArray(members) ? members : []).slice(0, 6).map((r) => crew.resolveMember(String(r), get)).filter(Boolean);
    const r = await stationRun(runId, (signal) => withActivity(`A ${crew.normPattern(pattern)} team of ${list.length} is working`, { model: 'brain' }, () =>
      crew.runTeam({ pattern, members: list, task: String(task || ''), judge: judge ? crew.resolveMember(String(judge), get) : null, rounds, signal, ask: (m, p) => crewAsk(m, p, { signal }),
        onStep: (s) => emit({ type: 'team-step', step: s }) })));
    // One run per saved member that took part, as in a chat's run_team.
    for (const m of list) if (!m.adhoc && r.steps.some((s) => s.member === m.name && !s.error)) { try { brain.noteAgentRun(m.name, r.final); } catch { /* stats only */ } }
    emit({ type: 'agents-changed' });
    return r;
  });
  ipcMain.handle('brain:openFolder', () => shell.openPath(brain.dir));
  ipcMain.handle('brain:apply', () => withActivity('Updating the brain in the workspace', { model: 'brain' }, () =>
    store.settings.useBrain !== false ? brain.applyToWorkspace(store.workspace) : (brain.clearWorkspace(store.workspace), null)));
  ipcMain.handle('settings:set', (_e, patch) => store.saveSettings(patch));
  // The model picker checks apps for models that aren't switched on yet.
  ipcMain.handle('cli:check', (_e, over) => {
    const o = over && typeof over === 'object' ? over : {};
    const pick = Object.fromEntries(['enabledModels', 'chatgptVia', 'grokVia', 'codexPath', 'grokPath'].filter((k) => k in o).map((k) => [k, o[k]]));
    return checkClis({ ...store.settings, ...pick });
  });
  // ---- Hand-off: paid models running low → the local model continues ----
  ipcMain.handle('handoff:status', () => ({
    levels: handoff.levels(), failover: store.settings.failover !== false, localReady: !!local?.configured(),
    inbox: handoff.inbox(), inboxDir: handoff.inboxDir(), log: handoff.log.slice(0, 30),
    limits: limits.status(), capacity: capacity.status(), enabled: providers.enabledModels(store.settings),
    pinned: Object.fromEntries(store.chats.filter((c) => c.handoffPinned && Object.values(c.handoffPinned).some(Boolean)).map((c) => [c.id, c.handoffPinned])),
  }));
  ipcMain.handle('handoff:setLevel', (_e, model, pct) => {
    const v = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    store.saveSettings({ handoffAt: { ...(store.settings.handoffAt || {}), [String(model)]: v } });
    emit({ type: 'limits-changed' });
    return handoff.levels();
  });
  ipcMain.handle('handoff:setFailover', (_e, on) => { store.saveSettings({ failover: !!on }); return !!on; });
  ipcMain.handle('handoff:pin', (_e, chatId, model, on) => {
    const c = findChat(chatId);
    if (!c) throw new Error('That chat no longer exists.');
    const PAID = require('./handoff').PAID;
    c.handoffPinned = { ...(c.handoffPinned || {}) };
    for (const m of model === 'all' ? PAID : [String(model)]) c.handoffPinned[m] = !!on;
    store.saveChats();
    return c.handoffPinned;
  });
  ipcMain.handle('handoff:accept', (_e, file) => {
    const h = handoff.read(file);
    const chat = createChat();
    chat.title = `Hand-off: ${h.meta.title || path.basename(String(file), '.md')}`.slice(0, 120);
    chat.titleByUser = true;
    if (h.meta.project) { try { if (require('fs').statSync(h.meta.project).isDirectory()) chat.projectDir = h.meta.project; } catch { /* folder gone */ } }
    if (h.meta.transcript) chat.transcript = h.meta.transcript;
    chat.handoffFrom = h.meta.from || 'Claude Code';
    const archived = handoff.archive(file);
    store.saveChats();
    const prompt = `[Hand-off brief from ${chat.handoffFrom}: follow your taking-over-a-handoff skill. The brief file is ${archived}${h.meta.transcript ? `; the full transcript is ${h.meta.transcript}` : ''}.]

${h.body}

[End of brief]

Continue this work from the Next step. Do it yourself with your tools, check the result, and tell me what you did.`;
    handoff.record({ chatId: chat.id, chatTitle: chat.title, from: 'claude-code', reason: 'brief from the inbox' });
    return { chatId: chat.id, prompt };
  });
  ipcMain.handle('handoff:dismiss', (_e, file) => { handoff.archive(file); return handoff.inbox(); });
  // ---- self-evolution (Evolution panel) ----
  ipcMain.handle('evolve:status', () => ({ ...evolution.status(), busy: running.size > 0, sourceOk: selfupdate.available(), localReady: !!local?.configured() }));
  ipcMain.handle('evolve:revert', (_e, id) => evolution.revert(String(id), 'reverted by you'));
  ipcMain.handle('evolve:removeRule', (_e, id) => evolution.removeRule(String(id), 'removed by you'));
  ipcMain.handle('evolve:addRule', (_e, { kind, text }) => evolution.addRule({ kind, text, why: 'added by you' }, 'you'));
  ipcMain.handle('selfedit:log', () => require('./playground').changeLog());
ipcMain.handle('selfedit:undo', () => require('./playground').undo());
ipcMain.handle('evolve:proposeCode', (_e, goal) => evolution.proposeCode({ goal, why: 'asked by you' }, 'you'));
  ipcMain.handle('evolve:dropCode', (_e, id) => evolution.dropCode(String(id)));
  ipcMain.handle('evolve:runCode', (_e, id) => runEvolutionCode(String(id)));
  ipcMain.handle('evolve:passNow', () => evolveNow());
  ipcMain.handle('evolve:reviewNow', () => runEvolutionReview({ force: true }));
  ipcMain.handle('evolve:teachersNow', () => { runTeachers(); return { started: true }; });
  ipcMain.handle('evolve:openLog', () => shell.openPath(evolution.logFile));
  ipcMain.handle('handoff:openInbox', () => { require('fs').mkdirSync(handoff.inboxDir(), { recursive: true }); return shell.openPath(handoff.inboxDir()); });

  // ---- Settings → Logins ----
  ipcMain.handle('logins:status', () => logins.status(store.settings));
  ipcMain.handle('logins:act', (_e, id, action) => logins.act(String(id), String(action), store.settings));
  // ---- models: which are on, how they connect, API keys ----
  ipcMain.handle('models:providers', () => providers.publicList());
  ipcMain.handle('keys:status', () => keys.status());
  ipcMain.handle('keys:set', (_e, { id, key }) => {
    if (!providers.byId[id]?.api) throw new Error('That model does not use an API key.');
    keys.set(id, key);
    return keys.status();
  });
  // Lists the models an API key can use (checks the key at the same time). A key typed but not saved yet can be tried.
  ipcMain.handle('models:apiList', async (_e, { id, key }) => {
    const p = providers.byId[id];
    if (!p?.api) throw new Error('That model does not use an API key.');
    return listModels({ base: providers.apiBase(id), key: String(key || '').trim() || keys.get(id), name: p.name });
  });

  ipcMain.handle('dialog:pickFile', async (_e, title) => {
    const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe', 'cmd', 'bat'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  // ---- saved prompts ----
  ipcMain.handle('prompts:list', () => prompts.list());
  ipcMain.handle('prompts:save', (_e, p) => prompts.save(p));
  ipcMain.handle('prompts:remove', (_e, name) => prompts.remove(name));
  ipcMain.handle('prompts:used', (_e, name) => prompts.used(name));

  // ---- backup and restore ----
  const dataDir = () => app.getPath('userData');
  const defaultBackupDir = () => path.join(app.getPath('documents'), 'Duet Backups');
  const backupDir = () => store.settings.backupDir || defaultBackupDir();
  const appVersion = require('../package.json').version;
  ipcMain.handle('backup:info', () => ({
    counts: backup.countsOf(dataDir()), dir: backupDir(), defaultDir: defaultBackupDir(),
    autoBackup: !!store.settings.autoBackup, lastAutoBackup: store.settings.lastAutoBackup || 0,
  }));
  ipcMain.handle('backup:create', async () => {
    const r = await dialog.showSaveDialog(win, {
      title: 'Back up Duet', defaultPath: path.join(backupDir(), `Duet ${backup.stamp()}${backup.EXT}`),
      filters: [{ name: 'Duet backup', extensions: ['duetbackup'] }],
    });
    if (r.canceled) return null;
    return withActivity('Backing up your Duet data', { model: 'brain' }, () => backup.createBackup(dataDir(), r.filePath, { version: appVersion, flush: () => store.flush() }));
  });
  ipcMain.handle('backup:pickRestore', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Restore a Duet backup', defaultPath: backupDir(), properties: ['openFile'], filters: [{ name: 'Duet backup', extensions: ['duetbackup'] }] });
    if (r.canceled) return null;
    return { file: r.filePaths[0], manifest: backup.inspectBackup(r.filePaths[0]), verify: backup.verifyBackup(r.filePaths[0]), current: backup.countsOf(dataDir()) };
  });
  ipcMain.handle('backup:restore', async (_e, file) => {
    if (running.size) throw new Error('A reply is still running. Wait for it to finish (or stop it), then restore.');
    const r = backup.restoreBackup(dataDir(), file, { safetyDir: path.join(backupDir(), 'Safety copies'), version: appVersion, flush: () => store.flush(), currentSettings: store.settings });
    // Restart without saving the old in-memory state over the restored files.
    store.frozen = true;
    setTimeout(() => { try { watchdog?.markClean(); } catch { /* best effort */ } app.relaunch(); app.exit(0); }, 400);
    return r;
  });
  ipcMain.handle('backup:pickDir', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Folder for automatic backups', defaultPath: backupDir(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return null;
    store.saveSettings({ backupDir: r.filePaths[0] });
    return r.filePaths[0];
  });
  ipcMain.handle('backup:setAuto', (_e, on) => { store.saveSettings({ autoBackup: !!on }); if (on) runAutoBackup(true); return !!on; });
  ipcMain.handle('backup:openDir', () => { require('fs').mkdirSync(backupDir(), { recursive: true }); return shell.openPath(backupDir()); });

  // ---- import from the original Duet (Settings > Your data) ----
  ipcMain.handle('import:status', () => duetImport.status(dataDir(), importSource()));
  ipcMain.handle('import:ack', () => duetImport.acknowledge(dataDir()));
  const importJob = async (run) => {
    if (running.size) throw new Error('A reply is still running. Wait for it to finish (or stop it), then import.');
    store.flush();
    const r = await run({ source: importSource(), dest: dataDir(), onProgress: (p) => emit({ type: 'import-progress', progress: p }) });
    // Chats, memories and settings are held in memory: restart (as Restore does) so Duet loads what was imported, and does not save the old state over it.
    const restarting = !!r.changed;
    if (restarting) { store.frozen = true; setTimeout(() => { try { watchdog?.markClean(); } catch { /* best effort */ } app.relaunch(); app.exit(0); }, 2500); }
    return { ok: r.ok, status: r.status, changed: !!r.changed, restarting, counts: r.counts, skipped: r.skipped, conflicts: r.conflicts, merged: r.merged, backup: r.backup, error: r.error, note: r.note || null };
  };
  ipcMain.handle('import:run', (_e, args) => { duetImport.checkRunArgs(args); return importJob((o) => duetImport.reimport(o)); });
  ipcMain.handle('import:retrySkipped', (_e, args) => {
    const files = duetImport.checkRetryArgs(args, duetImport.readMarker(dataDir())?.skipped);
    return importJob((o) => duetImport.retrySkipped({ ...o, files }));
  });

  // Daily automatic backup (when switched on): at start-up and every few hours, if the last one is a day old.
  function runAutoBackup(force = false) {
    if (!store.settings.autoBackup) return;
    if (!force && Date.now() - (store.settings.lastAutoBackup || 0) < 20 * 3600 * 1000) return;
    try {
      const r = backup.autoBackup(dataDir(), backupDir(), { version: appVersion, flush: () => store.flush() });
      store.saveSettings({ lastAutoBackup: Date.now() });
      emit({ type: 'backup-done', file: r.file, bytes: r.bytes, auto: true });
    } catch (err) {
      emit({ type: 'backup-failed', error: err.message });
    }
  }
  setTimeout(() => runAutoBackup(), 60 * 1000);
  setInterval(() => runAutoBackup(), 4 * 3600 * 1000).unref?.();

  // ---- export a chat ----
  ipcMain.handle('export:chat', async (_e, { chatId, format, debate }) => {
    const chat = findChat(chatId);
    if (!chat) throw new Error('Chat not found');
    const localName = brain.state?.localIdentity?.name;
    const ext = format === 'pdf' ? 'pdf' : 'md';
    const r = await dialog.showSaveDialog(win, {
      title: `Export chat as ${ext === 'pdf' ? 'PDF' : 'Markdown'}`,
      defaultPath: path.join(app.getPath('documents'), exporter.fileName(chat.title, ext)),
      filters: [ext === 'pdf' ? { name: 'PDF', extensions: ['pdf'] } : { name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled) return null;
    if (ext === 'md') require('fs').writeFileSync(r.filePath, exporter.chatToMarkdown(chat, { debate, localName }));
    else {
      const html = exporter.chatToHtml(chat, { debate, localName, attachmentPath: (file) => attachments.resolve(chat.id, file) });
      await exporter.htmlToPdf(BrowserWindow, html, r.filePath);
    }
    return r.filePath;
  });
  ipcMain.handle('export:show', (_e, file) => { shell.showItemInFolder(file); return true; });

  // ---- text size ----
  ipcMain.handle('zoom:set', (_e, factor) => {
    const f = Math.round(Math.min(1.75, Math.max(0.7, Number(factor) || 1)) * 100) / 100;
    win.webContents.setZoomFactor(f);
    store.saveSettings({ zoom: f });
    return f;
  });

  // ---- updates ----
  ipcMain.handle('update:status', () => updater.status());
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:install', () => updater.install());

  // ---- artifacts ----
  // Code panel: file tree, editor, search and git for the chat's project folder (code-ws.js).
  const cws = require('./code-ws');
  ipcMain.handle('code:root', (_e, chatId) => {
    const chat = chatId && findChat(chatId);
    return [chat && chatProjectDir(chat), store.settings.projectDir, store.workspace].find((d) => d && require('fs').existsSync(d)) || store.workspace;
  });
  ipcMain.handle('code:pickRoot', async (_e, current) => {
    const r = await dialog.showOpenDialog(win, { title: 'Open a folder in the Code panel', defaultPath: current || app.getPath('documents'), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('code:list', (_e, dir) => cws.list(dir));
  ipcMain.handle('code:read', (_e, file) => cws.read(file));
  ipcMain.handle('code:write', (_e, { file, text, opts }) => cws.write(file, text, opts));
  ipcMain.handle('code:find', (_e, { root, q }) => cws.find(root, q));
  ipcMain.handle('code:grep', (_e, { root, q, regex }) => cws.grep(root, q, { regex }));
  ipcMain.handle('code:gitStatus', (_e, root) => cws.gitStatus(root));
  ipcMain.handle('code:gitDiff', (_e, { root, file }) => cws.gitDiff(root, file));
  ipcMain.handle('code:gitCommit', (_e, { root, message }) => cws.gitCommit(root, message));
  ipcMain.handle('code:gitDiscard', (_e, { root, file }) => cws.gitDiscard(root, file));
  ipcMain.handle('code:watch', (_e, files) => { cws.unwatchAll(); for (const f of files || []) cws.watch(f, (file) => emit({ type: 'code-file-changed', file })); return true; });
  ipcMain.handle('code:reveal', (_e, file) => { shell.showItemInFolder(file); return true; });
  // openPath also launches programs and scripts: never for a path the renderer sends (src/permissions.js).
  ipcMain.handle('code:openExternal', (_e, file) => { const s = require('./permissions').safeToOpen(file); return s.ok ? shell.openPath(file) : s.reason; });
  ipcMain.handle('artifacts:list', () => artifacts.list());
  ipcMain.handle('artifacts:get', (_e, { id, v }) => { const a = artifacts.html(id, v); return a && { ...a.meta, v: a.v, html: a.html }; });
  ipcMain.handle('artifacts:setState', (_e, { id, state }) => artifacts.setState(id, state));
  ipcMain.handle('artifacts:clearState', (_e, id) => { artifacts.clearState(id); return true; });
  ipcMain.handle('artifacts:delete', (_e, id) => { artifacts.remove(id); emit({ type: 'artifacts-changed' }); return true; });
  ipcMain.handle('artifacts:saveAs', async (_e, { id, v }) => {
    const a = artifacts.html(id, v);
    if (!a) return null;
    const r = await dialog.showSaveDialog(win, { title: 'Save artifact as', defaultPath: `${id}.html`, filters: [{ name: 'Web page', extensions: ['html'] }] });
    if (r.canceled) return null;
    require('fs').writeFileSync(r.filePath, a.html);
    return r.filePath;
  });

  ipcMain.handle('dialog:pickSkillFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a skill folder (with SKILL.md) or a folder of skills', properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('dialog:pickFolder', async (_e, title) => {
    const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
}

app.whenReady().then(async () => {
  // Deny web permissions (camera, microphone, location...) except what Duet's own page needs (src/permissions.js).
  require('./permissions').install(require('electron').session.defaultSession);
  // Sign-in and install output (Settings → Logins) goes to logins.log in Duet's data folder; never block start-up.
  try { logins.setLogDir(app.getPath('userData')); } catch (e) { console.error('logins log dir', e.message); }
  if (takeOver) gotLock = await takeOverLock();
  if (!gotLock) return app.quit();
  // First run: copy the original Duet's data into this build's own folder, before anything loads it (src/duetimport.js).
  // Copy-only and all-or-nothing; a failure is recorded in import.json and never stops Duet from starting.
  if (!process.env.DUET_PLAYGROUND) try { await duetImport.firstRun({ source: importSource(), dest: app.getPath('userData') }); } catch (e) { console.error('first-run import', e.message); }
  store = new Store(app.getPath('userData'));
  // Hardware tiers: the last detection (cached) sets this PC's defaults at once, a fresh one follows; a value you set
  // yourself always wins (src/hardware.js, src/tiers.js). Read-only to the window as hardware:get.
  try {
    const hw = require('./hardware'), tiers = require('./tiers');
    tiers.applyToStore(store, hw.useCacheFile(path.join(app.getPath('userData'), 'hardware.json')));
    hw.registerIpc(ipcMain);
    hw.detect({ refresh: true }).then((r) => { tiers.applyToStore(store, r); emit({ type: 'settings-changed' }); });
  } catch (e) { console.error('hardware detection setup failed', e.message); }
  brain = new Brain(app.getPath('userData'));
  // The memory loop's events go to the window (the live view), and crossing over can be switched off in Settings.
  brain.onActivity = (e) => { emit({ type: 'memory-activity', event: e }); if (['crossed', 'kept', 'merged'].includes(e.type)) { try { if (store.settings.useBrain !== false) brain.writeContext(store.workspace); } catch { /* next turn */ } } };
  brain.allowCrossing = () => store.settings.memoryCrossing !== false;
  brain.getSettings = () => store.settings;
  usage = new Usage(app.getPath('userData'), { brain });
  keys = new Keys(app.getPath('userData'), safeStorage);
  limits = new Limits(app.getPath('userData'), { getSettings: () => store.settings, todayTokens: (mdl) => usage.todayTokens(mdl), notify: notifyLimit });
  handoff = new (require('./handoff').Handoff)({ dataDir: app.getPath('userData'), getSettings: () => store.settings, brainDir: brain.dir, emit });
  handoff.installSkill();
  // Self-edit playground: models change Duet's source in a worktree, test and live-check it there, then promote (src/playground.js).
  require('./playground').setup({ settings: () => store.settings, installedCommit: () => selfupdate.installedCommit(), build: (o) => selfupdate.build(o), apply: (o) => selfupdate.apply(o), rollback: () => selfupdate.rollback(), runTests: (d) => selfupdate.runTests(d), syntaxCheck: (d) => selfupdate.syntaxCheck(d) });
  // Self-update: the head model can rebuild Duet from its source and apply the build (rolls back if it won't start).
  selfupdate.setup({ quit: () => { appQuitting = true; app.quit(); }, busy: () => running.size > 0, dataDir: app.getPath('userData'), settings: () => store.settings,
    // The CPU helper reviews every update before it installs; a window-only update reloads the window instead of restarting.
    review: (messages) => local.askHelper(messages, { maxTokens: 500 }),
    live: ({ commit, dir }) => { liveWindowUpdate(commit, dir).catch((e) => console.error('live update:', e.message)); },
    // The evaluator's newest run is the baseline the new version is measured against after the restart.
    // Each build is a new version of the "duet" creation; its install result is recorded as a deployment at start-up.
    onBuild: (info) => sharedOf(brain).creations.register({ name: 'duet', kind: 'duet-update', objective: info.message || 'Duet update', source: `app @ ${info.commit}`, status: 'tested', tests: selfupdate.testsGate(info).why, by: 'duet', recovery: 'duet_self_update rollback (restores app.asar.prev)' }),
    onBeforeApply: (b) => {
      require('fs').writeFileSync(updateEvalFile(), JSON.stringify({ commit: b.commit, baselineId: sharedOf(brain).evaluator.history(1)[0]?.id || null, at: new Date().toISOString() }));
      llama?.rememberArmed(modelOnFile()); // the new version comes back with the model on if it was on
    } });
  selfupdate.installSkill(brain.dir);
  require('./build-skill').installSkill(brain.dir);
  // The skill registry: Duet's own three skills count as reviewed while their text is what this version ships;
  // skills in use before the registry existed are approved once as a baseline; the packaged design and security
  // skills are installed after that, so they wait for an owner's review.
  try {
    const reg = sharedOf(brain).skills;
    for (const n of ['updating-duet', 'building-anything', 'evolving-yourself']) {
      const e = brain.listSkills().find((s) => s.source === 'duet' && path.basename(s.dir) === n);
      if (e) reg.trustShipped(e.id, e.dir);
    }
    const base = reg.baseline();
    if (base.length) console.log(`skill registry: baseline approved ${base.length} skills in use`);
    for (const r of require('./skill-pack').installPacked(brain.dir)) if (r.action !== 'same') console.log(`packaged skill ${r.name}: ${r.action}`);
    brain.skillCache = null;
  } catch (e) { console.error('skill registry setup failed', e.message); }
  // Self-evolution: rules, own settings and code changes, each a scored trial (kept only if it helps).
  evolution = new (require('./evolve').Evolution)({ dir: path.join(brain.dir, 'evolution'), getSettings: () => store.settings,
    saveSettings: (p) => { const s = store.saveSettings(p); emit({ type: 'settings-changed' }); return s; }, emit });
  brain.evolve = evolution;
  evolution.brainDir = brain.dir;
  try { evolution.sourceDir = path.join(selfupdate.appDir(), 'src'); } catch { /* no source folder */ }
  require('./evolve').installSkill(brain.dir);
  // The independent evaluator is the gate for trials: a rule or sampling change is kept only if the same fresh tests
  // score no worse with it than without. It measures only while the model is already on and Duet is idle.
  evolution.gate = require('./evaluator').trialGate({
    evaluator: sharedOf(brain).evaluator,
    chat: async ({ system, prompt, role, llamaRequest }) => require('./local').cleanModelText((await local.chatOnce({ messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }], tools: null, role, llamaRequest, ...evalOpts() })).content),
    promptFor: (exclude) => evolution.promptSection(exclude),
    getSettings: () => store.settings,
    isUp: async () => !running.size && Date.now() - lastUserTurnAt > 2 * 60e3 && !!local?.configured() && (await local.loaded()).length > 0,
    n: Number(store.settings.evolveEvalN) || 30,
  });
  llama = new LlamaCpp({ dir: app.getPath('userData'), getSettings: () => store.settings });
  if (llama.restoreArmed(modelOnFile())) console.log('model switched on again after the update restart (it was on before)');
  // Turned off: the memory-search (embedding) server goes too, and the window shows the model as off.
  llama.onOff = () => { try { brain?.strand?.stopEmbed(); } catch { /* not started */ } try { helper?.stop(); } catch { /* not started */ } emit({ type: 'local-state' }); };
  polystrata = new (require('./polystrata').PolyStrata)({ getSettings: () => store.settings, logDir: app.getPath('userData') });
  polystrata.onState = () => emit({ type: 'local-state' });
  strata = new (require('./strata').Strata)({ getSettings: () => store.settings });
  local = new LocalModel(() => store.settings, { logDir: app.getPath('userData'), llama, ps: polystrata, strata });
  // The CPU helper follows the main model's power switch: on with it, off with it (Matrix → Resources → helper*).
  helper = new (require('./helper').Helper)({ llama, getSettings: () => store.settings, logFile: require('path').join(app.getPath('userData'), 'llama-helper.log'), busy: () => local.fgInflight || 0 });
  local.helper = helper;
  { const arm0 = llama.arm.bind(llama); llama.arm = () => { arm0(); helper.start(); }; }
  if (llama.armed) helper.start();
  // Run state and crash restart: a Duet that crashed while the model was on comes back with it on, and (installed
  // Duet, Matrix → crashRestart) a watcher outside Duet's process tree starts it again after a crash.
  try {
    watchdog = new (require('./watchdog').Watchdog)({ dir: app.getPath('userData'), args: process.argv.slice(1).filter((a) => !/^--(inspect|squirrel)/.test(a)) });
    const last = watchdog.begin();
    if (last.crashed) console.error(`the last run (pid ${last.prevPid}) ended without a clean quit${last.armed ? '; the model was on, switching it on again' : ''}`);
    if (last.crashed && last.armed && !llama.armed) llama.arm();
    watchdog.setArmed(llama.armed);
    { const a1 = llama.arm.bind(llama); llama.arm = () => { a1(); watchdog?.setArmed(true); }; }
    { const d1 = llama.disarm.bind(llama); llama.disarm = () => { d1(); watchdog?.setArmed(false); }; }
    if (app.isPackaged && store.settings.crashRestart !== false) watchdog.watch().then((pid) => console.log(pid ? `crash watchdog ${pid}` : 'crash watchdog could not start'));
  } catch (e) { console.error('watchdog', e.message); }
  // The Möbius strand (memory core of the multimodel spec build): creator anchor, registry, mailbox, recall, loop.
  strand = new (require("./strand").Strand)({ brain, llama, getSettings: () => store.settings });
  brain.strand = strand;
  sharedOf(brain).galaxy.emit = (ev) => emit(ev);
  // Background news (objectives, curiosity, experiments, identity, updates) goes through the notification policy;
  // what passes it becomes a Windows notification, and Duet's own window shows it as a toast.
  { const sh = sharedOf(brain);
    try { sh.evaluator.budget = evalBudget; } catch (e) { console.error('evaluator budget', e.message); }
    sh.notifier.deliver = (x) => {
      emit({ type: 'toast', text: `${x.title}${x.body && x.kind !== 'digest' ? ` — ${x.body.slice(0, 160)}` : ''}` });
      // Also to your channel, when you picked one (Station → Channels → Send Duet's notifications to).
      if (store.settings.channelNotify && channels) channels.post(store.settings.channelNotify, `🔔 ${x.title}${x.body ? `\n${x.body.slice(0, 1500)}` : ''}`).catch(() => {});
      if (!win || win.isDestroyed() || (win.isFocused() && !win.isMinimized())) return;
      const NotificationClass = process.env.DUET_TEST_NOTIFY ? global.__DuetTestNotification : Notification;
      const n = new NotificationClass({ title: x.title, body: x.body || '', icon: path.join(__dirname, '..', 'build', 'icon.png') });
      n.on?.('click', () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
      n.show(); lastNotification = n;
    };
    sh.objectives.onEvent = (ev, o) => { if (ev.event === 'state' && o && ['done', 'failed', 'blocked'].includes(ev.to)) sh.notifier.notify({ kind: 'objective', importance: ev.to === 'done' ? 'normal' : 'high', title: `Objective ${ev.to}: ${o.title}`.slice(0, 120), body: ev.why || '', key: `obj-${o.id}-${ev.to}` }); };
    sh.experiments.onEvent = (ev, e) => sh.notifier.notify({ kind: 'experiment', importance: 'normal', title: `Experiment ${ev.kind} (${ev.to}): ${e.problem}`.slice(0, 120), body: ev.why || '', key: `exp-${e.id}-${ev.kind}-${ev.to}` });
    try { const r = sh.sync.recover(); if (r.rolledBack) console.log(`sync: rolled back an interrupted import (${r.rolledBack} changes)`); } catch (e) { console.error('sync recovery', e.message); }
  }
  // Duet's private data becomes unreadable for sandboxed code (Windows mandatory labels; reversible with unprotect).
  if (process.platform === 'win32') setTimeout(() => {
    try {
      const sh = sharedOf(brain);
      const res = sh.sandbox.protect(sh.readProtected);
      sh.governance.audit({ actor: 'duet', action: 'protect', detail: res.map((r) => `${require('path').basename(r.path)}:${r.ok ? 'ok' : r.error}`).join(' ').slice(0, 800) });
    } catch (e) { console.error('sandbox protect failed', e.message); }
  }, 4000);
  // memory immune pass: quarantines poisoned or secret-bearing memories before any model reads them again
  setTimeout(() => { try { const p = brain.immunePass(); if (Object.keys(brain.quarantined()).length) sharedOf(brain).governance.audit({ actor: 'duet', action: 'immune-pass', detail: `scanned ${p.scanned}, quarantined ${Object.keys(brain.quarantined()).join(',')}`.slice(0, 800) }); } catch (e) { console.error('immune pass failed', e.message); } }, 6000);
  local.protect = (p) => strand.isProtected(p);
  // Deleted chats are compressed into a memory of their key points (local model if loaded, else Claude's small model).
  chatMemory = new (require('./chat-memory').ChatMemory)({
    dir: app.getPath('userData'), brain, getSettings: () => store.settings,
    log: (line) => console.log(line),
    ask: async (prompt) => {
      if (local?.configured() && (await local.loaded()).length) {
        return require('./local').cleanModelText((await local.chatOnce({ messages: [{ role: 'user', content: prompt }], tools: null, role: 'background' })).content);
      }
      const dir = path.join(app.getPath('userData'), 'titles'); // a Duet folder, so history learning skips these calls
      require('fs').mkdirSync(dir, { recursive: true });
      const on = require('./providers').enabledModels(store.settings);
      if (on.includes('claude') && !capacity.check('claude').over) return (await runClaude({ exe: resolveExe('claude', store.settings.claudePath), prompt, model: 'haiku', cwd: dir, timeoutMs: 180000 })).text;
      if (on.includes('gemini') && !capacity.check('gemini').over) return (await runAgy({ exe: resolveExe('agy', store.settings.agyPath), prompt, model: store.settings.agyModel || undefined, cwd: dir, timeoutMs: 180000 })).text;
      throw new Error('no model is available to summarise it (load the local model or switch Claude on)');
    },
    onSaved: (mem, snap) => {
      try { if (store.settings.useBrain !== false) brain.writeContext(store.workspace); } catch { /* next turn */ }
      strand?.commit(`kept the deleted chat "${snap.title}" as ${mem.name}`).catch(() => {});
      emit({ type: 'chat-memory-saved', name: mem.name, title: snap.title });
    },
  });
  setTimeout(() => chatMemory.drain(), 60e3); // anything left from before a quit
  artifacts = new Artifacts(app.getPath('userData'));
  protocol.handle(ARTIFACT_SCHEME, (req) => {
    const u = new URL(req.url);
    let html = null;
    try { html = artifacts.page(u.hostname, (u.pathname.match(/^\/v(\d+)/) || [])[1]); } catch { /* bad id */ }
    if (html == null) return new Response('Not found', { status: 404 });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': ARTIFACT_CSP, 'cache-control': 'no-store' } });
  });
  attachments = new Attachments(store.workspace);
  prompts = new Prompts(app.getPath('userData'));
  protocol.handle(ATTACH_SCHEME, (req) => {
    const u = new URL(req.url);
    const p = attachments.resolve(u.hostname, u.pathname.slice(1));
    if (!p) return new Response('Not found', { status: 404 });
    return new Response(require('fs').readFileSync(p), { headers: { 'content-type': mimeOf(p), 'cache-control': 'max-age=3600' } });
  });
  updater = createUpdater({ emit, getSettings: () => store.settings });
  registerIpc();
  createWindow();
  // Live UI: the model's style and script patches for this window (brain/ui), re-applied on every load.
  liveUi = new (require('./live-ui').LiveUI)({ dir: path.join(brain.dir, 'ui'), getWin: () => win, getSettings: () => store.settings,
    onChange: () => emit({ type: 'live-ui-changed' }) });
  brain.liveUi = liveUi;
  // Any model's UI change shows a notice with Undo (it switches that patch off).
  const liveRun = liveUi.run.bind(liveUi);
  liveUi.run = async (a = {}, by = 'local') => {
    const r = await liveRun(a, by);
    if (!r.exitCode && ['css', 'js', 'enable', 'disable', 'remove'].includes(a.action)) emit({ type: 'live-ui-by', by, action: a.action, name: a.name });
    return r;
  };
  ipcMain.handle('liveui:set', (_e, { name, on }) => liveUi.set(name, on).then((r) => { if (r?.reloadNeeded) liveUi.reload(); return r; }).catch((e) => ({ ok: false, error: e.message })));
  ipcMain.handle('liveui:list', () => liveUi.list());
  // The local model router (src/router.js): helper for light work, main model for the rest, with reasons and escalation.
  const router = new (require('./router').Router)({
    helper: { usable: () => !!local.helper?.usable?.(), fits: (m, n) => local.helper?.fits?.(m, n) ?? true, ask: (m, o) => local.askHelper(m, o) },
    main: { ask: async (m, o) => (await local.chatOnce({ messages: m, tools: null, quick: true, pinMain: true, maxTokens: o?.maxTokens, signal: o?.signal })).content },
    admit: (kind) => resources.admit(kind),
    mainLimit: 1, queueLimit: 4, statsFile: path.join(app.getPath('userData'), 'router-stats.json'),
  });
  // duetctl: every model (and you) can drive Duet from a terminal; see ctl.js and ctl-tools.js.
  try {
    ctl = new (require('./ctl').Ctl)({ dataDir: app.getPath('userData'), log: (l) => console.log(l),
      tools: require('./ctl-tools').makeTools({ liveUi, artifacts, store, emit, findChat, chatProjectDir, selfupdate, evolution, strand, router, brain, crewAsk, bgSignal: backgroundSignal, providers: require('./providers'), version: () => app.getVersion() }) });
    ctl.install();
    ctl.start().then(() => { brain.ctlAvailable = true; try { if (store.settings.useBrain !== false) brain.writeContext(store.workspace); } catch { /* next turn */ } }).catch((e) => console.error('duetctl server failed', e.message));
  } catch (e) { console.error('duetctl setup failed', e.message); }
  win.webContents.on('did-finish-load', () => { liveUi.applyAll().catch(() => {}); });
  const uiTrouble = (why) => { if (liveUi.onWindowTrouble(why)) setTimeout(() => { try { win.webContents.reload(); } catch { /* closed */ } }, 500); };
  win.webContents.on('render-process-gone', (_e, d) => { if (d?.reason !== 'clean-exit' && d?.reason !== 'killed') uiTrouble('crashed'); });
  win.on('unresponsive', () => {
    // A script patch stuck in a loop: the page can't reload itself, so its renderer is restarted.
    if (liveUi.onWindowTrouble('froze')) { try { win.webContents.forcefullyCrashRenderer(); } catch { /* gone */ } setTimeout(() => { try { win.webContents.reload(); } catch { /* closed */ } }, 500); }
  });
  // Escape hatch: Ctrl+Shift+Alt+U switches every patch off and reloads the window.
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyUp' && i.control && i.shift && i.alt && String(i.key).toLowerCase() === 'u') { e.preventDefault(); uiOff(); }
  });
  let uiOffAt = 0;
  function uiOff() { if (Date.now() - uiOffAt < 2000) return; uiOffAt = Date.now(); liveUi.allOff(); win.webContents.reload(); }
  ipcMain.on('liveui:allOff', uiOff);
  handoff.watch();
  // Tell a waiting updater this version started fine, and show the result of the last self-update once.
  win.webContents.once('did-finish-load', () => setTimeout(() => {
    selfupdate.markHealthy(app.getVersion());
    try {
      const f = path.join(app.getPath('userData'), 'self-update.json');
      const r = JSON.parse(require('fs').readFileSync(f, 'utf8').replace(/^﻿/, ''));
      if (!r.shown) { emit({ type: 'self-update-result', result: r }); r.shown = true; require('fs').writeFileSync(f, JSON.stringify(r)); }
    } catch { /* no update yet */ }
    // The creation registry records how the last install went (once per updater result).
    try {
      const r = selfupdate.readResult(), cr = sharedOf(brain).creations, d = cr.byName('duet-update', 'duet');
      if (r && d && r.commit !== 'rollback' && d.source.endsWith(r.commit) && !d.deployments.some((x) => x.note.includes(r.at))) cr.deploy(d.id, { where: 'installed Duet', ok: !!r.ok, note: `${r.ok ? 'started healthy' : r.reason || 'failed'} (${r.at})`, by: 'duet' });
    } catch (e) { console.error('creation deploy record failed', e.message); }
    // A self-evolution code run that restarted Duet (apply) ends here: the updater's result says how it went.
    try {
      const r = selfupdate.readResult();
      for (const c of evolution.data.code.filter((x) => x.status === 'running')) {
        const applied = r && new Date(r.at).getTime() > c.startedAt;
        evolution.codeEnded(c.chatId, !!(applied && r.ok), applied ? (r.ok ? 'applied' : `rolled back: ${r.reason || ''}`) : 'Duet closed before it finished');
      }
    } catch { /* nothing running */ }
  }, 3000));
  // Self-evolution code changes run in the background when Duet has been idle a while (Evolution panel → mode).
  setInterval(() => { autonomyTick(); }, 60e3);
  setInterval(() => { evaluatorTick(); }, 5 * 60e3);
  setInterval(() => { objectiveTick(); }, 2 * 60e3);
  setInterval(() => { curiosityTick(); }, 30 * 60e3);
  setInterval(() => { experimentEvalTick(); }, 15 * 60e3);
  setInterval(() => { try { const n = brain && sharedOf(brain).notifier; if (n?.digestDue()) n.digest(); } catch (e) { console.error('notification digest', e.message); } }, 10 * 60e3);
  // Recurring failures become memory notes (no model needed).
  setInterval(() => { try { if (brain) sharedOf(brain).failures.consolidate(); } catch (e) { console.error('failure consolidation', e.message); } }, 10 * 60e3);
  // Trials waiting for the evaluator are measured once Duet is idle (the gate itself checks the model is on).
  setInterval(() => { try { if (evolution?.trials().some((c) => c.gateAt) && !running.size) evolution.evaluate(); } catch (e) { console.error('evolution gate tick failed', e.message); } }, 5 * 60e3);
  // Auto-push: once a self-update has come up healthy, it goes to the user's GitHub fork (Matrix → Self-update).
  // A push that would publish a token, an email or the Windows user folder is held back and shown to the model as a problem.
  const pushNow = async () => {
    const r = await selfupdate.autoPush();
    if (r.pushed || r.blocked || r.error) emit({ type: 'evolve-changed', push: r });
    if (r.blocked && evolution) {
      const probs = (evolution.data.problems ||= []);
      const text = `Your update ${r.commit} was not pushed to GitHub because it adds ${r.leaks.join(', ')}. The repo is public: remove it from the code (use a setting or a path built at run time), build and apply again.`;
      if (!probs.some((p) => p.text === text)) { probs.push({ at: Date.now(), text }); evolution.save(); }
    }
  };
  setTimeout(() => { pushNow().catch(() => {}); }, 90e3);
  setInterval(() => { pushNow().catch(() => {}); }, 30 * 60e3);
  quick = setupQuick({
    getWin: () => win, showMain, store, createChat, startTurn, emit,
    releaseModel: async () => { await local.release(); emit({ type: 'local-state' }); },
    localConfigured: () => !!local?.configured(),
    preload: path.join(__dirname, 'preload.js'), icon: path.join(__dirname, '..', 'build', 'icon.ico'), rendererDir,
  });
  quick.start();
  setupRemote();
  setupNexus();
  try { setupCrewComms(); } catch (e) { console.error('channels and schedules:', e.message); }
  if (process.env.DUET_TEST_NOTIFY) { global.__duetQuick = quick; global.__duetShowMain = showMain; global.__duetWin = () => win; } // test hooks
  updater.start();
});

// ---- NEXUS partner connections (src/nexus-peer.js, protocol: src/nexus/protocol.js, the same NEXUS/1 0.2 library
// Duet Matrix EXO uses). Off until the owner turns it on in Settings → Partners. Duet Matrix works the same with it off,
// and with every peer offline. ----
let nexus = null;
function setupNexus() {
  const { NexusPeer } = require('./nexus-peer');
  const st = () => store.settings;
  let error = '';
  try {
    nexus = new NexusPeer({ dir: path.join(app.getPath('userData'), 'nexus'), name: 'Duet Matrix (' + require('os').hostname() + ')' });
  } catch (e) { console.error('nexus:', e.message); error = e.message; }
  const info = () => {
    if (!nexus) return { enabled: false, error };
    const names = Object.fromEntries(nexus.peers().map((p) => [p.peerId, p.name]));
    return {
      enabled: !!st().nexusEnabled, host: st().nexusHost || '127.0.0.1', port: Number(st().nexusPort) || 8194, allowLan: !!st().nexusAllowLan,
      endpoint: nexus.endpoint, error, peerId: nexus.peerId, keyProtected: nexus.protected, peers: nexus.peers(),
      inbox: nexus.inbox.slice(-20).map((m) => ({ ts: m.ts, fromName: names[m.from] || m.from, type: m.type, body: m.body })),
    };
  };
  const startIt = async () => {
    error = '';
    try { await nexus.start({ host: st().nexusHost || '127.0.0.1', port: Number(st().nexusPort) || 8194, allowLan: !!st().nexusAllowLan }); }
    catch (e) { error = e.message; console.error('nexus:', e.message); }
  };
  const need = () => { if (!nexus) throw new Error(error || 'NEXUS is unavailable.'); return nexus; };
  if (nexus && st().nexusEnabled) startIt();
  ipcMain.handle('nexus:status', () => info());
  ipcMain.handle('nexus:enable', async (_e, { on, host, port, allowLan }) => {
    need();
    store.saveSettings({ nexusEnabled: !!on, nexusHost: String(host || '127.0.0.1').trim(), nexusPort: Math.max(1024, Math.min(65000, Number(port) || 8194)), nexusAllowLan: !!allowLan });
    nexus.stop();
    if (on) await startIt(); else error = '';
    return info();
  });
  ipcMain.handle('nexus:invite', () => ({ invite: need().invite({ ttlMs: 15 * 60000, scopes: ['presence', 'chat'] }) }));
  ipcMain.handle('nexus:join', async (_e, text) => {
    const r = await need().join(String(text || ''));
    return { ok: r.response.status === 202, sas: r.sas, error: r.response.error || '' };
  });
  ipcMain.handle('nexus:approve', (_e, id, scopes) => { need().approve(String(id), Array.isArray(scopes) ? scopes.map(String) : undefined); return info(); });
  ipcMain.handle('nexus:revoke', (_e, id) => { need().revoke(String(id)); return info(); });
  ipcMain.handle('nexus:rotate', async () => { await need().rotateKey(); return info(); });
  ipcMain.handle('nexus:send', (_e, id, type, body) => need().send(String(id), String(type || 'chat.message'), body));
}

// ---- remote control from a phone (src/remote.js). Off until an owner turns it on in Settings → Phone. ----
function setupRemote() {
  const { Remote } = require('./remote');
  const userChat = (c) => c && !isBackgroundChat(c);
  const busy = (chatId) => [...running.values()].some((r) => r.chat.id === chatId);
  const errText = (e) => (!e ? '' : typeof e === 'string' ? e : String(e.message || ''));
  const tail = (t, n) => { t = String(t || ''); return t.length > n ? '…' + t.slice(-n) : t; };
  remote = new Remote({
    dir: path.join(app.getPath('userData'), 'remote'),
    webDir: () => (liveDir ? path.join(liveDir, 'src', 'remote-web') : null),
    port: Number(store.settings.remotePort) || 8766,
    outside: !!store.settings.remoteOutside,
    outsideHost: String(store.settings.remoteOutsideHost || ''),
    log: (m) => console.log(m),
    api: {
      get name() { return String(store.settings.remoteName || '').trim() || require('os').hostname(); },
      version: app.getVersion(),
      status: async () => {
        let s = {};
        try { s = await local.status(); } catch { /* off */ }
        const on = providers.enabledModels(store.settings).filter((m) => m !== 'local' || local?.configured());
        const h = helper?.status();
        const off = !!(llama?.manual?.() && !llama.armed); // switched off in Duet (Power), even if the engine is up
        return { models: on.map((id) => ({ id, name: providers.byId[id]?.name || id })), local: { ready: !off && !!(s.ready ?? s.running), off, loading: !!loadingModel }, helper: h?.enabled ? { ready: !!h.ready } : null };
      },
      chats: async () => store.chats.filter(userChat)
        .map((c) => ({ id: c.id, title: c.title, updated: c.updatedAt || c.createdAt || 0, pinned: !!c.pinned, running: busy(c.id) }))
        .sort((a, b) => (b.pinned - a.pinned) || (b.updated - a.updated)).slice(0, 100),
      chat: async (id) => {
        const c = findChat(id);
        if (!userChat(c)) return null;
        return {
          id: c.id, title: c.title, running: busy(c.id),
          turns: (c.turns || []).slice(-30).map((t) => ({
            id: t.id, prompt: tail(t.prompt, 20000), status: t.status,
            entries: (t.entries || []).map((e) => ({ id: e.id, model: e.model, label: e.label || null, status: e.status, text: tail(e.text, 30000), error: errText(e.error) })),
          })),
        };
      },
      ask: async ({ chatId, text, mode }) => {
        let chat = chatId ? findChat(chatId) : null;
        if (chatId && !userChat(chat)) throw new Error('That chat is no longer in Duet.');
        if (!chat) { chat = createChat(); chat.title = text.replace(/\s+/g, ' ').slice(0, 60); emit({ type: 'chat-added', chat }); }
        const on = providers.enabledModels(store.settings).filter((m) => m !== 'local' || local?.configured());
        const all = mode === 'all';
        const res = startTurn({ chatId: chat.id, prompt: text, mode: all ? 'collaborate' : mode, participants: all ? on : [mode], rounds: Number(store.settings.defaultRounds) || 2 });
        return { chatId: chat.id, turnId: res.turnId };
      },
      powerOn: async () => { if (!powerOnLocal) throw new Error('Duet is still starting.'); powerOnLocal().catch((e) => console.error('remote power on:', e.message)); return true; },
      stop: async (chatId) => { let n = 0; for (const r of running.values()) if (r.chat.id === chatId) { r.stop(); n++; } return n; },
    },
  });
  const info = () => ({ enabled: !!store.settings.remoteEnabled, ...remote.info() });
  const startIt = async () => { try { await remote.start(); } catch (e) { console.error('remote:', e.message); } };
  if (store.settings.remoteEnabled) startIt();
  ipcMain.handle('remote:status', () => info());
  ipcMain.handle('remote:enable', async (_e, { on, port }) => {
    const p = Math.max(1024, Math.min(65000, Number(port) || Number(store.settings.remotePort) || 8766));
    store.saveSettings({ remoteEnabled: !!on, remotePort: p });
    await remote.stop();
    remote.port = p;
    if (on) await startIt();
    return info();
  });
  // Outside access (off by default): accept phones from the internet through the router's port forward.
  ipcMain.handle('remote:outside', async (_e, { on, host }) => {
    const h = String(host ?? store.settings.remoteOutsideHost ?? '').trim().replace(/^https?:\/\//i, '').replace(/[\/#].*$/, '').slice(0, 253);
    if (h && !/^[A-Za-z0-9.:\[\]-]+$/.test(h)) throw new Error('That outside address is not a valid IP address or hostname.');
    store.saveSettings({ remoteOutside: !!on, remoteOutsideHost: h });
    remote.setOutside(!!on, h);
    return info();
  });
  ipcMain.handle('remote:pair', () => { if (!remote.server) throw new Error('Turn on remote control first.'); remote.pair(); return info(); });
  ipcMain.handle('remote:revoke', (_e, id) => { remote.revoke(String(id)); return info(); });
}

/**
 * Channels (Telegram, Discord, Slack) and schedules: both hand the crew a task through startTurn, the same path as the
 * window and the phone. Their turns are unattended (risky steps are queued for an owner), and governance applies.
 */
let channels = null, schedules = null;
function setupCrewComms() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const errText = (e) => (!e ? '' : typeof e === 'string' ? e : String(e.message || ''));
  const enabledNow = () => providers.enabledModels(store.settings).filter((m) => m !== 'local' || local?.configured());
  async function crewTask({ chatId, title, text, models, onChat }) {
    let chat = chatId ? findChat(chatId) : null;
    if (!chat || isBackgroundChat(chat)) { chat = createChat(); chat.title = String(title || text).replace(/\s+/g, ' ').slice(0, 60); emit({ type: 'chat-added', chat }); }
    try { onChat?.(chat.id); } catch { /* caller's bookkeeping */ }   // known before the task runs, so /stop can reach it
    for (let i = 0; i < 600 && [...running.values()].some((r) => r.chat.id === chat.id); i++) await sleep(1000); // a turn already in that chat finishes first
    const on = enabledNow();
    let parts = (Array.isArray(models) && models.length ? models : (store.settings.channelModels || ['local'])).filter((m) => on.includes(m));
    if (!parts.length) parts = on.includes('local') ? ['local'] : on.slice(0, 1);
    if (!parts.length) throw new Error('No model is switched on in Duet.');
    const res = startTurn({ chatId: chat.id, prompt: String(text), mode: parts.length > 1 ? 'collaborate' : parts[0], participants: parts, rounds: Number(store.settings.defaultRounds) || 2, unattended: true, noActor: true });
    while (running.has(res.turnId)) await sleep(1000);
    const entries = res.turn.entries || [];
    const done = [...entries].reverse();
    const final = done.find((e) => e.kind === 'final' && e.text) || done.find((e) => e.kind === 'answer' && e.text) || done.find((e) => e.text);
    const err = entries.find((e) => e.status === 'error');
    const ok = res.turn.status === 'done' && !err;
    return { chatId: chat.id, ok, text: final?.text || (err ? `It failed: ${errText(err.error)}` : `The task ended (${res.turn.status}).`) };
  }
  const stopChat = (chatId) => { let n = 0; for (const r of running.values()) if (chatId && r.chat.id === chatId) { r.stop(); n++; } return n; };
  const statusText = async () => {
    const acts = [...activities.values()];
    const off = !!(llama?.manual?.() && !llama.armed);
    const lines = [`Duet Matrix ${app.getVersion()}`, `Local model: ${!local?.configured() ? 'not set up' : off ? 'off (turn it on in Duet, or send /on)' : 'on'}`, `Models on: ${enabledNow().map((m) => providers.byId[m]?.name || m).join(', ') || 'none'}`];
    lines.push(acts.length ? `Working now:\n${acts.slice(0, 8).map((a) => `• ${a.label}`).join('\n')}` : 'The crew is idle.');
    return lines.join('\n');
  };
  channels = new (require('./channels').Channels)({
    getSettings: () => store.settings,
    getToken: (id) => keys.get(id),
    runTask: crewTask,
    stopTask: stopChat,
    statusText,
    powerOn: async () => { if (!powerOnLocal) throw new Error('Duet is still starting.'); powerOnLocal().catch((e) => console.error('channel power on:', e.message)); },
    onEvent: (ev) => emit(ev),
    stateFile: path.join(app.getPath('userData'), 'channels-state.json'),
  });
  schedules = new (require('./schedules').Schedules)({
    file: path.join(app.getPath('userData'), 'schedules.json'),
    runTask: (s) => crewTask({ chatId: s.chatId, title: `⏰ ${s.name}`, text: s.prompt, models: s.models }),
    post: (kind, text) => channels.post(kind, text),
    onEvent: (ev) => emit(ev),
  });
  channels.sync();
  setInterval(() => { schedules.tick().catch((e) => console.error('schedules', e.message)); }, 30000);

  // ---- window (guardIpc: only Duet's own top-level pages reach these) ----
  const chInfo = () => ({ channels: channels.info(), settings: store.settings.channels || {}, notify: store.settings.channelNotify || '', models: store.settings.channelModels || ['local'] });
  ipcMain.handle('channels:status', () => chInfo());
  ipcMain.handle('channels:save', (_e, kind, cfg) => {
    if (!require('./channels').KINDS.includes(kind)) throw new Error('Unknown channel.');
    const clean = { on: !!cfg?.on, allow: String(cfg?.allow || '').slice(0, 500), target: String(cfg?.target || '').replace(/[^\w:@.-]/g, '').slice(0, 80) };
    store.saveSettings({ channels: { ...(store.settings.channels || {}), [kind]: clean } });
    channels.stopLoop(kind); channels.sync();
    return chInfo();
  });
  ipcMain.handle('channels:token', (_e, kind, token) => {
    if (!require('./channels').KINDS.includes(kind)) throw new Error('Unknown channel.');
    keys.set(`channel-${kind}`, String(token || '').trim());
    channels.stopLoop(kind); channels.status[kind].me = null; channels.sync();
    return chInfo();
  });
  ipcMain.handle('channels:prefs', (_e, { notify, models } = {}) => {
    const patch = {};
    if (notify !== undefined) patch.channelNotify = ['', 'telegram', 'discord', 'slack'].includes(notify) ? notify : '';
    if (Array.isArray(models)) patch.channelModels = [...new Set(models.map(String))].filter((m) => providers.byId[m] || m === 'local').slice(0, 5);
    store.saveSettings(patch);
    return chInfo();
  });
  ipcMain.handle('channels:test', async (_e, kind) => { await channels.post(kind, `Duet Matrix is connected. Send /help to see what the crew can do.`); return true; });
  ipcMain.handle('schedules:list', () => schedules.list());
  ipcMain.handle('schedules:save', (_e, s) => { const r = schedules.upsert(s || {}); emit({ type: 'schedule-event', what: 'saved', id: r.id, name: r.name, at: Date.now() }); return schedules.list(); });
  ipcMain.handle('schedules:remove', (_e, id) => { schedules.remove(String(id)); return schedules.list(); });
  ipcMain.handle('schedules:enable', (_e, id, on) => { schedules.setEnabled(String(id), !!on); return schedules.list(); });
  ipcMain.handle('schedules:runNow', (_e, id) => { schedules.run(String(id)).catch((e) => console.error('schedule run', e.message)); return schedules.list(); });
}

/**
 * A live update: once no answer you are waiting on is running, the window reloads from the new overlay. It must load
 * and start (Duet's API there, the chat list drawn, no uncaught error); otherwise the window before it comes back.
 */
async function liveWindowUpdate(commit, dir) {
  const userBusy = () => [...running.values()].some((r) => !isBackgroundChat(r.chat));
  for (let waited = 0; userBusy() && waited < 30 * 60000; waited += 2000) await new Promise((r) => setTimeout(r, 2000));
  const lu = require('./liveupdate');
  const before = liveDir;
  const load = async (base) => {
    if (!win || win.isDestroyed()) return { ok: false, reason: 'the window is closed' };
    const errors = [];
    const onConsole = (e, level, message) => { const lv = e?.level ?? level; const m = String(e?.message ?? message ?? ''); if ((lv === 3 || lv === 'error') && /Uncaught/i.test(m)) errors.push(m.slice(0, 200)); };
    win.webContents.on('console-message', onConsole);
    try {
      const done = new Promise((resolve) => {
        const t = setTimeout(() => resolve('timeout'), 30000);
        win.webContents.once('did-finish-load', () => { clearTimeout(t); resolve('loaded'); });
        win.webContents.once('did-fail-load', (_e, code, desc) => { clearTimeout(t); resolve(`failed: ${desc || code}`); });
      });
      win.loadFile(path.join(base ? path.join(base, 'src', 'renderer') : path.join(__dirname, 'renderer'), 'index.html')).catch(() => {});
      const how = await done;
      if (how !== 'loaded') return { ok: false, reason: `the window ${how}` };
      await new Promise((r) => setTimeout(r, 2500));
      const alive = await win.webContents.executeJavaScript("typeof window.duet === 'object' && !!document.querySelector('#chatList') && typeof selectChat === 'function'", true).catch(() => false);
      if (!alive) return { ok: false, reason: 'the window loaded but did not start' };
      if (errors.length) return { ok: false, reason: `errors while starting: ${errors[0]}` };
      return { ok: true };
    } finally { win.webContents.removeListener('console-message', onConsole); }
  };
  liveDir = dir;
  const r = await load(dir);
  if (r.ok) {
    selfupdate.liveResult({ ok: true, commit });
    quick?.reset?.();
  } else {
    const back = lu.revertOverlay({ dataDir: app.getPath('userData') });
    liveDir = back && back !== dir ? back : (before && before !== dir ? before : null);
    await load(liveDir);
    selfupdate.liveResult({ ok: false, commit, reason: r.reason, rolledBack: true });
  }
  try {
    const f = path.join(app.getPath('userData'), 'self-update.json');
    const res = JSON.parse(require('fs').readFileSync(f, 'utf8'));
    emit({ type: 'self-update-result', result: res });
  } catch { /* shown next start */ }
}

function showMain() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
app.on('second-instance', (_e, _argv, _cwd, data) => {
  // An Administrator Duet is starting: make way for it (see takeoverData). Otherwise just come forward.
  if (data?.elevated && !isElevated()) { if (!appQuitting) { appQuitting = true; app.quit(); } return; }
  showMain();
});

let quitting = false;
// llama-server is Duet's own child process: never leave it running (and holding the GPU) after Duet is gone.
app.on('will-quit', () => { try { nexus?.stop(); } catch { /* gone */ } try { channels?.stopAll(); } catch { /* gone */ } try { ctl?.stop(); } catch { /* gone */ } try { llama?.stopNow(); } catch { /* gone */ } try { polystrata?.stop(); } catch { /* gone */ } try { strata?.stopNow(); } catch { /* gone */ } try { strand?.stopEmbed(); } catch { /* gone */ } try { helper?.stop(); } catch { /* gone */ } });
process.on('exit', (code) => { try { llama?.stopNow(); } catch { /* gone */ } if (code === 0) { try { watchdog?.markClean(); } catch { /* best effort */ } } });

app.on('before-quit', (e) => {
  appQuitting = true;
  try { watchdog?.markClean(); } catch { /* best effort */ }
  for (const r of running.values()) r.stop();
  stopBackgroundRuns(); // crew runs and the teachers review: don't leave their CLIs running after Duet closes
  store?.flush();
  for (const p of terms.values()) { try { p.kill(); } catch { /* gone */ } }
  try { pty.shutdown(); } catch { /* gone */ }
  remote?.stop().catch(() => {});
  // Free the GPU/RAM: unload the local model when Duet closes (Settings: release on quit).
  if (!quitting && local && store?.settings.releaseOnQuit !== false && store.settings.localKind !== 'openai') {
    quitting = true;
    e.preventDefault();
    Promise.race([local.release(), new Promise((r) => setTimeout(r, 4000))]).finally(() => app.quit());
  }
});
app.on('window-all-closed', () => app.quit());
