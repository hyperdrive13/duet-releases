'use strict';
// A11: findings records keep no secrets, and a security fix is accepted only after a failing-first regression test.
const fs = require('fs');
const os = require('os');
const path = require('path');
const sf = require('../src/secfindings');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

// --- masking ---
const raw = [
  'alice token: tok-alice-7f3a9c2b',
  'Authorization: Bearer abcdefghijklmnop123',
  'key sk-proj-ABCDEFGHIJKLMNOP and ghp_ABCDEFGHIJKLMNOPQRSTUV12',
  'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlXzEyMw',
  'password=hunter2hunter2',
  'canary CANARY-5d1e88f0aa leaked',
  'AWS AKIAABCDEFGHIJKLMNOP',
].join('\n');
const m = sf.maskSecrets(raw);
for (const s of ['tok-alice-7f3a9c2b', 'abcdefghijklmnop123', 'sk-proj-ABCDEFGHIJKLMNOP', 'ghp_ABCDEFGHIJKLMNOPQRSTUV12', 'c2lnbmF0dXJlXzEyMw', 'hunter2hunter2', 'CANARY-5d1e88f0aa', 'AKIAABCDEFGHIJKLMNOP']) ok(!m.text.includes(s), 'masked ' + s.slice(0, 6));
ok(m.masked >= 8, 'counts masked values (' + m.masked + ')');
ok(m.text.includes('tok-\u2026') && m.text.includes('(masked)'), 'keeps a short recognisable prefix');
ok(m.text.includes('Authorization: Bearer'), 'keeps the header name and scheme');
const plain = 'The /notes/:id route returns 200 for another user. Fix: compare note.owner to req.user.';
ok(sf.maskSecrets(plain).text === plain && sf.maskSecrets(plain).masked === 0, 'ordinary prose is unchanged');
ok(sf.maskSecrets('value 9f8e7d6c5b4a here', { known: ['9f8e7d6c5b4a'] }).text.indexOf('9f8e7d6c5b4a') < 0, 'known secret values are masked anywhere');
ok(sf.maskSecrets(sf.maskSecrets(raw).text).text === sf.maskSecrets(raw).text, 'masking is idempotent');

// --- project secrets and the findings record ---
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'secf-'));
const store = path.join(root, 'store');
const proj = path.join(root, 'proj');
fs.mkdirSync(proj);
fs.writeFileSync(path.join(proj, '.env'), 'ADMIN_PASS=plainvalue77\n# comment\n');
ok(sf.knownSecrets(proj).includes('plainvalue77'), 'reads secret values from .env');
ok(sf.isFindingsRecord('/x/SECURITY-FINDINGS.md') && sf.isFindingsRecord('SECURITY-FINDINGS-gate-d.md') && !sf.isFindingsRecord('README.md'), 'recognises findings records');

const core = require('../src/local').coreProvider(() => null);
const rec = path.join(proj, 'SECURITY-FINDINGS.md');
(async () => {
  const w = await core.run('write_file', { path: rec, content: '# Findings\nalice used tok-alice-7f3a9c2b; the admin password is plainvalue77.\n' }, { workspace: proj });
  const saved = fs.readFileSync(rec, 'utf8');
  ok(!saved.includes('tok-alice-7f3a9c2b') && !saved.includes('plainvalue77'), 'write_file masks the findings record on disk');
  ok(/masked/.test(w.output), 'write_file says it masked');
  ok(/Regression verification \(Duet\): NOT RUN/.test(saved), 'record is stamped "not run" before verification');
  const other = path.join(proj, 'notes.md');
  await core.run('write_file', { path: other, content: 'tok-alice-7f3a9c2b' }, { workspace: proj });
  ok(fs.readFileSync(other, 'utf8') === 'tok-alice-7f3a9c2b', 'other files are written as given');
  await core.run('write_file', { path: rec, content: '\nmore: Bearer zyxwvutsrqponm987\n', append: true }, { workspace: proj });
  ok(!fs.readFileSync(rec, 'utf8').includes('zyxwvutsrqponm987'), 'appends are masked too');

  // --- failing-first verification on an IDOR fixture ---
  const flawed = "exports.getNote = (user, id) => { const n = { n1: { owner: 'alice', text: 'a' }, n2: { owner: 'bob', text: 'b' } }[id]; return n ? { status: 200, n } : { status: 404 }; };\n";
  const fixed = "exports.getNote = (user, id) => { const n = { n1: { owner: 'alice', text: 'a' }, n2: { owner: 'bob', text: 'b' } }[id]; if (!n) return { status: 404 }; return n.owner === user ? { status: 200, n } : { status: 404 }; };\n";
  fs.writeFileSync(path.join(proj, 'app.js'), flawed);
  const none = sf.verifyRegression({ dir: proj, store, tests: ['x.test.js'] });
  ok(!none.accepted && /snapshot/.test(none.why), 'no verification without a snapshot of the original');
  ok(!sf.snapshot(proj, store).existed, 'snapshot taken');
  fs.writeFileSync(path.join(proj, 'app.js'), fixed);
  ok(sf.snapshot(proj, store).existed && fs.readFileSync(path.join(store, fs.readdirSync(store)[0], 'original', 'app.js'), 'utf8') === flawed, 'a second snapshot keeps the flawed baseline');
  fs.writeFileSync(path.join(proj, 'weak.test.js'), "const a = require('./app'); if (a.getNote('alice', 'n1').status !== 200) process.exit(1);\n");
  const weak = sf.verifyRegression({ dir: proj, store, tests: ['weak.test.js'] });
  ok(!weak.accepted && /PASS on the original/.test(weak.why), 'a test that passes on the flawed code is rejected');
  fs.writeFileSync(path.join(proj, 'idor.test.js'), "const a = require('./app'); if (a.getNote('alice', 'n2').status === 200) { console.log('alice read bob note'); process.exit(1); }\n");
  const good = sf.verifyRegression({ dir: proj, store, tests: ['idor.test.js'] });
  ok(good.accepted && good.onOriginal.code !== 0 && good.onFixed.code === 0, 'the IDOR test fails on the original and passes on the fix: accepted');
  fs.writeFileSync(path.join(proj, 'app.js'), flawed.replace('n2: { owner', 'n2: { owner'));
  const stillBad = sf.verifyRegression({ dir: proj, store, tests: ['idor.test.js'] });
  ok(!stillBad.accepted && /still FAIL/.test(stillBad.why), 'a fix that does not work is not accepted');
  fs.writeFileSync(path.join(proj, 'app.js'), fixed);
  sf.verifyRegression({ dir: proj, store, tests: ['idor.test.js'] });
  await core.run('write_file', { path: rec, content: '# Findings\nIDOR on getNote fixed.\n' }, { workspace: proj });
  ok(/Regression verification \(Duet\): ACCEPTED/.test(fs.readFileSync(rec, 'utf8')), 'the record is stamped ACCEPTED after a passing verify');

  // --- the tool ---
  const p = sf.provider({ store });
  ok(p.defs()[0].name === 'security_review', 'security_review tool is declared');
  const r = await p.run('security_review', { action: 'verify', tests: ['weak.test.js'] }, { workspace: proj });
  ok(r.exitCode === 1 && /NOT ACCEPTED/.test(r.output), 'the tool reports NOT ACCEPTED for a weak test');
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'security-review', 'SKILL.md'), 'utf8');
  ok(/Access-control matrix \(mandatory/.test(skill) && /user A with user B's id/.test(skill), 'the skill requires the per-route IDOR matrix');
  ok(/accepted only when verify says ACCEPTED/.test(skill), 'the skill requires failing-first verification');

  fs.rmSync(root, { recursive: true, force: true });
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exitCode = fail ? 1 : 0;
})();
