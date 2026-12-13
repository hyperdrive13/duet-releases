// First-run import from the original Duet (copy-only, verified, all-or-nothing). Run: node test/duetimporttest.js
// Everything happens in temp folders; the real %APPDATA%\Duet is never touched.
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const imp = require(S + 'duetimport.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duetimport-'));
let n = 0;
const fresh = () => { const d = path.join(root, 't' + (++n)); fs.mkdirSync(path.join(d, 'src'), { recursive: true }); fs.mkdirSync(path.join(d, 'dst'), { recursive: true }); return { src: path.join(d, 'src'), dst: path.join(d, 'dst') }; };
const wr = (dir, rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
const rd = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const has = (dir, rel) => fs.existsSync(path.join(dir, rel));
/** Every file under dir with its bytes hash and mtime; "except" skips our own bookkeeping files. */
function tree(dir, except = []) {
  const out = [];
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; const f = path.join(d, e.name); if (e.isDirectory()) { out.push(r + '/'); walk(f, r); } else if (!except.includes(r)) out.push(r + ' ' + sha(fs.readFileSync(f)) + ' ' + fs.statSync(f).mtimeMs); } };
  walk(dir, '');
  return out.sort().join('\n');
}
const BOOK = ['import.json', 'import-manifest.json'];
const chat = (id, turns = 1) => ({ id, title: 'chat ' + id, turns: Array.from({ length: turns }, (_, i) => ({ q: 'q' + i })) });

/** A realistic original Duet data folder. */
function makeSource(src) {
  wr(src, 'chats.json', JSON.stringify([chat('c1', 2), chat('c2', 1)]));
  wr(src, 'settings.json', JSON.stringify({ defaultMode: 'debate', notifyLevel: 'high', hfToken: 'hf_SECRET', claudePath: 'C:\\x\\claude.exe', projectDir: 'D:\\proj', localCtx: 65536, remoteEnabled: true, remotePort: 8766, selfUpdatePush: true, duetSourceDir: 'C:\\src', polystrataPort: 8080, chatFolders: [{ id: 'f1', name: 'Work', dir: 'D:\\work' }], enabledModels: ['claude', 'local'], modelsChosen: true }));
  wr(src, 'prompts.json', '[{"name":"p","text":"hello"}]');
  wr(src, 'usage.jsonl', '{"t":1}\n{"t":2}\n');
  wr(src, 'brain/memories/likes-tea.md', '---\nname: likes tea\n---\nThe user likes tea.');
  wr(src, 'brain/memories/dog.md', '---\nname: dog\n---\nHas a dog.');
  wr(src, 'brain/state.json', '{"strength":{"likes-tea":3}}');
  wr(src, 'brain/agents/a1.json', '{"name":"a1"}');
  wr(src, 'brain/skills/s1/SKILL.md', '---\nname: s1\n---\nbody');
  wr(src, 'brain/.git/HEAD', 'ref: refs/heads/master\n');
  wr(src, 'brain/.git/index.lock', 'LOCKED');
  wr(src, 'artifacts/art1/index.html', '<p>a</p>');
  wr(src, 'workspace/attachments/c1/photo.txt', 'pixels');
  wr(src, 'workspace/notes.md', 'project notes');
  wr(src, 'workspace/node_modules/x/index.js', 'junk');
  // never imported
  wr(src, 'keys.json', '{"anthropic":"enc:SECRET"}');
  wr(src, 'models/big.gguf', 'GGUFxxxx');
  wr(src, 'workspace/model.gguf', 'GGUFyyyy');
  wr(src, 'llama-server.log', 'log');
  wr(src, 'brain/server.log', 'log');
  wr(src, 'workspace/.lock', 'lock');
  wr(src, 'workspace/scratch.tmp', 'tmp');
  wr(src, 'live/current.json', '{}');
  wr(src, 'Cache/data_0', 'cache');
  wr(src, 'governance/governance.json', '{"owner":"x"}');
  wr(src, 'settings.json.before-install', '{}');
  wr(src, 'chats-backup-2026/chats.json', '[]');
  wr(src, 'remote/remote-cert.json', '{"key":"PRIVATE"}');
}
const fast = { retryDelayMs: 0 };
/** Wraps fs.promises so tests can record and intercept calls. */
const hooked = (over) => ({ ...fs.promises, ...over });

(async () => {
  // ---- missing source ----
  {
    const { dst } = fresh();
    const missing = path.join(root, 'nope');
    const r = await imp.firstRun({ source: missing, dest: dst, ...fast });
    ok(r && r.ok && r.status === 'nothing-to-import', 'missing source: marked "nothing to import", no error');
    ok(imp.readMarker(dst).status === 'nothing-to-import', 'missing source: import.json written');
    ok(await imp.firstRun({ source: missing, dest: dst, ...fast }) === null, 'missing source: the marker stops it from running again');
    const r2 = await imp.runImport({ source: missing, dest: dst, mode: 'merge', ...fast });
    ok(r2.ok && r2.status === 'nothing-to-import', 'missing source: a manual re-import also ends cleanly');
    const same = await imp.runImport({ source: dst, dest: dst, ...fast });
    ok(same.ok && same.status === 'nothing-to-import', 'source and destination being the same folder imports nothing');
  }

  // ---- happy path, hashes, copy-only ----
  const happy = fresh(); makeSource(happy.src);
  wr(happy.dst, 'settings.json', JSON.stringify({ moddedMigrated: 1, localCtx: 8192, zoom: 1.2, autoUpdate: false }));
  const before = tree(happy.src);
  const ops = [];
  const record = (name) => async (p, ...rest) => { ops.push([name, String(p)]); return fs.promises[name](p, ...rest); };
  const seen = hooked({ readFile: record('readFile'), stat: record('stat'), readdir: record('readdir'), writeFile: record('writeFile'), rename: record('rename'), rm: record('rm'), mkdir: record('mkdir'), unlink: record('unlink'), copyFile: record('copyFile') });
  const progress = [];
  const r = await imp.firstRun({ source: happy.src, dest: happy.dst, fs: seen, onProgress: (p) => progress.push(p.phase), ...fast });
  ok(r.ok && r.status === 'imported' && !r.skipped.length, 'happy path: imported, nothing skipped');
  ok(tree(happy.src) === before, 'copy-only: the source tree (bytes and mtimes) is identical before and after');
  const srcRoot = path.resolve(happy.src).toLowerCase();
  const touchesSrc = ops.filter(([, p]) => path.resolve(p).toLowerCase().startsWith(srcRoot));
  ok(touchesSrc.length > 0 && touchesSrc.every(([o]) => ['readFile', 'stat', 'readdir'].includes(o)), 'copy-only: the source is only read, listed or stat-ed (no write, rename, delete or copy)');
  ok(progress.includes('scanning') && progress.includes('copying') && progress.includes('committing'), 'progress is reported through scanning, copying and committing');
  for (const f of ['chats.json', 'prompts.json', 'usage.jsonl', 'brain/memories/likes-tea.md', 'brain/memories/dog.md', 'brain/state.json', 'brain/agents/a1.json', 'brain/skills/s1/SKILL.md', 'brain/.git/HEAD', 'artifacts/art1/index.html', 'workspace/attachments/c1/photo.txt', 'workspace/notes.md']) {
    if (f === 'chats.json') { ok(JSON.parse(rd(happy.dst, f)).length === 2, 'imported chats.json has both chats'); continue; }
    ok(has(happy.dst, f) && sha(fs.readFileSync(path.join(happy.dst, f))) === sha(fs.readFileSync(path.join(happy.src, f))), 'imported byte-identical: ' + f);
  }
  const marker = imp.readMarker(happy.dst);
  const manifest = JSON.parse(rd(happy.dst, 'import-manifest.json'));
  ok(marker.status === 'imported' && marker.source === happy.src && marker.at && marker.counts.memories === 2 && marker.counts.skills === 1 && marker.counts.agents === 1 && marker.counts.artifacts === 1 && marker.counts.attachments === 1, 'import.json records time, source and counts');
  ok(/^[0-9a-f]{64}$/.test(marker.hashes.digest) && marker.hashes.files === Object.keys(manifest.files).length, 'import.json has a hash digest and the manifest lists every file');
  ok(Object.entries(manifest.files).every(([rel, h]) => sha(fs.readFileSync(path.join(happy.dst, rel))) === h.sha256), 'every imported file re-hashes to the manifest value');
  ok(!fs.readdirSync(happy.dst).some((x) => x.startsWith('.import-staging')), 'the staging folder is removed afterwards');

  // ---- exclusions and portable settings ----
  for (const f of ['keys.json', 'models/big.gguf', 'workspace/model.gguf', 'llama-server.log', 'brain/server.log', 'workspace/.lock', 'workspace/scratch.tmp', 'brain/.git/index.lock', 'live/current.json', 'Cache/data_0', 'governance/governance.json', 'settings.json.before-install', 'chats-backup-2026/chats.json', 'remote/remote-cert.json', 'workspace/node_modules/x/index.js']) {
    ok(!has(happy.dst, f), 'not imported: ' + f);
  }
  const s = JSON.parse(rd(happy.dst, 'settings.json'));
  ok(s.defaultMode === 'debate' && s.notifyLevel === 'high' && s.modelsChosen === true && s.enabledModels.length === 2, 'portable preferences were imported');
  ok(s.chatFolders && s.chatFolders[0].name === 'Work', 'chat folders (projects) were imported');
  ok(!('hfToken' in s) && !('claudePath' in s) && !('projectDir' in s) && !('remoteEnabled' in s) && !('remotePort' in s) && !('selfUpdatePush' in s) && !('duetSourceDir' in s) && !('polystrataPort' in s), 'tokens, paths, remote*, selfUpdate* and ports are not imported');
  ok(s.localCtx === 8192 && s.zoom === 1.2 && s.moddedMigrated === 1, 'this PC\'s own settings are left as they were (machine settings are not overwritten)');
  ok(!/hf_SECRET|PRIVATE|SECRET/.test(JSON.stringify(imp.readMarker(happy.dst))), 'no secret value appears in import.json');
  ok(Object.keys(r.excluded).length >= 4 && r.excluded['model file'] >= 1 && (r.excluded['lock file'] >= 1) && (r.excluded['log file'] >= 1), 'excluded items are counted by reason');
  ok(imp.PORTABLE_SETTINGS.every((k) => !/token$|secret|path$|dir$|^remote|^selfUpdate|^llama|^polystrata|^helper/i.test(k) || k === 'chatFolders'), 'the portable-settings allowlist contains no token, path or machine key');
  { const all = Object.fromEntries(imp.PORTABLE_SETTINGS.map((k) => [k, 1])); ok(Object.keys(imp.portableSettings(all)).length === imp.PORTABLE_SETTINGS.length, 'the safety filter drops none of the intended portable settings'); }
  // Re-running right away changes nothing (idempotent)
  const again = await imp.reimport({ source: happy.src, dest: happy.dst, ...fast });
  ok(again.ok && !again.changed && !again.counts.files, 're-import of unchanged data copies nothing');
  ok(tree(happy.src) === before, 'copy-only: still identical after a re-import');

  // ---- corrupt source ----
  {
    const { src, dst } = fresh(); makeSource(src);
    wr(src, 'brain/state.json', '{"strength": {oops');
    wr(src, 'brain/agents/bad.json', '');
    const b4 = tree(src);
    const r = await imp.firstRun({ source: src, dest: dst, ...fast });
    ok(r.ok && r.status === 'partial', 'corrupt source: the import continues and ends "partial", never crashes');
    const rels = r.skipped.map((x) => x.rel).sort();
    ok(rels.join() === 'brain/agents/bad.json,brain/state.json' && r.skipped.every((x) => /not valid JSON/.test(x.reason) && x.code === 'BAD_JSON'), 'corrupt source: each bad file is listed with the reason');
    ok(has(dst, 'brain/memories/dog.md') && has(dst, 'chats.json') && !has(dst, 'brain/state.json'), 'corrupt source: everything else was imported, the bad file was not');
    ok(tree(src) === b4, 'corrupt source: the source is byte-identical afterwards');
    const m = imp.readMarker(dst);
    ok(m.status === 'partial' && m.skipped.length === 2 && m.skipped[0].reason, 'corrupt source: skipped files are persisted in import.json with reasons');
    const st = imp.status(dst, src);
    ok(st.marker.skipped.length === 2 && st.sourceFound, 'status() exposes the skipped list to the UI');
    // chats.json that is valid JSON but not a list
    const b = fresh(); makeSource(b.src); wr(b.src, 'chats.json', '{"not":"a list"}');
    const rb = await imp.firstRun({ source: b.src, dest: b.dst, ...fast });
    ok(rb.skipped.length === 1 && rb.skipped[0].rel === 'chats.json' && rb.skipped[0].code === 'BAD_SHAPE', 'a chats.json that is not a list is skipped with a reason');
    // retry after the source is repaired imports it and clears the list
    fs.writeFileSync(path.join(src, 'brain/state.json'), '{"fixed":true}');
    fs.writeFileSync(path.join(src, 'brain/agents/bad.json'), '{"name":"bad"}');
    const rr = await imp.retrySkipped({ source: src, dest: dst, ...fast });
    ok(rr.ok && rr.status === 'imported' && rr.skipped.length === 0 && rr.changed, 'retry: once the files are readable they are imported and the skipped list is empty');
    ok(rd(dst, 'brain/state.json') === '{"fixed":true}' && has(dst, 'brain/agents/bad.json'), 'retry: the repaired files are in place');
    ok(imp.readMarker(dst).skipped.length === 0 && imp.readMarker(dst).status === 'imported', 'retry: import.json no longer lists them');
    ok(has(dst, 'brain/memories/dog.md'), 'retry: earlier imported data is still there');
    const none = await imp.retrySkipped({ source: src, dest: dst, ...fast });
    ok(none.ok && !none.changed, 'retry with nothing skipped does nothing');
  }

  // ---- retry: still unreadable stays listed, subset validation ----
  {
    const { src, dst } = fresh(); makeSource(src);
    wr(src, 'brain/state.json', 'nope'); wr(src, 'brain/agents/x.json', 'nope');
    await imp.firstRun({ source: src, dest: dst, ...fast });
    const r1 = await imp.retrySkipped({ source: src, dest: dst, files: ['brain/state.json'], ...fast });
    ok(r1.skipped.length === 2 && r1.status === 'partial', 'retry of a still-corrupt file keeps it (and the others) listed');
    fs.writeFileSync(path.join(src, 'brain/agents/x.json'), '{}');
    const r2 = await imp.retrySkipped({ source: src, dest: dst, files: ['brain/agents/x.json'], ...fast });
    ok(r2.skipped.length === 1 && r2.skipped[0].rel === 'brain/state.json' && has(dst, 'brain/agents/x.json'), 'retry of a named subset resolves only that file');
    ok(imp.checkRetryArgs({ files: ['brain/state.json'] }, r2.skipped)[0] === 'brain/state.json', 'import:retrySkipped accepts a skipped name');
    let bad = 0; for (const a of [{ files: ['../../etc/passwd'] }, { files: 'x' }, { other: 1 }, 5, { files: [1] }]) { try { imp.checkRetryArgs(a, r2.skipped); } catch { bad++; } }
    ok(bad === 5, 'import:retrySkipped rejects unknown names, wrong types and extra keys');
    ok(imp.checkRetryArgs(undefined, []) === null && imp.checkRetryArgs({}, []) === null, 'import:retrySkipped with no arguments retries everything');
    bad = 0; for (const a of [{ source: 'C:\\x' }, 'C:\\x', 5, [1]]) { try { imp.checkRunArgs(a); } catch { bad++; } }
    ok(bad === 4 && !Object.keys(imp.checkRunArgs(undefined)).length && !Object.keys(imp.checkRunArgs({})).length, 'import:run takes no arguments (a renderer cannot choose the source)');
    fs.writeFileSync(path.join(src, 'brain/state.json'), '{}');
    fs.rmSync(path.join(src, 'brain/state.json'));
    const r3 = await imp.retrySkipped({ source: src, dest: dst, ...fast });
    ok(r3.skipped.length === 0 && r3.vanished.includes('brain/state.json'), 'a skipped file that is gone from the original is dropped from the list and reported as gone');
  }

  // ---- EBUSY ----
  {
    const { src, dst } = fresh(); makeSource(src);
    const busy = path.join(src, 'brain', 'memories', 'dog.md');
    let reads = 0; const calls = [];
    const stuck = hooked({ readFile: async (p, ...a) => { calls.push(String(p)); if (String(p) === busy) { reads++; const e = new Error('resource busy or locked'); e.code = 'EBUSY'; throw e; } return fs.promises.readFile(p, ...a); } });
    const r = await imp.firstRun({ source: src, dest: dst, fs: stuck, attempts: 3, ...fast });
    ok(r.ok && r.status === 'partial' && reads === 3, 'EBUSY: the file is retried 3 times');
    const sk = r.skipped.find((x) => x.rel === 'brain/memories/dog.md');
    ok(sk && sk.code === 'EBUSY' && /in use by another program/.test(sk.reason), 'EBUSY: skipped with a clear reason in the result');
    ok(!has(dst, 'brain/memories/dog.md') && has(dst, 'brain/memories/likes-tea.md'), 'EBUSY: the rest was imported');
    ok(imp.readMarker(dst).skipped.some((x) => x.rel === 'brain/memories/dog.md'), 'EBUSY: persisted in import.json');
    const rr = await imp.retrySkipped({ source: src, dest: dst, ...fast });
    ok(rr.status === 'imported' && has(dst, 'brain/memories/dog.md'), 'EBUSY: retry imports it once it is no longer locked');
    // transient EBUSY: succeeds on the 2nd try, nothing skipped
    const t = fresh(); makeSource(t.src);
    let k = 0; const tp = path.join(t.src, 'prompts.json');
    const flaky = hooked({ readFile: async (p, ...a) => { if (String(p) === tp && k++ < 1) { const e = new Error('locked'); e.code = 'EBUSY'; throw e; } return fs.promises.readFile(p, ...a); } });
    const rt = await imp.firstRun({ source: t.src, dest: t.dst, fs: flaky, ...fast });
    ok(rt.status === 'imported' && !rt.skipped.length && has(t.dst, 'prompts.json'), 'EBUSY: a lock that clears on retry is not skipped');
  }

  // ---- a file the original is writing during the import ----
  {
    const { src, dst } = fresh(); makeSource(src);
    const live = path.join(src, 'usage.jsonl');
    // (a) changes once, during the first read: the retry reads the settled version, and the copy hashes as that version
    let reads = 0;
    const once = hooked({ readFile: async (p, ...a) => { const buf = await fs.promises.readFile(p, ...a); if (String(p) === live && reads++ === 0) fs.appendFileSync(live, '{"t":3}\n'); return buf; } });
    const r = await imp.firstRun({ source: src, dest: dst, fs: once, ...fast });
    ok(r.status === 'imported' && reads === 2, 'changing file: read again after it changed');
    ok(rd(dst, 'usage.jsonl') === rd(src, 'usage.jsonl') && rd(dst, 'usage.jsonl').includes('"t":3'), 'changing file: the imported copy matches the settled source content');
    const man = JSON.parse(rd(dst, 'import-manifest.json')).files['usage.jsonl'];
    ok(man.sha256 === sha(fs.readFileSync(live)) && man.sourceSha256 === man.sha256, 'changing file: the manifest hash is the hash of what was copied');
    // (b) never settles: skipped with a reason after a few tries, source untouched by us
    const b = fresh(); makeSource(b.src);
    const lv = path.join(b.src, 'brain', 'state.json'); let w = 0;
    const churn = hooked({ readFile: async (p, ...a) => { const buf = await fs.promises.readFile(p, ...a); if (String(p) === lv) fs.writeFileSync(lv, '{"n":' + (++w) + '}'); return buf; } });
    const rb = await imp.firstRun({ source: b.src, dest: b.dst, fs: churn, attempts: 3, ...fast });
    const sk = rb.skipped.find((x) => x.rel === 'brain/state.json');
    ok(rb.status === 'partial' && sk && sk.code === 'CHANGING' && /changing while it was being read/.test(sk.reason) && w === 3, 'changing file: skipped after 3 tries with a reason');
    ok(!has(b.dst, 'brain/state.json') && has(b.dst, 'chats.json'), 'changing file: not imported half-written; the rest was');
    const rr = await imp.retrySkipped({ source: b.src, dest: b.dst, ...fast });
    ok(rr.status === 'imported' && rd(b.dst, 'brain/state.json') === rd(b.src, 'brain/state.json'), 'changing file: retry imports it once it settles');
  }

  // ---- lock and log files are never opened ----
  {
    const { src, dst } = fresh(); makeSource(src);
    wr(src, 'brain/.git/objects/pack/tmp_pack_x.tmp', 'x'); wr(src, 'workspace/app.log', 'x'); wr(src, 'workspace/db.lock', 'x'); wr(src, 'brain/state.json.lock', 'x');
    const touched = [];
    const spy = hooked({ readFile: async (p, ...a) => { touched.push(String(p)); return fs.promises.readFile(p, ...a); }, stat: async (p, ...a) => { touched.push(String(p)); return fs.promises.stat(p, ...a); } });
    await imp.firstRun({ source: src, dest: dst, fs: spy, ...fast });
    ok(!touched.some((p) => /\.(lock|log|tmp|gguf)$|keys\.json$|index\.lock$/i.test(p)), 'lock, log, temp, model and secret files are never opened or stat-ed');
  }

  // ---- destination with existing data is not clobbered on first run ----
  {
    const { src, dst } = fresh(); makeSource(src);
    wr(dst, 'chats.json', JSON.stringify([chat('mine', 3)]));
    wr(dst, 'brain/memories/mine.md', 'mine');
    const b4 = tree(dst, BOOK);
    const r = await imp.firstRun({ source: src, dest: dst, ...fast });
    ok(r && r.status === 'skipped-existing-data' && r.ok, 'existing data: the automatic import does not run');
    ok(tree(dst, BOOK) === b4, 'existing data: the destination is byte-identical');
    ok(imp.readMarker(dst).status === 'skipped-existing-data' && await imp.firstRun({ source: src, dest: dst, ...fast }) === null, 'existing data: marked, and not asked again');
    ok(imp.hasUserData(dst) && !imp.hasUserData(fresh().dst), 'hasUserData tells a used folder from an empty one');
    const settingsOnly = fresh(); wr(settingsOnly.dst, 'settings.json', '{"moddedMigrated":1}');
    ok(!imp.hasUserData(settingsOnly.dst), 'a destination with only settings still counts as empty');

    // ---- re-import: backup + merge, never destroys ----
    wr(dst, 'settings.json', JSON.stringify({ defaultMode: 'solo', localCtx: 4096 }));
    const mine = rd(dst, 'chats.json');
    const rr = await imp.reimport({ source: src, dest: dst, ...fast });
    ok(rr.ok && rr.status === 'imported' && rr.changed, 're-import runs into a destination that has data');
    const chats = JSON.parse(rd(dst, 'chats.json'));
    ok(chats.length === 3 && chats.find((c) => c.id === 'mine').turns.length === 3 && chats.some((c) => c.id === 'c1') && chats.some((c) => c.id === 'c2'), 're-import merges chats by id: ours kept, the original\'s added');
    ok(rr.merged.chatsAdded === 2, 're-import reports how many chats were added');
    ok(has(dst, 'brain/memories/mine.md') && has(dst, 'brain/memories/likes-tea.md'), 're-import keeps our memories and adds the original\'s');
    ok(rr.backup && rd(rr.backup, 'chats.json') === mine, 're-import keeps a backup of the chats.json it replaced');
    ok(rr.backup && JSON.parse(rd(rr.backup, 'settings.json')).defaultMode === 'solo', 're-import keeps a backup of the settings it replaced');
    const st = JSON.parse(rd(dst, 'settings.json'));
    ok(st.defaultMode === 'debate' && st.localCtx === 4096, 're-import applies the original\'s preferences but keeps this PC\'s machine settings');
    // conflict: same file, different content -> ours kept and reported
    fs.writeFileSync(path.join(dst, 'brain/memories/dog.md'), 'edited here');
    const rc = await imp.reimport({ source: src, dest: dst, ...fast });
    ok(rd(dst, 'brain/memories/dog.md') === 'edited here' && rc.conflicts.some((c) => c.rel === 'brain/memories/dog.md' && c.kept === 'yours'), 're-import never overwrites a differing file: ours kept and listed as a conflict');
    // the original has a longer version of chat c1
    const sc = JSON.parse(rd(src, 'chats.json')); sc[0] = chat('c1', 5); fs.writeFileSync(path.join(src, 'chats.json'), JSON.stringify(sc));
    await imp.reimport({ source: src, dest: dst, ...fast });
    ok(JSON.parse(rd(dst, 'chats.json')).find((c) => c.id === 'c1').turns.length === 5, 're-import takes the longer copy of a chat that was continued in the original');
  }

  // ---- failures leave the destination untouched ----
  {
    const { src, dst } = fresh(); makeSource(src);
    wr(dst, 'settings.json', '{"moddedMigrated":1}');
    const b4 = tree(dst, BOOK);
    let w = 0;
    const brokenWrite = hooked({ writeFile: async (p, ...a) => { if (String(p).includes('.import-staging') && ++w === 7) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return fs.promises.writeFile(p, ...a); } });
    const r = await imp.firstRun({ source: src, dest: dst, fs: brokenWrite, ...fast });
    ok(!r.ok && r.status === 'failed' && /disk full/.test(r.error), 'failure mid-copy: reported as failed with the error');
    ok(tree(dst, BOOK) === b4, 'failure mid-copy: the destination is exactly as it was');
    ok(!fs.readdirSync(dst).some((x) => x.startsWith('.import-staging')), 'failure mid-copy: the staging folder is cleaned up');
    ok(imp.readMarker(dst).status === 'failed', 'failure mid-copy: the marker says failed (so the next start tries again)');
    // hash mismatch on the copy aborts everything
    let rbk = 0;
    const lying = hooked({ readFile: async (p, ...a) => { const b = await fs.promises.readFile(p, ...a); if (String(p).includes('.import-staging') && ++rbk === 3) return Buffer.from('corrupted'); return b; } });
    const r2 = await imp.firstRun({ source: src, dest: dst, fs: lying, ...fast });
    ok(!r2.ok && /hash mismatch/.test(r2.error) && tree(dst, BOOK) === b4, 'a copy whose hash does not match aborts the import and leaves the destination untouched');
    // failure during the move into place rolls back what was already moved
    wr(dst, 'chats.json', JSON.stringify([chat('mine', 1)]));
    // (destination now has data, so use a merge re-import)
    const b5 = tree(dst, BOOK);
    let rn = 0;
    const brokenRename = hooked({ rename: async (a, b) => { if (String(a).includes('.import-staging') && ++rn === 6) throw Object.assign(new Error('access denied'), { code: 'EPERM' }); return fs.promises.rename(a, b); } });
    const r3 = await imp.reimport({ source: src, dest: dst, fs: brokenRename, ...fast });
    ok(!r3.ok && /rolled back/.test(r3.error), 'failure while moving into place: reported and rolled back');
    ok(tree(dst, BOOK) === b5, 'failure while moving into place: every file and folder is back as it was');
    ok(rd(dst, 'chats.json') === JSON.stringify([chat('mine', 1)]), 'failure while moving into place: our chats.json is unchanged');
    const afterOk = await imp.reimport({ source: src, dest: dst, ...fast });
    ok(afterOk.ok && JSON.parse(rd(dst, 'chats.json')).length === 3, 'the same re-import succeeds once the fault is gone');
  }

  // ---- a failed re-import does not erase the earlier result or its skipped list ----
  {
    const { src, dst } = fresh(); makeSource(src); wr(src, 'brain/state.json', 'bad');
    await imp.firstRun({ source: src, dest: dst, ...fast });
    const dead = hooked({ mkdir: async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } });
    const r = await imp.reimport({ source: src, dest: dst, fs: dead, ...fast });
    const m = imp.readMarker(dst);
    ok(!r.ok && m.skipped.length === 1 && m.lastAttempt && /no space/.test(m.lastAttempt.error), 'a failed re-import keeps the earlier skipped list and records the error');
  }

  // ---- big file guard and acknowledging the notice ----
  {
    const { src, dst } = fresh(); makeSource(src); wr(src, 'workspace/huge.bin', Buffer.alloc(5000));
    const r = await imp.firstRun({ source: src, dest: dst, maxFileBytes: 1000, ...fast });
    ok(r.skipped.some((s) => s.rel === 'workspace/huge.bin' && s.code === 'TOO_LARGE' && /too large/.test(s.reason)), 'a file over the size limit is skipped with a reason, not silently');
    ok(imp.readMarker(dst).noticeSeen === false && imp.acknowledge(dst) && imp.readMarker(dst).noticeSeen === true && imp.readMarker(dst).skipped.length >= 1, 'acknowledging the notice keeps the skipped list');
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('test crashed', e); process.exit(1); });
