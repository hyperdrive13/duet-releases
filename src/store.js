// Tiny JSON-file persistence for settings and chats, kept in Electron's userData folder.
const fs = require('fs');
const path = require('path');
const os = require('os');

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.settingsFile = path.join(dir, 'settings.json');
    this.chatsFile = path.join(dir, 'chats.json');
    // The CLIs always run in Duet's own workspace (it holds the brain's CLAUDE.md / GEMINI.md and shared skills).
    // An optional project folder is added with --add-dir so both models can read and work on its files.
    this.workspace = path.join(dir, 'workspace');
    const saved = this.read(this.settingsFile, {});
    // Installs from before model choice keep Claude, Gemini and Local, and get a one-time note about the new models.
    const existing = fs.existsSync(this.settingsFile);
    if (existing && saved.modelsChosen == null) { saved.modelsChosen = true; saved.announceModels = true; }
    if (saved.workdir && path.resolve(saved.workdir) !== path.resolve(this.workspace) && !saved.projectDir) {
      saved.projectDir = saved.workdir; // migrate the old "working folder" setting
    }
    delete saved.workdir;
    this.settings = {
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
      localSelfCheck: true,       // the local model questions its own draft before answering
      localReflect: true,         // every few replies it reflects on what it learned about you
      localReflectEvery: 5,           // prompt batch size: 4x faster reading of long prompts than the default 512
      // Capacity hand-off
      failover: true,             // hand a step to the local model when Claude/Gemini hit a limit
      claudeDailyBudget: 0,       // tokens per day excluding cache reads (0 = only on real limit errors)
      geminiDailyBudget: 0,
      capacityCooldownMin: 60,
      limitWarnings: true,        // warn before Claude's 5-hour/weekly limits or a daily budget run out
      limitWarnPct: 80,           // first warning at this percent (a second one at 95%)
      claudeHandoffPct: 0,        // above this percent of a Claude limit, send its steps to the local model (0 = off)    // after a limit error, skip that model for this long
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
      ...saved,
    };
    fs.mkdirSync(this.workspace, { recursive: true });
    this.chats = this.read(this.chatsFile, []);
    // Turns that were running when the app closed can't be resumed.
    for (const c of this.chats) for (const t of c.turns) {
      if (t.status === 'running') {
        t.status = 'stopped';
        for (const e of t.entries) if (e.status === 'running') e.status = 'stopped';
      }
    }
    this.timer = null;
  }

  read(file, fallback) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return fallback; } // not there yet
    try { return JSON.parse(text); } catch {
      // Damaged (a power cut mid-save, say): keep it beside the original instead of saving over it, so it can be recovered.
      try { fs.copyFileSync(file, `${file}.damaged-${Date.now()}`); } catch { /* keep going */ }
      return fallback;
    }
  }

  write(file, data) {
    if (this.frozen) return; // a backup is being restored: the old data must not be written over it
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
    // Antivirus or the indexer can hold the file for a moment on Windows: try the swap a few times.
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        const until = Date.now() + 60 * (i + 1); while (Date.now() < until) { /* short wait */ }
      }
    }
  }

  saveSettings(patch) {
    const { workdir, ...rest } = patch;
    this.settings = { ...this.settings, ...rest };
    this.write(this.settingsFile, this.settings);
    return this.settings;
  }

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

module.exports = { Store };
