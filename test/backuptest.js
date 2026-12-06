// Verified backup and restore (acceptance test U). Run: node test/backuptest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const AdmZip = require('adm-zip');
const backup = require(S + 'backup.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
const data = path.join(root, 'data');
const write = (rel, s) => { fs.mkdirSync(path.dirname(path.join(data, rel)), { recursive: true }); fs.writeFileSync(path.join(data, rel), s); };
write('chats.json', JSON.stringify([{ id: 'c1', turns: [{ q: 'hi' }] }]));
write('settings.json', JSON.stringify({ theme: 'dark', localModel: 'old-pc-model' }));
write('brain/memories/fact.md', '---\nname: fact\n---\nThe sky is blue.');
write('brain/objectives/objectives.json', '{"list":[]}');
write('artifacts/a1/index.html', '<p>art</p>');

const file = path.join(root, 'out', 'one.duetbackup');
const b = backup.createBackup(data, file, { version: 'test' });
ok(b.manifest.hashes && Object.keys(b.manifest.hashes).length === 5 && /^[0-9a-f]{64}$/.test(b.manifest.hashes['brain/memories/fact.md']), 'the manifest records a SHA-256 for every file');
let v = backup.verifyBackup(file);
ok(v.ok && v.checked === 5 && !v.bad.length, 'an intact backup verifies');

// corruption: one file changed inside the archive
const bad = path.join(root, 'out', 'bad.duetbackup');
const z = new AdmZip(file);
z.updateFile('brain/memories/fact.md', Buffer.from('---\nname: fact\n---\nThe sky is green.'));
z.writeZip(bad);
v = backup.verifyBackup(bad);
ok(!v.ok && v.bad.includes('brain/memories/fact.md'), 'a changed file is caught');
// a file listed in the manifest but missing
const miss = path.join(root, 'out', 'miss.duetbackup');
const z2 = new AdmZip(file); z2.deleteFile('artifacts/a1/index.html'); z2.writeZip(miss);
ok(backup.verifyBackup(miss).missing.includes('artifacts/a1/index.html'), 'a missing file is caught');

// restore refuses a corrupt backup before touching anything
write('chats.json', JSON.stringify([{ id: 'c2', turns: [] }]));
const before = fs.readFileSync(path.join(data, 'chats.json'), 'utf8');
ok(throws(() => backup.restoreBackup(data, bad, { safetyDir: path.join(root, 'safety'), version: 'test', currentSettings: {} }), /damaged|verify/i), 'restoring a damaged backup is refused');
ok(fs.readFileSync(path.join(data, 'chats.json'), 'utf8') === before && !fs.existsSync(path.join(root, 'safety')), 'and nothing was changed (not even a safety copy written)');

// a good restore is verified file by file afterwards
write('brain/memories/fact.md', 'edited after the backup');
write('brain/memories/new.md', 'made after the backup');
const r = backup.restoreBackup(data, file, { safetyDir: path.join(root, 'safety'), version: 'test', currentSettings: { localModel: 'this-pc-model' } });
ok(r.verified === 5 && r.mismatched.length === 0, `restored files match their recorded hashes (${r.verified} verified)`);
ok(/sky is blue/.test(fs.readFileSync(path.join(data, 'brain/memories/fact.md'), 'utf8')) && !fs.existsSync(path.join(data, 'brain/memories/new.md')), 'the data is exactly the backup');
ok(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).localModel === 'this-pc-model', "this PC's own settings are kept");
ok(fs.existsSync(r.safety) && backup.verifyBackup(r.safety).ok, 'the safety copy made before the restore is itself verified');

// a backup made before hashes existed still restores, marked unverified
const old = path.join(root, 'out', 'old.duetbackup');
const z3 = new AdmZip(file);
const m = JSON.parse(z3.getEntry('duet-backup.json').getData().toString('utf8')); delete m.hashes;
z3.updateFile('duet-backup.json', Buffer.from(JSON.stringify(m)));
z3.writeZip(old);
v = backup.verifyBackup(old);
ok(v.ok && v.unverified, 'an older backup without hashes is accepted but reported as unverified');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
