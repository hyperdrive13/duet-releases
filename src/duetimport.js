'use strict';
/**
 * First-run import from the original Duet. Our build installs side by side with it and has its own data folder, so on
 * first start this copies the original's user content (chats, memories and the rest of the brain, artifacts, attachments,
 * workspace, prompts, usage history, portable preferences) into ours. COPY-ONLY: nothing in the source is ever written,
 * renamed, locked or deleted. Source folder and destination folder are always passed in (the caller uses
 * path.join(app.getPath('appData'), 'Duet') and app.getPath('userData')); no folder name is hardcoded here.
 *
 * How an import runs (all-or-nothing for the destination):
 *   1. Walk the source (names only). Locks, logs, temp files, model files, caches, secrets and other machine items are
 *      never opened. Excluded counts by reason are reported.
 *   2. Each file is read once into memory (retrying if it is busy or changing while it is read), hashed with SHA-256,
 *      validated (.json must parse; chats.json must be a list), written into a staging folder inside the destination,
 *      read back and its hash compared. A file that cannot be read safely is SKIPPED and listed with a reason; a failure
 *      on our side (writing, hash mismatch) aborts the whole import and the destination stays untouched.
 *   3. Commit: staged files are moved into place one by one with an undo journal. Anything replaced is first moved into
 *      import-backups/<time>/. If any step fails everything is rolled back.
 *   4. import.json (marker: time, source, counts, hash digest, skipped files, conflicts) and import-manifest.json
 *      (every file's hash) are written. Skipped files stay in import.json until a retry resolves them.
 *
 * Conflict / re-import rule ("mode"):
 *   first  - the destination holds no user data yet: the source wins for any file that differs (replaced files are backed up).
 *   merge  - Re-import and Retry: never destroys what the destination has. Files missing here are added; a file that exists
 *            here with different content is KEPT (listed under conflicts); chats.json is merged by chat id (chats missing here
 *            are added; for the same id the one with more turns wins, ties keep ours); portable preferences from the original are
 *            applied over ours. Replaced files (chats.json, settings.json) are backed up first.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = 1;
const MARKER = 'import.json';
const MANIFEST = 'import-manifest.json';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- what is imported -------------------------------------------------------------------------------------------
const ROOT_FILES = ['chats.json', 'settings.json', 'prompts.json', 'usage.jsonl', 'chat-memory-queue.json'];
const ROOT_DIRS = ['brain', 'artifacts', 'workspace'];
// Never read, wherever they are in an included folder.
const EXCLUDED_DIR_NAMES = new Set(['node_modules', 'live', 'stage', 'cache', 'code cache', 'gpucache', 'tmp', 'temp', '.cache']);
const SECRET_FILES = new Set(['keys.json', 'owner-auth.json', 'remote-cert.json', 'remote-devices.json', 'pairing.json']);
const EXCLUDED_FILE_RULES = [
  [/\.(lock|lck|pid|swp)$|^lock$/i, 'lock file'],
  [/\.log$|\.log\.|^.*\.transcript\.txt$/i, 'log file'],
  [/\.(tmp|temp|part|crdownload)$|^~\$/i, 'temp file'],
  [/\.(gguf|ggml|safetensors|onnx)$/i, 'model file'],
  [/\.(corrupt|damaged|before)-|\.before-|\.bak$/i, 'backup or damaged copy'],
  [/^(thumbs\.db|desktop\.ini)$/i, 'system file'],
];
/** Why a file or folder name is not imported, or null. */
function excludeReason(name, isDir) {
  if (isDir) return EXCLUDED_DIR_NAMES.has(name.toLowerCase()) ? 'machine folder (cache, temp, live or stage)' : null;
  if (SECRET_FILES.has(name.toLowerCase())) return 'secret';
  for (const [re, why] of EXCLUDED_FILE_RULES) if (re.test(name)) return why;
  return null;
}

// Portable preferences only (an allowlist): what the user chose, not this PC's paths, hardware tuning, ports, keys or tokens.
const PORTABLE_SETTINGS = [
  'defaultMode', 'defaultRounds', 'claudeAccess', 'timeoutMin', 'useBrain', 'notifyWhenDone', 'autoTitles', 'suggestNext',
  'quickAsk', 'quickKey', 'quickMode', 'keepInTray', 'trayHintShown', 'claudeModel', 'agyModel', 'chatgptModel', 'grokModel',
  'chatgptVia', 'grokVia', 'chatgptEffort', 'enabledModels', 'modelsChosen', 'collabParticipants',
  'failover', 'claudeDailyBudget', 'geminiDailyBudget', 'chatgptDailyBudget', 'grokDailyBudget', 'capacityCooldownMin',
  'limitWarnings', 'limitWarnPct', 'handoffAt', 'compactChars', 'claudeFullAccess', 'geminiFullAccess', 'chatgptFullAccess', 'grokFullAccess',
  'localTools', 'localSelfCheck', 'localReflect', 'localReflectEvery', 'localAutoContinue', 'localMaxContinues', 'showTokenStats', 'uncensoredOnly', 'hfSort',
  'memoryCrossing', 'memoryView', 'memoryRecallK', 'memoryRecallPasses', 'memoryRecallBytes', 'memoryWeightKeyword', 'memoryWeightVector',
  'memoryWeightStrength', 'memoryHalfLifeDays', 'memoryFollowLinks', 'memoryLoop', 'memoryLoopEvery', 'memoryDistill', 'memoryGit', 'memoryCap',
  'memoryMobius', 'memoryFoldChars', 'memoryHelix', 'memoryHelixEpisodesK', 'memoryHelixCap', 'memoryHelixConsolidate', 'chatDeleteToMemory',
  'chatFolders', 'chatFilter', 'contextBudget', 'contextBudgetBig', 'contextBudgetTokens', 'compactRatio', 'compactKeep', 'recapChars', 'selfCheckSteps',
  'evolve', 'evolveEvery', 'evolveTrial', 'evolveEvalGate', 'evolveEvalN', 'evolveCode', 'evolveAutonomous', 'evolveReviewMin', 'evolveIdleMin',
  'evolveCodePerDay', 'evolveCountSelf', 'evolveTeachers', 'evolveTeachersHours', 'notifyLevel', 'notifyQuietStart', 'notifyQuietEnd',
  'notifyMaxPerHour', 'notifyDigestMin', 'curiosityAuto', 'experimentThreshold', 'releaseChannel', 'identityMaturityDays', 'galaxyMode', 'galaxyGrow',
  'galaxyGrowEvery', 'galaxyPinMax', 'galaxyHalfLifeDays', 'nameMinDays', 'nameMinReplies', 'duoMode', 'duoRounds', 'objectivesAuto', 'objectivesModelStart',
  'evaluatorDaily', 'cognitionCycle', 'liveUi', 'localStallSec',
];
// Belt and braces: even an allowlisted key is dropped if its name looks like a secret, a path or an engine/hardware setting.
const NEVER_SETTING = /token$|secret|password|apikey|path$|dir$|^remote|^selfUpdate|^duetSource|^llama|^polystrata|^helper|^hf(?!Sort)|^local(Url|Model|Kind|Ctx|Batch|Ubatch|Threads|Mlock|Gpu)|^backup|^autoBackup|^lastAutoBackup|^zoom|^projectDir|port$/i;
const ALLOW_DESPITE = new Set(['chatFolders']);
function portableSettings(src) {
  const out = {};
  if (!src || typeof src !== 'object' || Array.isArray(src)) return out;
  for (const k of PORTABLE_SETTINGS) {
    if (!(k in src)) continue;
    if (NEVER_SETTING.test(k) && !ALLOW_DESPITE.has(k)) continue;
    out[k] = src[k];
  }
  return out;
}

// ---- small helpers ----------------------------------------------------------------------------------------------
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'ETXTBSY', 'EAGAIN']);
const posix = (rel) => rel.split(path.sep).join('/');
const stripBom = (s) => s.replace(/^\uFEFF/, '');
const stamp = (d = new Date()) => d.toISOString().replace(/[:.]/g, '-');
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

const active = new Map();   // dest -> progress of a running import
function progressOf(dest) { return active.get(path.resolve(dest)) || null; }

function readMarker(dest) {
  try { return JSON.parse(stripBom(fs.readFileSync(path.join(dest, MARKER), 'utf8'))); } catch { return null; }
}
function writeMarker(dest, marker, deps) {
  const file = path.join(dest, MARKER);
  fs.mkdirSync(dest, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

/** True when the destination already holds user content (settings alone do not count: Duet writes those on every start). */
function hasUserData(dest) {
  const readJson = (f) => { try { return JSON.parse(stripBom(fs.readFileSync(f, 'utf8'))); } catch { return null; } };
  const chats = readJson(path.join(dest, 'chats.json'));
  if (Array.isArray(chats) && chats.length) return true;
  const nonEmptyDir = (d) => { try { return fs.readdirSync(path.join(dest, d)).length > 0; } catch { return false; } };
  if (nonEmptyDir(path.join('brain', 'memories')) || nonEmptyDir('artifacts') || nonEmptyDir(path.join('workspace', 'attachments'))) return true;
  for (const f of ['usage.jsonl', 'prompts.json']) { try { if (fs.statSync(path.join(dest, f)).size > 2) return true; } catch { /* none */ } }
  return false;
}

/** Walks the source by names only (nothing is opened). Returns { entries, excluded } with excluded: { reason: count }. */
async function walkSource(source, deps, only) {
  const entries = [];
  const excluded = {};
  const excludedItems = [];   // { rel, reason }: named, so the user can see what was left out
  const note = (why, rel) => { excluded[why] = (excluded[why] || 0) + 1; if (rel && excludedItems.length < 500) excludedItems.push({ rel, reason: why }); };
  const take = (rel, abs, size) => { if (!only || only.has(rel)) entries.push({ rel, abs, size }); };
  const walk = async (absDir, relDir) => {
    let items;
    try { items = await deps.readdir(absDir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of items) {
      const rel = relDir ? relDir + '/' + d.name : d.name;
      const abs = path.join(absDir, d.name);
      if (d.isSymbolicLink()) { note('link', rel); continue; }
      if (d.isDirectory()) { const why = excludeReason(d.name, true); if (why) note(why, rel + '/'); else await walk(abs, rel); continue; }
      if (!d.isFile()) continue;
      const why = excludeReason(d.name, false);
      if (why) { note(why, rel); continue; }
      take(rel, abs);
    }
  };
  for (const f of ROOT_FILES) {
    try { const s = await deps.stat(path.join(source, f)); if (s.isFile()) take(f, path.join(source, f), s.size); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  for (const d of ROOT_DIRS) await walk(path.join(source, d), d);
  return { entries, excluded, excludedItems };
}

/** Reads a source file once into memory, retrying when it is busy or changing. Never holds it open any longer than the read. */
async function readStable(deps, abs, { attempts, retryDelayMs, maxFileBytes }) {
  let reason = 'could not be read', code = 'EREAD';
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(retryDelayMs * i);
    try {
      const before = await deps.stat(abs);
      if (before.size > maxFileBytes) return { ok: false, code: 'TOO_LARGE', reason: `too large to import safely (${Math.round(before.size / 2 ** 20)} MB)` };
      const buf = await deps.readFile(abs);
      const after = await deps.stat(abs);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || buf.length !== before.size) {
        reason = 'was changing while it was being read (the original Duet may be writing it)'; code = 'CHANGING';
        continue;
      }
      return { ok: true, buf, sha: sha256(buf) };
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, vanished: true, code: 'ENOENT', reason: 'is no longer in the original Duet' };
      if (RETRYABLE.has(e.code)) { reason = `is in use by another program (${e.code})`; code = e.code; continue; }
      return { ok: false, code: e.code || 'EREAD', reason: `could not be read (${e.code || e.message})` };
    }
  }
  return { ok: false, code, reason };
}

/** chats.json merge by id: ours plus the original's missing chats; same id keeps the one with more turns (ties keep ours). */
function mergeChats(ours, theirs) {
  const out = ours.slice();
  const index = new Map();
  out.forEach((c, i) => { if (c && c.id != null) index.set(c.id, i); });
  const turns = (c) => (Array.isArray(c?.turns) ? c.turns.length : 0);
  const seen = new Set(out.filter((c) => !(c && c.id != null)).map((c) => JSON.stringify(c)));
  let added = 0, replaced = 0;
  for (const c of theirs) {
    if (c && c.id != null) {
      if (!index.has(c.id)) { index.set(c.id, out.push(c) - 1); added++; }
      else if (turns(c) > turns(out[index.get(c.id)])) { out[index.get(c.id)] = c; replaced++; }
    } else if (!seen.has(JSON.stringify(c))) { seen.add(JSON.stringify(c)); out.push(c); added++; }
  }
  return { chats: out, added, replaced };
}

function countsFor(files) {
  const c = { files: files.length, bytes: 0, memories: 0, agents: 0, skills: 0, artifacts: 0, attachments: 0, workspaceFiles: 0 };
  const skills = new Set(), arts = new Set();
  for (const f of files) {
    c.bytes += f.bytes;
    const p = f.rel.split('/');
    if (f.rel.startsWith('brain/memories/') && f.rel.endsWith('.md')) c.memories++;
    else if (f.rel.startsWith('brain/agents/') && f.rel.endsWith('.json')) c.agents++;
    else if (f.rel.startsWith('brain/skills/') && p.length > 3) skills.add(p[2]);
    else if (f.rel.startsWith('artifacts/') && p.length > 2) arts.add(p[1]);
    else if (f.rel.startsWith('workspace/attachments/')) c.attachments++;
    else if (f.rel.startsWith('workspace/')) c.workspaceFiles++;
  }
  c.skills = skills.size; c.artifacts = arts.size;
  return c;
}

const DEFAULT_OPTS = { attempts: 3, retryDelayMs: 150, maxFileBytes: 256 * 2 ** 20 };

/**
 * Runs one import. opts: { source, dest, mode: 'first'|'merge', only?: string[] (retry just these files), onProgress?,
 * fs? (test hooks over fs.promises), attempts, retryDelayMs, maxFileBytes, now? }. Never throws: failures come back as
 * { ok:false, status:'failed', error }. The source is only ever read.
 */
async function runImport(opts) {
  const { source, dest } = opts;
  const mode = opts.mode === 'merge' ? 'merge' : 'first';
  const cfg = { ...DEFAULT_OPTS, ...Object.fromEntries(['attempts', 'retryDelayMs', 'maxFileBytes'].filter((k) => opts[k] != null).map((k) => [k, opts[k]])) };
  const deps = { ...fs.promises, ...(opts.fs || {}) };
  const key = path.resolve(dest);
  const startedAt = (opts.now ? opts.now() : new Date()).toISOString();
  const prev = readMarker(dest);
  const only = opts.only ? new Set(opts.only) : null;
  const result = { ok: false, status: 'failed', mode, at: startedAt, source, dest, only: only ? [...only] : null, counts: null, skipped: [], conflicts: [], excluded: {}, merged: null, backup: null, hashes: null, changed: false, error: null };
  const emit = (p) => { const s = { phase: p.phase, done: p.done ?? 0, total: p.total ?? 0, current: p.current || '' }; active.set(key, s); try { opts.onProgress?.(s); } catch { /* a listener must not break the import */ } };
  if (active.has(key)) { result.error = 'An import is already running.'; return result; }
  if (same(source, dest)) { result.status = 'nothing-to-import'; result.ok = true; result.note = 'The original Duet and this Duet use the same data folder.'; return result; }
  emit({ phase: 'scanning' });
  const staging = path.join(dest, '.import-staging-' + stamp());
  try {
    let srcStat = null;
    try { srcStat = await deps.stat(source); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    if (!srcStat || !srcStat.isDirectory()) {
      result.ok = true; result.status = 'nothing-to-import'; result.note = 'The original Duet\'s data folder was not found.';
      return result;
    }
    const { entries, excluded, excludedItems } = await walkSource(source, deps, only);
    result.excluded = excluded;
    result.excludedItems = excludedItems;
    await deps.mkdir(staging, { recursive: true });
    const staged = [];      // { rel, bytes, sourceSha, sha }
    const skipped = [];     // { rel, reason, code }
    const conflicts = [];
    const vanished = [];
    const unchanged = [];
    const attempted = new Set(entries.map((e) => e.rel));
    if (only) for (const r of only) attempted.add(r);
    let done = 0;
    const readDest = async (rel) => { try { return await deps.readFile(path.join(dest, rel)); } catch { return null; } };
    const stage = async (rel, buf, sourceSha) => {
      const target = path.join(staging, 'files', rel);
      await deps.mkdir(path.dirname(target), { recursive: true });
      await deps.writeFile(target, buf);
      const back = await deps.readFile(target);
      const sha = sha256(buf);
      if (sha256(back) !== sha) throw new Error('The copy of ' + rel + ' does not match what was read (hash mismatch); nothing was imported.');
      staged.push({ rel, bytes: buf.length, sourceSha, sha });
    };
    const skip = (rel, reason, code) => skipped.push({ rel, reason, code, at: startedAt });
    for (const e of entries) {
      emit({ phase: 'copying', done: done++, total: entries.length, current: e.rel });
      const r = await readStable(deps, e.abs, cfg);
      if (!r.ok) { if (r.vanished) vanished.push(e.rel); else skip(e.rel, r.reason, r.code); continue; }
      let parsed;
      if (/\.json$/i.test(e.rel)) {
        try { parsed = JSON.parse(stripBom(r.buf.toString('utf8'))); } catch (err) { skip(e.rel, 'is not valid JSON (' + err.message + ')', 'BAD_JSON'); continue; }
      }
      if (e.rel === 'chats.json') {
        if (!Array.isArray(parsed)) { skip(e.rel, 'is valid JSON but not a list of chats', 'BAD_SHAPE'); continue; }
        let ours = [];
        const cur = await readDest('chats.json');
        if (cur) { try { const j = JSON.parse(stripBom(cur.toString('utf8'))); if (Array.isArray(j)) ours = j; } catch { /* damaged: replaced, and the old file is backed up */ } }
        const m = mergeChats(ours, parsed);
        result.merged = { chatsAdded: m.added, chatsUpdated: m.replaced, chatsInOriginal: parsed.length };
        const out = Buffer.from(JSON.stringify(m.chats, null, 1), 'utf8');
        if (cur && sha256(cur) === sha256(out)) { unchanged.push(e.rel); continue; }
        await stage(e.rel, out, r.sha);
        continue;
      }
      if (e.rel === 'settings.json') {
        if (!isObj(parsed)) { skip(e.rel, 'is valid JSON but not a settings object', 'BAD_SHAPE'); continue; }
        let ours = {};
        const cur = await readDest('settings.json');
        if (cur) { try { const j = JSON.parse(stripBom(cur.toString('utf8'))); if (isObj(j)) ours = j; } catch { /* replaced; backed up */ } }
        const out = Buffer.from(JSON.stringify({ ...ours, ...portableSettings(parsed) }, null, 2), 'utf8');
        if (cur && sha256(cur) === sha256(out)) { unchanged.push(e.rel); continue; }
        await stage(e.rel, out, r.sha);
        continue;
      }
      const cur = await readDest(e.rel);
      if (cur) {
        if (sha256(cur) === r.sha) { unchanged.push(e.rel); continue; }
        if (mode === 'merge') { conflicts.push({ rel: e.rel, kept: 'yours', reason: 'already exists here with different content' }); continue; }
      }
      await stage(e.rel, r.buf, r.sha);
    }
    // A retry that no longer finds a file in the original drops it from the list (and says so).
    if (only) for (const r of only) if (!entries.some((e) => e.rel === r)) vanished.push(r);

    // ---- commit with an undo journal ----
    emit({ phase: 'committing', done: 0, total: staged.length });
    const backupDir = path.join(dest, 'import-backups', stamp());
    const journal = [];
    const madeDirs = [];
    try {
      let n = 0;
      for (const f of staged) {
        const target = path.join(dest, f.rel);
        const made = await deps.mkdir(path.dirname(target), { recursive: true });
        if (made) madeDirs.push(made);
        let exists = false;
        try { await deps.stat(target); exists = true; } catch { /* new file */ }
        if (exists) {
          const keep = path.join(backupDir, f.rel);
          const madeKeep = await deps.mkdir(path.dirname(keep), { recursive: true });
          if (madeKeep) madeDirs.push(madeKeep);
          await deps.rename(target, keep);
          journal.push({ target, keep });
        }
        await deps.rename(path.join(staging, 'files', f.rel), target);
        journal.push({ target, created: true });
        emit({ phase: 'committing', done: ++n, total: staged.length, current: f.rel });
      }
    } catch (err) {
      for (const j of journal.reverse()) {
        try { if (j.created) await fs.promises.rm(j.target, { force: true }); else await fs.promises.rename(j.keep, j.target); } catch { /* best effort: the backup copy still exists */ }
      }
      // Folders this run created are empty again now: remove them so the destination is exactly as it was.
      for (const d of madeDirs.reverse()) { try { await fs.promises.rm(d, { recursive: true, force: true }); } catch { /* harmless empty folder */ } }
      throw new Error('Could not put the imported files in place (' + (err.message || err) + '); everything was rolled back.');
    }
    if (journal.some((j) => !j.created)) result.backup = backupDir;

    // ---- report ----
    const manifestLines = staged.map((f) => f.rel + '\t' + f.sha).sort();
    result.hashes = { algorithm: 'sha256', files: staged.length, digest: sha256(Buffer.from(manifestLines.join('\n'))) };
    result.counts = { ...countsFor(staged), chatsAdded: result.merged?.chatsAdded || 0, unchanged: unchanged.length };
    result.conflicts = conflicts;
    result.vanished = vanished;
    result.changed = staged.length > 0;
    // Skipped files stay listed until a retry resolves them. A full run rescans everything; a retry only touches what it retried.
    const kept = only && prev?.skipped ? prev.skipped.filter((s) => !attempted.has(s.rel)) : [];
    result.skipped = [...kept, ...skipped];
    result.ok = true;
    result.status = result.skipped.length ? 'partial' : 'imported';
    try {
      const mf = path.join(dest, MANIFEST);
      let old = {};
      if (only) { try { old = JSON.parse(fs.readFileSync(mf, 'utf8')).files || {}; } catch { /* none */ } }
      const files = { ...old };
      for (const f of staged) files[f.rel] = { sourceSha256: f.sourceSha, sha256: f.sha, bytes: f.bytes };
      fs.writeFileSync(mf, JSON.stringify({ version: VERSION, at: startedAt, source, files }, null, 1), 'utf8');
    } catch { /* the marker below still carries the digest */ }
    return result;
  } catch (err) {
    result.ok = false; result.status = 'failed'; result.error = String(err && err.message || err);
    result.changed = false;
    if (only && prev?.skipped) result.skipped = prev.skipped;
    return result;
  } finally {
    try { await fs.promises.rm(staging, { recursive: true, force: true }); } catch { /* leftovers are swept on the next run */ }
    active.delete(key);
    try {
      let marker = { ...result, version: VERSION, finishedAt: new Date().toISOString(), noticeSeen: false };
      // A re-import that failed or found nothing must not erase the earlier result (or its skipped-file list).
      if (mode === 'merge' && prev && prev.status !== 'failed' && (!result.ok || result.status === 'nothing-to-import')) {
        marker = { ...prev, lastAttempt: { at: startedAt, status: result.status, error: result.error, note: result.note || null } };
      }
      writeMarker(dest, marker);
    } catch { /* the destination is not writable: the result is still returned */ }
    sweepStaging(dest);
  }
}

/** Removes staging folders left by a crashed run (only our own pattern). */
function sweepStaging(dest) {
  try { for (const n of fs.readdirSync(dest)) if (/^\.import-staging-/.test(n)) fs.rmSync(path.join(dest, n), { recursive: true, force: true }); } catch { /* none */ }
}

/**
 * Start-up hook. Runs once: when there is no marker (or the last attempt failed), the original exists and our data folder
 * holds no user data. Returns the result, or null when nothing needed doing.
 */
async function firstRun(opts) {
  const { source, dest } = opts;
  if (same(source, dest)) return null;
  const marker = readMarker(dest);
  if (marker && marker.status !== 'failed') return null;
  sweepStaging(dest);
  let srcOk = false;
  try { srcOk = fs.statSync(source).isDirectory(); } catch { /* missing */ }
  const base = { ok: true, mode: 'first', at: new Date().toISOString(), source, dest, counts: null, skipped: [], conflicts: [], excluded: {}, backup: null, hashes: null, changed: false, error: null, version: VERSION, noticeSeen: false };
  if (!srcOk) {
    const r = { ...base, status: 'nothing-to-import', note: 'The original Duet\'s data folder was not found.' };
    try { writeMarker(dest, r); } catch { /* read-only destination */ }
    return r;
  }
  if (hasUserData(dest)) {
    const r = { ...base, status: 'skipped-existing-data', note: 'This Duet already has chats or memories, so nothing was imported automatically. Use Re-import in Settings to merge the original\'s data.' };
    try { writeMarker(dest, r); } catch { /* read-only destination */ }
    return r;
  }
  return runImport({ ...opts, mode: 'first', only: null });
}

/** Re-import: merge (never destroys what is here; see the rule at the top). */
const reimport = (opts) => runImport({ ...opts, mode: 'merge', only: null });

/** Retries only the files that were skipped (all of them, or the named subset). */
async function retrySkipped(opts) {
  const marker = readMarker(opts.dest);
  const list = (marker?.skipped || []).map((s) => s.rel);
  const want = opts.files ? opts.files.filter((f) => list.includes(f)) : list;
  if (!want.length) return { ok: true, status: marker?.status || 'imported', changed: false, skipped: marker?.skipped || [], note: 'Nothing is waiting to be retried.' };
  return runImport({ ...opts, mode: 'merge', only: want });
}

/** What the Settings panel shows. */
function status(dest, source) {
  const marker = readMarker(dest);
  let sourceFound = false;
  try { sourceFound = !!source && fs.statSync(source).isDirectory() && !same(source, dest); } catch { /* none */ }
  return { running: progressOf(dest), marker, sourceFound, source: source || null };
}

/** Marks the "imported / some files skipped" notice as seen so it is not shown again (the skipped list itself stays). */
function acknowledge(dest) {
  const m = readMarker(dest);
  if (!m) return false;
  m.noticeSeen = true;
  try { writeMarker(dest, m); return true; } catch { return false; }
}

/** Argument checks for the IPC handlers: the renderer may pass nothing (or an empty object) and, for retry, a list of skipped names. */
function checkRunArgs(args) {
  if (args === undefined || args === null) return {};
  if (!isObj(args) || Object.keys(args).length) throw new Error('import:run takes no arguments.');
  return {};
}
function checkRetryArgs(args, skipped) {
  if (args === undefined || args === null) return null;
  if (!isObj(args) || Object.keys(args).some((k) => k !== 'files')) throw new Error('import:retrySkipped accepts only { files }.');
  if (args.files === undefined) return null;
  if (!Array.isArray(args.files) || args.files.length > 5000 || args.files.some((f) => typeof f !== 'string' || f.length > 500)) throw new Error('files must be a list of skipped file names.');
  const known = new Set((skipped || []).map((s) => s.rel));
  for (const f of args.files) if (!known.has(f)) throw new Error('Not a skipped file: ' + f);
  return args.files;
}

module.exports = { runImport, firstRun, reimport, retrySkipped, status, acknowledge, hasUserData, readMarker, portableSettings, excludeReason, mergeChats, checkRunArgs, checkRetryArgs, PORTABLE_SETTINGS, MARKER, MANIFEST, sha256 };
