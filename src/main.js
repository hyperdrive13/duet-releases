const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, protocol, Notification, safeStorage } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { Store } = require('./store');
const { TurnRunner, localSystemPrompt, quietToolsFor } = require('./orchestrator');
const { resolveExe, checkClis, runAgy, runClaude, cleanEnv } = require('./cli');
const providers = require('./providers');
const { Keys } = require('./keys');
const { listModels } = require('./api-model');
const pty = require('node-pty');
const { Brain } = require('./brain');
const { Usage } = require('./usage');
const { Limits, resetFromError } = require('./limits');
const { LocalModel, isElevated, findOllama } = require('./local');
const ollamaServer = require('./ollama-server');
const { LlamaCpp } = require('./llamacpp');
let llama = null;
// Set once the local model is set up: rebuilds its memory snapshot during a quiet moment (see below).
let refreshLocalBriefing = () => {};
const { Artifacts, SCHEME: ARTIFACT_SCHEME, CSP: ARTIFACT_CSP } = require('./artifacts');
const { createUpdater } = require('./updater');
const { attachContextMenu } = require('./context-menu');
const { Attachments, SCHEME: ATTACH_SCHEME, mimeOf } = require('./attachments');
const backup = require('./backup');
const { Prompts } = require('./prompts');
const exporter = require('./export');
const { setupQuick } = require('./quick');

let appQuitting = false; // true once Duet is really quitting (the close button may only hide it to the tray)
let quick = null;

// Artifacts are served from their own origin (duet-artifact://<id>/v<N>) into a sandboxed frame;
// attachment thumbnails from duet-attach://<chatId>/<file>.
protocol.registerSchemesAsPrivileged([
  { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: ATTACH_SCHEME, privileges: { standard: true, secure: true } },
]);

app.setName('Duet');
// Taskbar grouping and Windows notifications: the installed app must use the installer's id (build.appId).
app.setAppUserModelId(app.isPackaged ? 'app.duet.chat' : 'Duet.Chat');
if (process.env.DUET_USER_DATA) app.setPath('userData', process.env.DUET_USER_DATA);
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

let win, store, brain, usage, local, artifacts, updater, attachments, prompts, limits, keys;
let pulling = null; // { name, controller, progress }
let loadingModel = null; // promise while the local model is being loaded
const terms = new Map(); // id -> pty (the Terminal panel's PowerShell)
const capacityMarks = new Map(); // model -> { until, reason }
const pendingApprovals = new Map(); // tool id -> { resolve(boolean), req }
const { allowRule } = require("./claude-perm");
let learning = null; // running 'learn from Gemini history' job
let learningClaude = null; // running 'learn from Claude history' job
const running = new Map(); // turnId -> TurnRunner

// Running as Administrator, visible at a glance: "Administrator: Duet" as the window title (Alt+Tab, taskbar
// hover) and an amber shield on the taskbar button. The page shows its own badge too.
function markAsAdmin(w) {
  w.on('page-title-updated', (e) => { e.preventDefault(); w.setTitle('Administrator: Duet'); });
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
    title: isElevated() ? 'Administrator: Duet' : 'Duet',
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
  });
  win.removeMenu();
  if (isElevated()) markAsAdmin(win);
  attachContextMenu(win);
  // Close hides to the tray, except when an update is waiting: then Duet quits so the update installs.
  win.on('close', (e) => quick?.onWindowClose(e, appQuitting || updater?.status().status === 'ready'));
  win.on('closed', () => app.quit()); // the hidden quick-ask window must not keep Duet alive
  win.on('focus', () => win.flashFrame(false));
  // Text size you chose (Ctrl + / Ctrl - / Ctrl 0), kept between sessions.
  win.webContents.on('did-finish-load', () => { const z = Number(store.settings.zoom) || 1; if (z !== 1) win.webContents.setZoomFactor(z); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Links in answers open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  // An artifact frame can only show artifact pages; web links in it open in the browser.
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame || e.url.startsWith(ARTIFACT_SCHEME + ':') || e.url === 'about:blank') return;
    e.preventDefault();
    if (/^https?:/i.test(e.url)) shell.openExternal(e.url);
  });
  if (process.env.DUET_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

const emit = (ev) => {
  if (win && !win.isDestroyed()) win.webContents.send('turn:event', ev);
  if (ev.type === 'turn-done') {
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
  if (parts.length === 1 && parts[0] === 'local') return viaLocal();
  if (parts.includes('claude') && !capacity.check('claude').over) return (await runClaude({ exe: resolveExe('claude', store.settings.claudePath), prompt: ask, model: 'haiku', cwd: dir, timeoutMs: 90000 })).text;
  if (parts.includes('gemini') && !capacity.check('gemini').over) return (await runAgy({ exe: resolveExe('agy', store.settings.agyPath), prompt: ask, model: store.settings.agyModel || undefined, cwd: dir, timeoutMs: 120000 })).text;
  if (parts.includes('local') || local.configured()) return viaLocal();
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

  ipcMain.handle('chats:create', () => createChat());

  ipcMain.handle('chats:delete', (_e, id) => {
    for (const r of running.values()) if (r.chat.id === id) r.stop();
    store.chats = store.chats.filter((c) => c.id !== id);
    store.saveChats();
    attachments.removeChat(id);
    return true;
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
  ipcMain.handle('chats:openFolder', (_e, dir) => (dir && require('fs').existsSync(dir) ? shell.openPath(dir) : 'missing'));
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

function createChat() {
  const chat = {
    id: crypto.randomUUID(), title: 'New chat', createdAt: Date.now(), updatedAt: Date.now(),
    sessions: { claude: { id: null, seen: 0 }, gemini: { id: null, seen: 0 } }, turns: [],
  };
  store.chats.unshift(chat);
  store.saveChats();
  return chat;
}

/** Starts a message in a chat (from the main window or the quick-ask window). */
function startTurn({ chatId, mode, rounds, prompt, participants, files, retry = null }) {
  {
    const chat = findChat(chatId);
    if (!chat) throw new Error('Chat not found');
    if ([...running.values()].some((r) => r.chat.id === chatId)) throw new Error('This chat is already busy');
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
    const settings = chat.projectDir != null ? { ...store.settings, projectDir: chat.projectDir } : store.settings;
    const runner = new TurnRunner({
      chat, mode, rounds, prompt, participants, settings, exes, emit, save: () => store.saveChats(),
      brain, workspace: store.workspace, activity, usage, local, capacity, approveTool, artifacts, attached, limits,
      apiKey: (id) => keys.get(id),
      // A model picked automatically for an API key is remembered, so the next message asks for the same one.
      onModelPicked: (id, name) => { if (!store.settings[`${id}Model`]) { store.saveSettings({ [`${id}Model`]: name }); emit({ type: 'settings-changed' }); } },
      retry,
    });
    running.set(runner.turn.id, runner);
    (retry ? runner.runRetry() : runner.run()).finally(() => { running.delete(runner.turn.id); refreshLocalBriefing(); });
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
  ipcMain.handle('brain:merge', (_e, { a, b }) => { const r = brain.mergeMemories(a, b); refreshContext(); return r; });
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
  ipcMain.handle('brain:deleteMemory', (_e, name) => { const ok = brain.deleteMemory(name); refreshContext(); return ok; });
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
  }));
  // Load = bring the model into GPU/RAM and prime it with the brain (memories, tools, skills).
  const loadLocalModel = () => {
    if (loadingModel) return loadingModel;
    const name = store.settings.localModel;
    const act = activity(`Loading ${name} into memory (with the brain)`, { model: 'local' });
    emit({ type: 'local-state' });
    loadingModel = local.load(localSystemPrompt({ local, brain, settings: store.settings, workspace: store.workspace, useBrain: store.settings.useBrain !== false }), quietToolsFor(local, store.settings.useBrain !== false))
      .finally(() => { loadingModel = null; act.end(); emit({ type: 'local-state' }); });
    return loadingModel;
  };
  ipcMain.handle('local:load', () => loadLocalModel());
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
    const r = await withActivity(`Speed-testing ${store.settings.localModel}`, { model: 'local' }, () => local.speedTest(system));
    emit({ type: 'local-state' });
    return r;
  });
  // Release = unload from GPU/RAM so the memory is free while you're not using Duet.
  ipcMain.handle('local:release', async () => {
    const r = await withActivity('Releasing the local model from memory', { model: 'local' }, () => local.release());
    emit({ type: 'local-state' });
    return r;
  });
  ipcMain.handle('local:start', () => withActivity(local.cfg().kind === 'llamacpp' ? 'Starting llama.cpp' : 'Starting the Ollama server', { model: 'local' }, () => local.ensureServer()));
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
  ipcMain.handle('llama:download', (_e, { repo, file }) => llamaRun('download', `Downloading ${file}`, async (p, signal) => {
    const r = await llama.hfDownload(repo, file, p, signal);
    if (!store.settings.localModel || store.settings.localKind === 'llamacpp' && !llama.resolve(store.settings.localModel)) store.saveSettings({ localModel: r.name });
    return r;
  }));
  ipcMain.handle('llama:stop', async () => { await llama.stop(); emit({ type: 'local-changed' }); return true; });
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
    return [chat?.projectDir, store.settings.projectDir, store.workspace].find((d) => d && require('fs').existsSync(d)) || store.workspace;
  };
  ipcMain.handle('term:dir', (_e, chatId) => termDir(chatId));
  ipcMain.handle('term:start', (_e, { cols, rows, chatId }) => {
    const id = crypto.randomUUID();
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Starts in the current chat's project folder when it has one.
    const p = pty.spawn(shell, ['-NoLogo'], { name: 'xterm-256color', cols: cols || 100, rows: rows || 20, cwd: termDir(chatId), env: cleanEnv() });
    terms.set(id, p);
    p.onData((data) => emit({ type: 'term-data', id, data }));
    p.onExit(() => { terms.delete(id); emit({ type: 'term-exit', id }); });
    return id;
  });
  ipcMain.handle('term:write', (_e, { id, data }) => { terms.get(id)?.write(data); return true; });
  ipcMain.handle('term:resize', (_e, { id, cols, rows }) => { try { terms.get(id)?.resize(cols, rows); } catch { /* exited */ } return true; });
  ipcMain.handle('term:kill', (_e, id) => { try { terms.get(id)?.kill(); } catch { /* exited */ } terms.delete(id); return true; });
  // ---- the local model's self-chosen name ----
  ipcMain.handle('identity:get', () => brain.getIdentity());
  ipcMain.handle('identity:set', (_e, name) => { const id = brain.setIdentity({ name, model: store.settings.localModel, chosenBy: 'user' }); brain.writeContext(store.workspace); emit({ type: 'identity-changed', identity: id }); return id; });
  ipcMain.handle('identity:reset', (_e, soon) => { const id = brain.resetIdentity({ soon: !!soon }); brain.writeContext(store.workspace); emit({ type: 'identity-changed', identity: id }); return id; });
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
  ipcMain.handle('brain:deleteAgent', (_e, name) => brain.deleteAgent(name));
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
    return { file: r.filePaths[0], manifest: backup.inspectBackup(r.filePaths[0]), current: backup.countsOf(dataDir()) };
  });
  ipcMain.handle('backup:restore', async (_e, file) => {
    if (running.size) throw new Error('A reply is still running. Wait for it to finish (or stop it), then restore.');
    const r = backup.restoreBackup(dataDir(), file, { safetyDir: path.join(backupDir(), 'Safety copies'), version: appVersion, flush: () => store.flush(), currentSettings: store.settings });
    // Restart without saving the old in-memory state over the restored files.
    store.frozen = true;
    setTimeout(() => { app.relaunch(); app.exit(0); }, 400);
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
  if (takeOver) gotLock = await takeOverLock();
  if (!gotLock) return app.quit();
  store = new Store(app.getPath('userData'));
  brain = new Brain(app.getPath('userData'));
  // The memory loop's events go to the window (the live view), and crossing over can be switched off in Settings.
  brain.onActivity = (e) => { emit({ type: 'memory-activity', event: e }); if (['crossed', 'kept', 'merged'].includes(e.type)) { try { if (store.settings.useBrain !== false) brain.writeContext(store.workspace); } catch { /* next turn */ } } };
  brain.allowCrossing = () => store.settings.memoryCrossing !== false;
  usage = new Usage(app.getPath('userData'), { brain });
  keys = new Keys(app.getPath('userData'), safeStorage);
  limits = new Limits(app.getPath('userData'), { getSettings: () => store.settings, todayTokens: (mdl) => usage.todayTokens(mdl), notify: notifyLimit });
  llama = new LlamaCpp({ dir: app.getPath('userData'), getSettings: () => store.settings });
  local = new LocalModel(() => store.settings, { logDir: app.getPath('userData'), llama });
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
  quick = setupQuick({
    getWin: () => win, showMain, store, createChat, startTurn, emit,
    releaseModel: async () => { await local.release(); emit({ type: 'local-state' }); },
    localConfigured: () => !!local?.configured(),
    preload: path.join(__dirname, 'preload.js'), icon: path.join(__dirname, '..', 'build', 'icon.ico'),
  });
  quick.start();
  if (process.env.DUET_TEST_NOTIFY) { global.__duetQuick = quick; global.__duetShowMain = showMain; global.__duetWin = () => win; } // test hooks
  updater.start();
});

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
app.on('will-quit', () => { try { llama?.stopNow(); } catch { /* gone */ } });
process.on('exit', () => { try { llama?.stopNow(); } catch { /* gone */ } });

app.on('before-quit', (e) => {
  appQuitting = true;
  for (const r of running.values()) r.stop();
  store?.flush();
  for (const p of terms.values()) { try { p.kill(); } catch { /* gone */ } }
  // Free the GPU/RAM: unload the local model when Duet closes (Settings: release on quit).
  if (!quitting && local && store?.settings.releaseOnQuit !== false && store.settings.localKind !== 'openai') {
    quitting = true;
    e.preventDefault();
    Promise.race([local.release(), new Promise((r) => setTimeout(r, 4000))]).finally(() => app.quit());
  }
});
app.on('window-all-closed', () => app.quit());
