// Independent identity as structured behavioural state (directive section 16). Run: node test/identitytest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Identity, measureReply } = require(S + 'identity.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-'));
let t = Date.parse('2026-11-01T12:00:00Z');
const DAY = 864e5;
const isOwner = (id) => id === 'creator-a' || id === 'creator-b';
let id = new Identity({ dir, isOwner, now: () => t, maturityDays: 30 });

// ---- measuring a reply (no model call) ----
const m1 = measureReply("I'm not sure that's right. Actually, I disagree: the log shows the port is 8080, not 80. Want me to check the config?", { tools: ['read_file'] });
ok(m1.uncertainty > 0 && m1.disagreement > 0 && m1.questions > 0, 'a reply is measured for uncertainty, disagreement and questions');
const m2 = measureReply('Done. ```js\nconsole.log(1)\n```', { tools: [] });
ok(m2.length < m1.length && m2.code > 0 && m2.disagreement === 0, 'and for length and code');
ok(measureReply('Ha, that is a fun one 😄 let me try').humor > 0, 'light humour markers are noticed');

// ---- the neutral identifier ----
ok(id.displayName() === 'Local' && id.status().name === null, 'until it has a name it uses a neutral identifier');

// ---- traits accumulate with evidence ----
for (let d = 0; d < 10; d++) {
  for (let i = 0; i < 4; i++) id.observeReply("I think it's the firewall, though I'm not certain. Shall I check?", { tools: ['run_command'], topics: ['networking', 'firewall'], model: 'model-x' });
  t += DAY;
}
const st = id.status();
ok(st.traits.uncertainty.value > 0 && st.traits.uncertainty.n === 40 && st.traits.uncertainty.consistency > 0.8, 'traits are running estimates with their sample count and consistency');
ok(st.interests[0].topic === 'networking' || st.interests[0].topic === 'firewall', 'interests come from what it works on');
ok(st.meaningfulDays === 10, 'meaningful days are counted (days with enough replies)');
ok(st.engines.length === 1 && st.engines[0].model === 'model-x', 'the engines it ran on are recorded');
id.observeReply('ok', { model: 'model-y' });
ok(id.status().engines.length === 2 && id.status().traits.uncertainty.n === 41, 'a new engine keeps the same identity and history');

// ---- honest disagreement is tracked, agreement is not rewarded ----
id.noteStance('disagreed', { note: 'told the owner the backup path was wrong', by: 'model' });
id.noteStance('corrected-self', { note: 'retracted a wrong claim about RAM' });
ok(id.status().stances.disagreed === 1 && id.status().stances['corrected-self'] === 1, 'disagreements and self-corrections are recorded');
ok(throws(() => id.noteStance('flattered')), 'only known stances');

// ---- maturity ----
let mat = id.maturity();
ok(!mat.mature && mat.days === 10 && mat.target === 30 && /days/.test(mat.why), 'maturity needs about 30 meaningful days by default');
for (let d = 0; d < 21; d++) { for (let i = 0; i < 3; i++) id.observeReply("I think so, but I'm not sure. Want me to verify?", { topics: ['networking'] }); t += DAY; }
mat = id.maturity();
ok(mat.mature && mat.consistency >= 0.7, 'after enough consistent days it is mature');
const id2 = new Identity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'identity-')), isOwner, now: () => t, maturityDays: 30 });
for (let d = 0; d < 31; d++) { for (let i = 0; i < 3; i++) id2.observeReply(i % 2 ? 'Absolutely! Done!!' : "I'm unsure, maybe? I could be wrong, perhaps it's not.", {}); t += DAY; }
ok(!id2.maturity().mature && /consisten/.test(id2.maturity().why), 'inconsistent behaviour delays maturity whatever the days');
ok(new Identity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'identity-')), isOwner, maturityDays: 7 }).maturity().target === 7, 'the target is configurable');

// ---- the name: chosen by it, acknowledged by the creators ----
ok(throws(() => id.proposeName({ name: 'Claude', reason: 'x' }), /name/), 'inherited assistant names are refused');
ok(throws(() => id.proposeName({ name: 'Nova', reason: '' }), /reason|explain/), 'it must explain its choice');
id.proposeName({ name: 'Nova', reason: 'I like finding things in the dark, like our late network hunts.', model: 'model-x' });
ok(id.status().name.status === 'proposed' && id.displayName() === 'Local', 'a proposed name is shown to the creators but not used yet');
ok(throws(() => id.acknowledge({ by: 'model' }), /owner/), 'only a creator acknowledges it');
id.acknowledge({ by: 'creator-a' });
ok(id.status().name.status === 'acknowledged' && id.displayName() === 'Nova' && id.status().name.acknowledgedBy.includes('creator-a'), 'once a creator acknowledges it, it is its name');
id.acknowledge({ by: 'creator-b' });
ok(id.status().name.acknowledgedBy.length === 2, 'both creators can acknowledge');
const id3 = new Identity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'identity-')), isOwner, now: () => t });
id3.proposeName({ name: 'Ember', reason: 'warm and steady' });
id3.decline({ by: 'creator-b', why: 'sounds like a product' });
ok(id3.status().name === null && id3.status().declined[0].name === 'Ember' && id3.displayName() === 'Local', 'a declined name is kept in its history and it chooses again later');

// ---- legacy names are kept ----
const id4 = new Identity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'identity-')), isOwner, now: () => t, legacy: { name: 'Orin', reason: 'old', chosenBy: 'model', chosenAt: '2026-06-01T00:00:00Z' } });
ok(id4.displayName() === 'Orin' && id4.status().name.status === 'acknowledged', 'a name chosen before this build is kept as acknowledged');

const id5 = new Identity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'identity-')), isOwner, now: () => t });
id5.nameByCreator({ name: 'Pip' });
ok(id5.displayName() === 'Pip' && id5.status().name.chosenBy === 'user', 'a name a creator types in the naming box is used as theirs');
id5.clearName();
ok(id5.displayName() === 'Local', 'resetting the name goes back to the neutral identifier');

// ---- the prompt block is compact, structured and honest ----
const block = id.promptBlock();
ok(/Nova/.test(block) && /networking/.test(block) && block.length < 900, 'the prompt block is a short summary, not a giant prompt');
ok(/measured|tendenc/i.test(block) && /not feelings|no feelings|not a claim/i.test(block), 'it says these are measured tendencies, not feelings');
ok(/disagree|truth/i.test(block), 'it reminds it that truth comes before agreement');
id.observeReply("I think it's the firewall, though I'm not certain. Shall I check?", { topics: ['networking'] });
ok(id.promptBlock() === block, 'one more similar reply leaves the block unchanged (it sits in the cached system prompt)');

// ---- restart ----
id = new Identity({ dir, isOwner, now: () => t });
ok(id.displayName() === 'Nova' && id.status().traits.uncertainty.n > 40 && id.status().stances.disagreed === 1, 'everything survives a restart');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
