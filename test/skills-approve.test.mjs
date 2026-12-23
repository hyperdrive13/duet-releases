// What waits for the owner's yes: whose text it is, one yes at a time, and quick with thousands of others beside it.
// Run: node test/skills-approve.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-yes-'));
process.env.DUET_DATA = tmp;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, x); } };
const S = await import('../server/skills.js');
const put = (slug, body) => { const d = path.join(tmp, 'skills', slug); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), `---\nname: ${slug}\ndescription: about ${slug}\n---\n\n${body}`); };
put('ours', '# Ours\n'); fs.writeFileSync(path.join(tmp, 'skills', 'ours', 'SOURCE.txt'), 'ours local · imported · \n');
put('unsaid', '# Nobody says whose this is\n');
put('theirs', '> Imported from some-one/agents.md (MIT license). See Source.\n\n# Theirs\n');
for (let i = 0; i < 1500; i++) put(`pack-${i}`, '> Imported from big/pack (MIT license).\n\n# P\n');
const get = (s) => S.publicSkills().find((x) => x.slug === s);
ok('both wait', get('ours')?.news === 'waits for your yes' && get('theirs')?.news === 'waits for your yes', JSON.stringify(get('ours')));
ok('our own names nobody', get('ours').from === '');
ok("other people's says whose it is", get('theirs').from === 'some-one/agents.md', get('theirs').from);
const t = performance.now();
S.setSkillEnabled('ours', true);
const ms = performance.now() - t;
ok('a text without an origin is not taken for our own', get('unsaid').from === 'other people');
ok('a yes counts for that one only', get('ours').enabled && !get('ours').news && !get('theirs').enabled && !get('pack-7').enabled);
ok('a yes does not read all the others', ms < 60, `${ms.toFixed(0)} ms`);
put('ours', '# Ours, changed\n');
ok('a changed text needs a new yes', !get('ours').enabled && get('ours').news === 'changed since your yes');
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
