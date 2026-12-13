'use strict';
// A18: an experimental tool or skill is promoted only after a recorded, passed experiment plus an owner's review.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Experiments, CHECKS } = require('../src/experiments');
const { Galaxy } = require('../src/galaxy');
const { SkillRegistry } = require('../src/skillreg');
const P = require('../src/promotion');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const throws = (f, re, m) => { try { f(); ok(false, m + ' (did not throw)'); } catch (e) { ok(re.test(e.message), m + ' (' + e.message + ')'); } };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promo-'));
const owner = 'creator-a';
const ex = new Experiments({ dir: path.join(root, 'ex'), isOwner: (id) => id === owner, minRuns: 3, threshold: 0.97 });
function passing(flag, { runs = 3, okRuns = runs, checks = CHECKS, evaluation = true } = {}) {
  const e = ex.create({ problem: 'p', hypothesis: 'h', method: 'm', expected: 'e', termination: 't', recovery: 'r', flag, by: owner });
  for (let i = 0; i < runs; i++) ex.result(e.id, { ok: i < okRuns, by: owner });
  for (const k of checks) ex.check(e.id, k, { pass: true, by: owner });
  if (evaluation) ex.evaluate(e.id, { pass: true, by: owner });
  return e;
}

// --- the gate itself ---
ok(P.toolFlag({ name: 'x', version: 2 }) === 'tool:x@v2' && P.skillFlag('s', 'abcdef0123456789') === 'skill:s@abcdef012345', 'flags name the exact version');
ok(!P.experimentPassed(null, 'tool:a@v1').ok, 'no store: blocked');
ok(/no recorded experiment/.test(P.experimentPassed(ex, 'tool:none@v1').why), 'no experiment: blocked');
passing('tool:few@v1', { runs: 2 });
ok(/measured runs/.test(P.experimentPassed(ex, 'tool:few@v1').why), 'too few runs: blocked');
passing('tool:flaky@v1', { runs: 3, okRuns: 2 });
ok(/threshold/.test(P.experimentPassed(ex, 'tool:flaky@v1').why), 'below threshold: blocked');
passing('tool:nochk@v1', { checks: CHECKS.slice(1) });
ok(/checks not passed/.test(P.experimentPassed(ex, 'tool:nochk@v1').why), 'a missing mandatory check: blocked');
passing('tool:noeval@v1', { evaluation: false });
ok(/evaluation/.test(P.experimentPassed(ex, 'tool:noeval@v1').why), 'no independent evaluation: blocked');
passing('tool:good@v1');
ok(P.experimentPassed(ex, 'tool:good@v1').ok, 'runs, checks and evaluation passed: allowed');

// --- tools: Galaxy.setTrust ---
const g = new Galaxy({ dir: path.join(root, 'galaxy'), experiments: () => ex });
g.forge({ name: 'adder', description: 'Adds two numbers.', language: 'node', code: 'console.log(1)' }, 'self');
const v = g.forged.get('adder').version;
throws(() => g.setTrust('adder', 'host', owner), /not promoted: no recorded experiment for tool:adder@v/, 'tool without an experiment stays sandboxed');
ok(g.forged.get('adder').trust === 'sandbox', 'trust unchanged after the refusal');
const ae = passing('tool:adder@v' + v, { evaluation: false });
throws(() => g.setTrust('adder', 'host', owner), /evaluation/, 'tool with an unfinished experiment stays sandboxed');
ex.evaluate(ae.id, { pass: true, by: owner });
ok(g.setTrust('adder', 'host', owner).trust === 'host', 'tool with a passed experiment is promoted by the owner');
ok(g.forged.get('adder').experiment, 'the promotion records which experiment allowed it');
g.forge({ name: 'adder', description: 'Adds two numbers (v2).', language: 'node', code: 'console.log(2)' }, 'self');
throws(() => g.setTrust('adder', 'host', owner), /tool:adder@v/, 'a new version needs its own experiment');
ok(g.setTrust('adder', 'sandbox', owner).trust === 'sandbox', 'sending back to the sandbox is always allowed');
const g2 = new Galaxy({ dir: path.join(root, 'galaxy2') });
g2.forge({ name: 'lone', description: 'A lone test tool.', language: 'node', code: 'console.log(3)' }, 'self');
throws(() => g2.setTrust('lone', 'host', owner), /no experiment store/, 'no experiment store: never full rights');

// --- skills: SkillRegistry.approve ---
const mk = (id, front) => { const d = path.join(root, 'skills', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: ' + id + '\ndescription: test\n' + front + '---\n\nDo the thing.\n'); return d; };
const taught = mk('taught', 'taught-by: duet-local\n');
const human = mk('human', '');
const reg = new SkillRegistry({ file: path.join(root, 'skills.json'), list: () => [{ id: 'taught', name: 'taught', source: 'user', dir: taught }, { id: 'human', name: 'human', source: 'user', dir: human }], isOwner: (id) => id === owner, experiments: () => ex });
ok(P.isExperimentalSkill(taught) && !P.isExperimentalSkill(human), 'model-written skills are experimental');
throws(() => reg.approve(owner, 'taught', 'looks fine'), /not approved: no recorded experiment for skill:taught@/, 'experimental skill without an experiment is not approved');
ok(reg.get('taught').state !== 'approved', 'still unapproved after the refusal');
passing(P.skillFlag('taught', reg.get('taught').checksum));
ok(reg.approve(owner, 'taught', 'reviewed').state === 'approved', 'experimental skill with a passed experiment is approved by the owner');
ok(reg.data.reviews.taught.experiment, 'the review records the experiment');
ok(reg.approve(owner, 'human', 'reviewed').state === 'approved', 'an owner-written skill needs only the review');
throws(() => reg.approve('model', 'human'), /only an owner/, 'the model can never approve');

fs.rmSync(root, { recursive: true, force: true });
console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
