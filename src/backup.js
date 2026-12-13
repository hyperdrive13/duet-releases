// Back up and restore everything that is yours in Duet: chats, settings, the brain (memories, agents, skills, the local
// model's identity and questions), artifacts with their saved data, attachments, and usage history. One .duetbackup file
// (a zip with a duet-backup.json manifest). Caches and files Duet regenerates are left out.
// Restoring first saves a safety backup of the current data, keeps this PC's own settings (CLI paths, local model and
// hardware, project folder, text size), then restarts Duet.
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const sha256 = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');

const FORMAT = 1;
const EXT = '.duetbackup';
// What goes in, relative to Duet's data folder.
const FILES = ['chats.json', 'settings.json', 'usage.jsonl', 'prompts.json'];
const DIRS = ['brain', 'artifacts', path.join('workspace', 'attachments')];
// Settings that belong to this PC, not to the backup. (API keys in keys.json never go in: Windows ties them to this PC.)
const MACHINE_SETTINGS = ['claudePath', 'agyPath', 'codexPath', 'grokPath', 'projectDir', 'localKind', 'localUrl', 'localModel', 'strataPath', 'localGpuLayers', 'localThreads', 'localMlock', 'localBatch', 'localCtx', 'zoom', 'backupDir', 'autoBackup', 'lastAutoBackup', 'hfToken', 'hfTokenSealed'];
// Secrets kept in settings.json never go into a backup file (the restore keeps this PC's own values, above).
const SECRET_SETTINGS = ['hfToken', 'hfTokenSealed'];
const SECRET_KEY = /(token|secret|password|api_?key)$/i;
function scrubSettings(buf) {
  let j; try { j = JSON.parse(buf.toString('utf8')); } catch { return buf; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return buf;
  for (const k of Object.keys(j)) if (SECRET_SETTINGS.includes(k) || (SECRET_KEY.test(k) && typeof j[k] === 'string')) delete j[k];
  return Buffer.from(JSON.stringify(j, null, 2));
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}
function walk(dir, base, out) {
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) walk(full, base, out);
    else if (d.isFile()) out.push(path.relative(base, full));
  }
  return out;
}
const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };

/** What a data folder holds (for the manifest and the restore summary). */
function countsOf(dataDir) {
  const chats = readJson(path.join(dataDir, 'chats.json'), []);
  const count = (d, filter = () => true) => { try { return fs.readdirSync(path.join(dataDir, d)).filter(filter).length; } catch { return 0; } };
  return {
    chats: Array.isArray(chats) ? chats.length : 0,
    messages: Array.isArray(chats) ? chats.reduce((n, c) => n + (c.turns?.length || 0), 0) : 0,
    memories: count(path.join('brain', 'memories'), (f) => f.endsWith('.md')),
    agents: count(path.join('brain', 'agents'), (f) => f.endsWith('.json')),
    skills: count(path.join('brain', 'skills')),
    artifacts: count('artifacts'),
    attachments: walk(path.join(dataDir, 'workspace', 'attachments'), dataDir, []).length,
  };
}

/** Writes a backup file. Returns { file, bytes, counts }. */
function createBackup(dataDir, outFile, { version, flush } = {}) {
  flush?.();
  const zip = new AdmZip();
  const files = [...FILES.filter((f) => fs.existsSync(path.join(dataDir, f))), ...DIRS.flatMap((d) => walk(path.join(dataDir, d), dataDir, []))];
  // Each file is read once: the same bytes are archived and hashed, so the manifest describes exactly what is inside.
  const hashes = {};
  for (const rel of files) {
    let buf = fs.readFileSync(path.join(dataDir, rel));
    if (rel === 'settings.json') buf = scrubSettings(buf);
    const name = rel.split(path.sep).join('/');
    zip.addFile(name, buf);
    hashes[name] = sha256(buf);
  }
  const counts = countsOf(dataDir);
  const manifest = { app: 'Duet', format: FORMAT, version, createdAt: new Date().toISOString(), computer: os.hostname(), counts, files: files.length, hashes };
  zip.addFile('duet-backup.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = outFile + '.part';
  zip.writeZip(tmp);
  fs.renameSync(tmp, outFile);
  return { file: outFile, bytes: fs.statSync(outFile).size, counts, manifest };
}

/** Reads a backup's manifest without changing anything. */
function inspectBackup(file) {
  let zip;
  try { zip = new AdmZip(file); } catch { throw new Error("That file isn't a Duet backup (it can't be opened as one)."); }
  const entry = zip.getEntry('duet-backup.json');
  if (!entry) throw new Error("That file isn't a Duet backup (it has no duet-backup.json).");
  const m = JSON.parse(entry.getData().toString('utf8'));
  if (m.app !== 'Duet') throw new Error("That file isn't a Duet backup.");
  if (m.format > FORMAT) throw new Error('This backup was made by a newer Duet. Update Duet, then restore it.');
  return m;
}

/**
 * Checks every file against the SHA-256 the manifest recorded. Returns { ok, checked, bad, missing, unverified }.
 * Backups made before hashes were recorded are accepted as unverified.
 */
function verifyBackup(file) {
  const manifest = inspectBackup(file);
  if (!manifest.hashes) return { ok: true, unverified: true, checked: 0, bad: [], missing: [] };
  const zip = new AdmZip(file);
  const bad = [], missing = [];
  let checked = 0;
  for (const [rel, h] of Object.entries(manifest.hashes)) {
    const e = zip.getEntry(rel);
    if (!e) { missing.push(rel); continue; }
    checked++;
    if (sha256(e.getData()) !== h) bad.push(rel);
  }
  return { ok: !bad.length && !missing.length, checked, bad, missing, unverified: false };
}

/** Restores a backup over dataDir. The caller restarts Duet afterwards. */
function restoreBackup(dataDir, file, { safetyDir, version, flush, currentSettings }) {
  const manifest = inspectBackup(file);
  const check = verifyBackup(file);
  if (!check.ok) throw new Error(`This backup is damaged and cannot be verified (${[...check.bad.map((f) => `changed: ${f}`), ...check.missing.map((f) => `missing: ${f}`)].slice(0, 5).join(', ')}); nothing was changed.`);
  const zip = new AdmZip(file);
  // Every entry must stay inside the data folder and be one of the things a backup holds.
  const allowed = (rel) => FILES.includes(rel) || DIRS.some((d) => rel.startsWith(d.split(path.sep).join('/') + '/'));
  const entries = zip.getEntries().filter((e) => !e.isDirectory && e.entryName !== 'duet-backup.json');
  for (const e of entries) {
    const rel = e.entryName.replace(/\\/g, '/');
    const target = path.resolve(dataDir, rel);
    if (!target.startsWith(path.resolve(dataDir) + path.sep) || !allowed(rel)) throw new Error(`This backup contains an unexpected file (${rel}); nothing was changed.`);
  }
  // Safety net: the current data, saved before anything is replaced.
  const safety = createBackup(dataDir, path.join(safetyDir, `Duet before restore ${stamp()}${EXT}`), { version, flush });
  for (const d of DIRS) fs.rmSync(path.join(dataDir, d), { recursive: true, force: true });
  for (const f of FILES) fs.rmSync(path.join(dataDir, f), { force: true });
  for (const e of entries) {
    const target = path.resolve(dataDir, e.entryName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.getData());
  }
  // Keep this PC's own settings.
  const settingsFile = path.join(dataDir, 'settings.json');
  const restored = readJson(settingsFile, {});
  for (const k of MACHINE_SETTINGS) if (currentSettings && k in currentSettings) restored[k] = currentSettings[k];
  fs.writeFileSync(settingsFile, JSON.stringify(restored, null, 2));
  // Read every restored file back and compare it with the manifest (settings.json is rewritten above on purpose).
  let verified = 0;
  const mismatched = [];
  for (const [rel, h] of Object.entries(manifest.hashes || {})) {
    if (rel === 'settings.json') { verified++; continue; }
    try { if (sha256(fs.readFileSync(path.join(dataDir, rel))) === h) verified++; else mismatched.push(rel); } catch { mismatched.push(rel); }
  }
  return { manifest, safety: safety.file, verified, mismatched, unverified: !manifest.hashes };
}

/** Daily automatic backup into a folder, keeping the newest `keep` files. */
function autoBackup(dataDir, dir, { version, flush, keep = 7 }) {
  const out = createBackup(dataDir, path.join(dir, `Duet ${stamp()}${EXT}`), { version, flush });
  const mine = fs.readdirSync(dir).filter((f) => /^Duet \d{4}-\d{2}-\d{2}_\d{4}\.duetbackup$/.test(f)).sort();
  for (const f of mine.slice(0, Math.max(0, mine.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
  return out;
}

module.exports = { createBackup, inspectBackup, verifyBackup, restoreBackup, autoBackup, countsOf, stamp, EXT };
