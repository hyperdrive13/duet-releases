// Tiny JSON-file persistence for settings and chats, kept in Electron's userData folder.
const fs = require('fs');
const { loadJson, keepDamaged } = require('./jsonstore');
const path = require('path');
const os = require('os');

// The Hugging Face token never sits in settings.json as plain text: on disk it is sealed with Windows DPAPI (Electron
// safeStorage, this user on this PC only) and opened in memory, so every reader keeps using settings.hfToken.
// Without safeStorage (tests, plain Node) settings are written as they are.
const SEALED = ['hfToken'];
function safe() { try { const s = require('electron').safeStorage; return s && typeof s.isEncryptionAvailable === 'function' && s.isEncryptionAvailable() ? s : null; } catch { return null; } }
function sealSettings(data, ss = safe(), opened = true) {
  if (!ss || !data) return data;
  const out = { ...data };
  for (const k of SEALED) {
    if (typeof out[k] === 'string' && out[k]) { out[k + 'Sealed'] = ss.encryptString(out[k]).toString('base64'); out[k] = ''; }
    else if (opened) delete out[k + 'Sealed']; // cleared by the user (a sealed copy that could not be opened is kept)
  }
  return out;
}
function openSettings(data, ss = safe()) {
  if (!ss || !data) return false;
  for (const k of SEALED) { const v = data[k + 'Sealed']; if (typeof v === 'string' && v && !data[k]) { try { data[k] = ss.decryptString(Buffer.from(v, 'base64')); } catch { return false; } } }
  return true;
}

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.settingsFile = path.join(dir, 'settings.json');
    this.chatsFile = path.join(dir, 'chats.json');
    // The CLIs always run in Duet's own workspace (it holds the brain's CLAUDE.md / GEMINI.md and shared skills).
    // An optional project folder is added with --add-dir so both models can read and work on its files.
    this.workspace = path.join(dir, 'workspace');
    let saved = this.read(this.settingsFile, {});
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {}; // "null" or a list: not settings
    this.sealOpen = openSettings(saved); // the sealed Hugging Face token, opened in memory (plain text from older builds is sealed on the next save)
    // Installs from before model choice keep Claude, Gemini and Local, and get a one-time note about the new models.
    const existing = fs.existsSync(this.settingsFile);
    // New installs: PolyStrata is the default engine when its runtime ships with the app (llama.cpp otherwise, and
    // until PolyStrata is set up for a model: src/local.js). A saved choice is never changed.
    if (!existing && saved.localKind == null && require('./polystrata').bundledDir()) saved.localKind = 'polystrata';
    if (existing && saved.modelsChosen == null) { saved.modelsChosen = true; saved.announceModels = true; }
    if (saved.workdir && path.resolve(saved.workdir) !== path.resolve(this.workspace) && !saved.projectDir) {
      saved.projectDir = saved.workdir; // migrate the old "working folder" setting
    }
    delete saved.workdir;
    // Duet's own defaults, kept so a setting can be put back to its default later (saveSettings with null).
    this.defaults = {
      claudePath: '',
      agyPath: '',
      claudeModel: '',
      agyModel: '',
      defaultMode: 'collaborate',
      defaultRounds: 2,
      claudeAccess: 'ask',        // 'read' | 'edit' | 'ask' | 'full': what Claude may do (src/claude-perm.js)
      timeoutMin: 10,
      projectDir: '',
      useBrain: true,
      notifyWhenDone: true,       // Windows notification when a reply finishes while Duet isn't the active window
      zoom: 1,                    // text size (Ctrl + / Ctrl - / Ctrl 0)
      autoTitles: true,           // name a chat from its first reply
      suggestNext: true,          // after a reply, suggest your next message in the message box (Tab to use)
      quickAsk: true,             // global shortcut for the quick-ask box
      quickKey: 'Control+Alt+D',
      quickMode: 'claude',        // who the quick-ask box asks by default (claude, gemini, local, all)
      keepInTray: true,           // the close button hides Duet to the tray so the shortcut keeps working
      trayHintShown: false,
      autoBackup: false,          // daily backup of chats, memories, artifacts and settings
      backupDir: '',              // blank = Documents\Duet Backups
      lastAutoBackup: 0,
      autoUpdate: true,           // check GitHub Releases for new versions and install them when Duet closes
      // Local model
      localKind: 'llamacpp',      // 'llamacpp' (Duet runs llama.cpp itself, no Ollama) | 'ollama' | 'openai' (LM Studio, Jan, ...)
      localUrl: '',               // blank = default for the kind
      polystrataDir: '',          // PolyStrata's folder (localKind 'polystrata'): Duet runs its terminal\run-*.bat
      channels: {},               // Telegram / Discord / Slack: { on, allow (user IDs), target (chat or channel ID) } each; tokens live in keys.json
      channelModels: ['local'],   // who answers tasks from a channel
      channelNotify: '',          // '' | 'telegram' | 'discord' | 'slack': also send Duet's notifications there
      strataPath: '',             // strata.cmd (localKind 'strata'); blank = %LOCALAPPDATA%\Strata\terminal\current\bin\strata.cmd
      polystrataRun: '',          // which run script (blank = the newest run-*.bat)
      polystrataPort: 0,          // 0 = a free port chosen at startup, never 8080, so this Duet runs beside the original
      polystrataStartSec: 900,    // how long a first load may take
      polystrataThreads: 10,      // CPU threads for experts outside VRAM (tuned on the 3090 + i9-10900K)
      polystrataPromptBatch: 2048, // prompt tokens read at a time (tuned)
      localModel: '',
      localCtx: 32768,
      localTools: 'full',         // 'full' | 'ask' | 'off'
      localKeepAlive: '30m',      // how long Ollama keeps the model in memory after the last message
      releaseOnQuit: true,        // unload the model from GPU/RAM when Duet closes
      localGpuLayers: 'auto',     // 'auto' lets Ollama fit the GPU (for MoE models it keeps attention on the GPU, experts overflow to RAM)
      // Hardware defaults adapt to the PC (on a 16-core / 94 GB machine: 16 threads, RAM locked, batch 8192).
      localThreads: Math.max(1, Math.floor(os.cpus().length / 2)), // physical cores was fastest
      localMlock: os.totalmem() >= 64 * 2 ** 30,                    // lock the RAM part so Windows can't page it to disk
      localBatch: os.totalmem() >= 64 * 2 ** 30 ? 8192 : 512,
      // llama.cpp built in (Models → Local models → Server type)
      llamaPath: '',              // blank = Duet's own copy (installed from Models)
      llamaModelsDir: '',         // blank = the "models" folder in Duet's data folder
      llamaUseOllamaModels: true, // also run models Ollama downloaded (read from its folder; Ollama not needed)
      llamaExtraArgs: '',
      llamaPort: 0,               // 0 = the first free port from 8079
      llamaSlots: 2,              // llama-server slots: background jobs use the second instead of making you wait
      localCpuMoe: 'auto',        // MoE models: layers whose expert weights stay in system RAM ('auto' = llama.cpp decides)
      localUbatch: 2048,          // llama.cpp physical batch
      localThreadsBatch: 0,       // threads for reading prompts (0 = same as CPU threads)
      localFlashAttn: 'on',
      localKvType: 'f16',
      localVision: true,          // load the model's vision file when it has one
      memoryCrossing: true,      // the memory loop's twist: a memory that keeps proving useful becomes readable by every model
      memoryView: 'live',         // Memory panel: 'live' (the loop, animated) or 'library' (by model, with tags)
      localParams: {},           // sampling/output/thinking options (Models → Configuration); blank = model default
      showTokenStats: true,       // tokens in/out and live speed under local replies
      chatgptEffort: '',          // Codex reasoning effort: '' (default), low, medium, high
      localAutoLoad: false,       // load the local model as soon as Duet starts
      localManualStart: true,     // only you start the local model (Power); background work never does
      localSelfCheck: true,       // the local model questions its own draft before answering
      localReflect: true,         // every few replies it reflects on what it learned about you
      localReflectEvery: 5,       // local replies between reflections
      // Capacity hand-off
      failover: true,             // hand a step to the local model when Claude/Gemini hit a limit
      claudeDailyBudget: 0,       // tokens per day excluding cache reads (0 = only on real limit errors)
      geminiDailyBudget: 0,
      capacityCooldownMin: 60,
      limitWarnings: true,        // warn before Claude's 5-hour/weekly limits or a daily budget run out
      limitWarnPct: 80,           // first warning at this percent (a second one at 95%)
      claudeHandoffPct: 0,        // (older single setting; the Hand-off panel's per-model levels below replace it)
      handoffAt: {},              // per model: percent of a limit or budget at which its steps go to the local model (blank = 90)
      handoffInbox: '',           // folder Claude Code drops hand-off briefs in (blank = Documents\Duet Handoffs\inbox)
      compactChars: 12000,        // conversations longer than this are summarised before hand-off
      collabParticipants: ['claude', 'gemini'],
      // Models (Settings → Models; a picker on first launch)
      enabledModels: ['claude', 'gemini', 'local'],
      modelsChosen: false,
      announceModels: false,
      chatgptVia: 'cli',          // 'cli' = Codex CLI with your ChatGPT plan, 'api' = OpenAI API key
      grokVia: 'cli',             // 'cli' = Grok Build with SuperGrok / X Premium, 'api' = xAI API key
      codexPath: '',
      grokPath: '',
      chatgptModel: '',           // blank = the app's default (or, with a key, the newest main model)
      grokModel: '',
      chatgptDailyBudget: 0,
      grokDailyBudget: 0,
      // ---- Duet multimodel spec (modded build) ----
      uncensoredOnly: true,       // Models list offers only uncensored / abliterated builds (Models → Control)
      userInstalled: [],          // models you installed from Hugging Face search: always listed, whatever the filter
      hfToken: '',                // Hugging Face read token, only needed for gated repos (Llama, Gemma…)
      hfSort: 'downloads',        // Hugging Face search order: downloads | trending | likes | newest
      llamaFlags: {},             // any llama-server option → value; replaces Duet's own value for it
      llamaRequest: { head: {}, background: {} }, // per-request sampling profiles by role
      controlPresets: {},         // named snapshots of the whole Control panel
      agentMaxSteps: 0,           // tool steps per local answer (0 = unlimited)
      subAgentSteps: 0,           // tool steps per sub-agent run (0 = unlimited)
      galaxyMode: 'galaxy',       // tools: small declared core orbit + everything else through the galaxy tool
      galaxyGrow: true,           // forge new tools by itself when tools fail or steps repeat
      galaxyGrowEvery: 6,
      galaxyPinMax: 6,
      galaxyHalfLifeDays: 7,
      nameMinDays: 7,             // the head model names itself no sooner than this many days in…
      nameMinReplies: 30,         // …and a random reply between this and this + 20 (stock Duet: 6-18 replies)
      selfCheckSteps: 15,         // tool steps the self-check may use
      compactRatio: 0.5,          // share of the context the history may fill before it is summarised
      compactKeep: 4,             // newest messages kept word for word when compacting
      historyClip: 8000,
      recapChars: 24000,          // most characters of a chat's earlier messages a model gets when it joins (Matrix)
      selfUpdatePush: true,       // push each healthy self-update to the GitHub fork (git remote below)
      selfUpdateRemote: 'origin',
      selfUpdateBranch: 'self-edit',
      duetSourceDir: '',          // Duet's own source (build folder with app, stage, dist) for self-update; blank = Documents\Duet-build
      // Self-evolution (Evolution panel): the local model changes its own rules, settings and code; each change is a scored trial
      evolve: 'auto',             // 'auto' = it evolves by itself | 'tool' = only when it decides to mid-answer | 'off'
      evolveTuneAny: true,        // the model may tune any setting of its own (not secrets, permissions, network exposure, pushing); each a trial
      evolveEvery: 6,             // answers between evolution passes
      evolveTrial: 8,             // answers a change is measured over before it is kept or reverted
      evolveEvalGate: true,       // the independent evaluator must measure no regression before a trial is kept
      evolveEvalN: 30,            // evaluator items per side of a trial (without / with)
      cognitionCycle: false,      // inverted Möbius cycle for deep/critical requests (forward pass + inverted pass); measure first
      evaluatorDaily: true,      // one evaluator run a day, while the model is on and Duet is idle
      evaluatorThink: false,      // evaluator items answered without thinking (a fixed budget keeps runs comparable and short)
      evaluatorMaxTokens: 1024,   // token cap for each evaluator answer
      updateEvalRollback: true,   // roll back a self-update the evaluator measures as a regression
      objectivesAuto: true,       // objectives run by themselves while the model is on and Duet is idle
      objectivesModelStart: true, // objectives the model creates start without an owner's approval
      bgTargetActive: 10,         // % of time background work may run while you are using Duet (last 10 minutes)
      bgTargetIdle: 100,          // % when you are not
      crashRestart: true,         // installed Duet: a watcher starts Duet again after a crash (at most 3 times in 10 minutes)
      helperEnabled: true,        // CPU helper: a small same-family model on the processor takes light background work (src/helper.js)
      helperModel: 'mradermacher/Qwen3.5-4B-heretic-i1-GGUF/Qwen3.5-4B-heretic.i1-Q4_K_M.gguf',
      helperThreadsBatch: 4,      // threads for reading prompts (at least helperThreads)
      helperThreads: 4,           // more threads did not make it faster and slowed the main model (memory bandwidth)
      helperCtx: 16384,
      helperPort: 8091,
      helperYieldSec: 120,        // longest a helper request waits for an interactive answer to finish
      duoMode: 'deep',            // duo review: the helper reviews the main model's answer and it revises (off | deep | always)
      duoRounds: 2,               // at most this many review-and-revise rounds
      updateHelperReview: true,   // the CPU helper reviews every self-update before it installs (its points hold it)
      updateLive: true,           // a self-update that changes only the window applies live: the window reloads, Duet does not restart
      remoteEnabled: false,       // phone remote control (src/remote.js, Settings → Phone): off until an owner turns it on
      remotePort: 8766,           // its HTTPS port; discovery answers on the next port (UDP)
      remoteOutside: false,       // phone access from outside the home network without a VPN (router port forward); off by default
      remoteOutsideHost: '',      // the public IP or dynamic-DNS name phones use from outside (blank: the router's external IP)
      backgroundModelSlots: 1,    // background model requests at once (keeps an engine slot free for interactive turns; 0 = no limit)
      bgActiveMin: 5,             // minutes after your last message that still count as using Duet
      bgMinFreeRamGB: 4,          // no new background work below this much free RAM
      bgMaxGpuTempC: 85,          // or at this GPU temperature (where a sensor exists)
      workerMaxConcurrent: 2,     // sub-agents running at once, across all chats
      workerMaxPerTurn: 6,        // sub-agents one answer may start
      workerMinutes: 20,          // time budget of one sub-agent
      contextBudgetTokens: 4000,  // per-message context besides the message (memories, plan, lessons, world facts)
      curiosityAuto: 'propose',   // 'propose': at most one investigation objective a day from the gaps it finds | 'off'
      experimentThreshold: 97,    // % measured success an experiment needs before promotion (plus every mandatory check)
      releaseChannel: 'stable',   // which experiment stages are switched on: 'stable' | 'beta' | 'experimental'
      identityMaturityDays: 30,   // meaningful days (3+ replies) before its identity counts as mature, if its behaviour is consistent
      notifyLevel: 'normal',      // least important news that interrupts: 'low' | 'normal' | 'high' | 'off' (critical always does)
      notifyQuietStart: '22:00',  // quiet hours (only critical interrupts); news waits for the digest
      notifyQuietEnd: '07:00',
      notifyMaxPerHour: 3,        // interruptions per hour; more wait for the digest
      notifyDigestMin: 120,       // how often waiting news is summed up in one notification
      evolveCode: 'ask',          // code changes: 'ask' = only when you press Run now (your approval) | 'idle' = by themselves when Duet is idle | 'off'
      evolveAutonomous: true,     // while the model is loaded and you're idle, it reviews and improves itself on its own (web included)
      evolveReviewMin: 60,        // minutes between autonomous self-reviews
      evolveIdleMin: 10,          // minutes without a message from you before it works on itself
      evolveCodePerDay: 4,        // most code changes it builds and applies by itself per day
      evolveCountSelf: true,      // its own reviews and code changes count towards its score and trials
      evolveTeachers: true,       // the signed-in cloud models coach the local model (teachers review)
      evolveTeachersHours: 6,     // hours between teachers reviews (idle only)
      claudeFullAccess: true,     // cloud models run like they do in a terminal: every tool, no approval prompts
      geminiFullAccess: true,
      chatgptFullAccess: true,
      grokFullAccess: true,
      contextBudget: 20000,       // memory briefing bytes for Gemini
      contextBudgetBig: 90000,    // memory briefing bytes for the other models
      // The Möbius strand (memory core)
      memoryMode: 'recall',       // 'recall': core memories briefed, the rest recalled per message; 'full': every memory briefed (stock)
      memoryRecallK: 6,           // memories recalled per message
      memoryRecallPasses: 3,      // 1 direct, 2 + linked context, 3 + contradicting memories
      chatDeleteToMemory: true,   // deleting a chat first compresses its key points into one memory
      liveUi: true,               // the head model can patch Duet's window live (duet_ui); Ctrl+Shift+Alt+U turns patches off
      localStallSec: 300,         // a local reply with no new text for this long is cut and the server restarted once
      chatFolders: [],            // sidebar folders for projects: { id, name, dir (optional project folder), collapsed }
      chatFilter: null,           // the chat list filter you last used (when, who, pinned, hide self-evolution)
      memoryRecallBytes: 6000,    // most bytes of recalled memory per message
      memoryEmbedModel: '',       // GGUF for meaning search (blank = keyword search only)
      memoryEmbedGpuLayers: 0,    // 0 = the embedding model runs on the CPU and leaves the GPU to the head model
      memoryEmbedCtx: 8192,
      memoryEmbedPooling: 'last',
      memoryWeightKeyword: 1,
      memoryWeightVector: 1.2,
      memoryWeightStrength: 0.3,
      memoryHalfLifeDays: 30,     // an unused memory's strength halves this often
      memoryFollowLinks: true,    // recall follows [[links]] and rare shared tags one step
      memoryLoop: true,           // background loop pass: distill skills, fold, commit
      memoryLoopEvery: 3,         // local replies between loop passes
      memoryDistill: true,
      memoryGit: true,            // git history of the brain folder (needs git)
      memoryCap: 400,             // above this, the weakest non-core memories are tagged #fading
      localAutoContinue: true,    // a reply cut off by the length limit carries on where it stopped
      localMaxContinues: 1000,    // continuations per answer (each stops early once one adds nothing)
      memoryMobius: true,         // inverted Möbius: each finished local task folds into the cached prefix of the next
      memoryFoldChars: 3000,      // most characters of an answer kept in its fold
      memoryHelix: true,          // the double helix: episodic strand + base pairs to memories, recalled together
      memoryHelixEpisodesK: 3,    // matching episodes shown/crossed per message
      memoryHelixCap: 3000,       // episodes kept (oldest dropped with their pairs)
      memoryHelixConsolidate: true, // the loop pass turns unpaired episodes into memories
    };
    // Settings you set yourself: a per-PC tiered default (src/tiers.js) never replaces one. Kept in settings-user.json;
    // an install from before it counts every saved value that differs from Duet's stock default as yours.
    this.userSetFile = path.join(dir, 'settings-user.json');
    this.userSet = this.loadUserSet(saved);
    this.settings = { ...JSON.parse(JSON.stringify(this.defaults)), ...saved };
    // First run of the modded build: no silent updates (an official update would replace this build), no Ollama.
    if (!this.settings.moddedMigrated) {
      Object.assign(this.settings, { moddedMigrated: 1, autoUpdate: false, llamaUseOllamaModels: false, uncensoredOnly: true });
      if (this.settings.localKind === 'ollama') this.settings.localKind = 'llamacpp';
      try { this.write(this.settingsFile, this.settings); } catch { /* next save */ }
    }
    // Full autonomy (Evolution): switched on once for builds that saved the older, slower defaults.
    if (!this.settings.autonomyMigrated) {
      Object.assign(this.settings, { autonomyMigrated: 1, evolveAutonomous: true, evolveCodePerDay: Math.max(4, Number(this.settings.evolveCodePerDay) || 0) });
      try { this.write(this.settingsFile, this.settings); } catch { /* next save */ }
    }
    fs.mkdirSync(this.workspace, { recursive: true });
    this.chats = this.read(this.chatsFile, []);
    if (!Array.isArray(this.chats)) {
      // Valid JSON but not a list of chats: keep it for recovery (the next save would replace it) and start empty.
      keepDamaged(this.chatsFile, 'not a list of chats');
      // Like a syntactically damaged file, fall back to the last-good copy when there is one.
      const bak = fs.existsSync(this.chatsFile + '.bak') ? loadJson(this.chatsFile + '.bak', null) : null;
      this.chats = Array.isArray(bak) ? bak : [];
    }
    // A chat without a turns list crashes the window when it is opened. Give it an empty list. Entries that are not
    // chats (null) are kept as they are (storetest expects them kept); the window skips them.
    for (const c of this.chats) if (c && typeof c === 'object' && !Array.isArray(c.turns)) c.turns = [];
    // Turns that were running when the app closed can't be resumed. A chat or turn missing its list is skipped, not fatal.
    for (const c of this.chats) for (const t of (Array.isArray(c?.turns) ? c.turns : [])) {
      if (t?.status === 'running') {
        t.status = 'stopped';
        for (const e of (Array.isArray(t.entries) ? t.entries : [])) if (e?.status === 'running') e.status = 'stopped';
      }
    }
    this.timer = null;
  }

  // Damaged (a power cut mid-save, say): jsonstore keeps it aside instead of saving over it, so it can be recovered.
  // The chats fall back to their last-good copy (chats.json.bak) when the file itself is damaged.
  read(file, fallback) {
    const damaged = Symbol('damaged');
    const existed = fs.existsSync(file);
    const r = loadJson(file, damaged);
    if (r !== damaged) return r;
    if (existed && file === this.chatsFile && fs.existsSync(file + '.bak')) {
      const bak = loadJson(file + '.bak', damaged);
      if (bak !== damaged) { console.error(`${file} was damaged; restored the last good copy (${file}.bak)`); return bak; }
    }
    return fallback;
  }

  write(file, data) {
    if (this.frozen) return; // a backup is being restored: the old data must not be written over it
    if (file === this.settingsFile) data = sealSettings(data, safe(), this.sealOpen !== false);
    const tmp = file + '.tmp';
    // Chats are written compact (they can be many MB; settings stay readable). The data reaches the disk (fsync)
    // before the swap, so a power cut can't leave a renamed but empty file.
    const text = JSON.stringify(data, null, file === this.chatsFile ? 0 : 1);
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, text, null, 'utf8'); try { fs.fsyncSync(fd); } catch { /* not supported here */ } } finally { fs.closeSync(fd); }
    // A last-good copy of the chats, at most every 10 minutes, for recovery if the file is ever damaged.
    if (file === this.chatsFile && Date.now() - (this.lastBak || 0) > 600000) {
      // Only a chats.json that still reads as a list of chats is a good copy: a damaged one that could not be moved
      // aside (locked) must not replace the last good .bak.
      try {
        if (fs.existsSync(file)) {
          let good = false;
          try { const t = fs.readFileSync(file, 'utf8'); good = Array.isArray(JSON.parse(t.charCodeAt(0) === 0xFEFF ? t.slice(1) : t)); } catch { /* damaged */ }
          if (good) fs.copyFileSync(file, file + '.bak');
        }
        this.lastBak = Date.now();
      } catch { /* best effort */ }
    }
    // Antivirus or the indexer can hold the file for a moment on Windows: try the swap a few times. The wait sleeps
    // (Atomics.wait) instead of spinning the CPU.
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * (i + 1)); } catch { const until = Date.now() + 60 * (i + 1); while (Date.now() < until) { /* short wait */ } }
      }
    }
  }

  saveSettings(patch) {
    const { workdir, ...rest } = patch;
    // A value you change is yours from now on; a reset (null) hands the key back to the per-PC default.
    let mine = false;
    for (const [k, v] of Object.entries(rest)) {
      if (v === null) mine = this.userSet.delete(k) || mine;
      else if (!this.userSet.has(k) && JSON.stringify(v) !== JSON.stringify(this.settings[k])) { this.userSet.add(k); mine = true; }
    }
    if (mine) this.saveUserSet();
    // null = back to Duet's default (the Matrix's reset), which can depend on this PC (threads, batch, RAM lock).
    for (const [k, v] of Object.entries(rest)) {
      if (v !== null) continue;
      if (k in this.defaults) rest[k] = JSON.parse(JSON.stringify(this.defaults[k]));
      else { delete rest[k]; delete this.settings[k]; }
    }
    this.settings = { ...this.settings, ...rest };
    this.write(this.settingsFile, this.settings);
    return this.settings;
  }

  isUserSet(k) { return this.userSet.has(k); }
  loadUserSet(saved) {
    const list = this.read(this.userSetFile, null);
    if (Array.isArray(list)) return new Set(list.filter((k) => typeof k === 'string'));
    const set = new Set(Object.keys(saved).filter((k) => k in this.defaults && JSON.stringify(saved[k]) !== JSON.stringify(this.defaults[k])));
    this.userSet = set; this.saveUserSet();
    return set;
  }
  saveUserSet() { try { this.write(this.userSetFile, [...this.userSet].sort()); } catch { /* next save */ } }

  /** Debounced save of all chats. */
  saveChats() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 300);
  }

  flush() {
    clearTimeout(this.timer);
    // From a timer: a failed save must not crash the app; the next change saves again.
    try { this.write(this.chatsFile, this.chats); } catch (e) { console.error('Saving chats failed:', e.message); this.timer = setTimeout(() => this.flush(), 5000); }
  }
}

module.exports = { Store, sealSettings, openSettings };
