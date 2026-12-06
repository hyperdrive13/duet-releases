// Private memory per owner (acceptance test Q: private memory isolation). Run: node test/privatememtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { PrivateMemory } = require(S + 'privatemem.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privmem-'));
  const owners = { 'creator-a': 'Creator A', 'creator-b': 'Creator B' };
  let p = new PrivateMemory({ dir, isOwner: (id) => id in owners, nameOf: (id) => owners[id] });

  p.save('creator-a', { name: 'gift-idea', body: 'Planning a surprise watch for creator B birthday in March', tags: ['gift'] });
  p.save('creator-b', { name: 'bank-pin-hint', body: 'Hint for the savings account: the street I grew up on' });
  ok(p.list('creator-a').length === 1 && p.list('creator-b').length === 1, 'each owner has their own private memories');
  ok(throws(() => p.save('stranger', { name: 'x', body: 'y' })), 'only owners have private memory');
  ok(p.search('creator-b', 'birthday watch surprise').length === 0, 'owner B cannot find owner A\'s private memory');
  ok(p.search('creator-a', 'what was the birthday surprise')[0]?.name === 'gift-idea', 'owner A finds their own');
  const blk = p.block('creator-a', 'remind me about the birthday gift');
  ok(/Private to Creator A/.test(blk) && /surprise watch/.test(blk) && !/savings/.test(blk), 'the per-turn block holds only the acting owner\'s matches, labelled private');
  ok(p.block('creator-b', 'remind me about the birthday gift') === '' && p.block(null, 'birthday') === '', 'nothing for the other owner or with no owner identified');
  p.save('creator-a', { name: 'gift-idea', body: 'Changed: a surprise camera instead' });
  ok(p.list('creator-a').length === 1 && /camera/.test(p.list('creator-a')[0].body), 'saving the same name updates it');
  p.forget('creator-a', 'gift-idea');
  ok(p.list('creator-a').length === 0, 'an owner can forget a private memory');
  p.save('creator-a', { name: 'shoe-size', body: 'Creator A wears size 10' });
  p = new PrivateMemory({ dir, isOwner: (id) => id in owners, nameOf: (id) => owners[id] });
  ok(p.list('creator-a')[0]?.name === 'shoe-size' && p.list('creator-b').length === 1, 'kept across a restart, still separate');

  // the model's tool acts only for the owner of the current turn, and only in the head (never sub-agents)
  const t = p.provider();
  ok(t.defs('head', { actor: 'creator-a' }).length === 1 && t.defs('agent', { actor: 'creator-a' }).length === 0 && t.defs('head', {}).length === 0, 'declared only to the head model, and only when an owner is identified');
  let out = await t.run('private_memory', { action: 'search', query: 'savings account' }, { actor: 'creator-a' });
  ok(!/street/.test(out.output), 'tool: owner A searching cannot reach owner B');
  out = await t.run('private_memory', { action: 'save', name: 'doctor', body: 'Appointment Tuesday 3pm' }, { actor: 'creator-b' });
  ok(p.list('creator-b').some((m) => m.name === 'doctor') && !p.list('creator-a').some((m) => m.name === 'doctor'), 'tool: save goes to the acting owner only');
  out = await t.run('private_memory', { action: 'list' }, { actor: 'stranger' });
  ok(out.exitCode === -1, 'tool: refused without an owner');

  // integration: governance keeps the private folder away from every file tool and the shell
  try {
    const orch = require(S + 'orchestrator.js');
    const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'privmem-box-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
    const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false };
    const sh = orch.sharedOf(brain);
    const a = sh.governance.owners()[0].id, b = sh.governance.owners()[1].id;
    const head = orch.buildToolbox({ brain, artifacts: null }).for('head', { workspace: bdir, actor: a });
    ok(head.has('private_memory'), 'the head has the private_memory tool when an owner is acting');
    await head.run('private_memory', { action: 'save', name: 'secret-plan', body: 'Owner A private plan: move to Denver' });
    const file = path.join(bdir, 'private', a, 'memories.json');
    ok(fs.existsSync(file), 'stored under brain/private/<owner>');
    const rf = await head.run('read_file', { path: file });
    ok(rf.blocked && !/Denver/.test(rf.output), 'read_file of the private store is refused');
    const ld = await head.run('list_dir', { path: path.join(bdir, 'private') });
    ok(ld.blocked, 'listing the private folder is refused');
    const sc = await head.run('run_command', { command: `Get-Content "${file}"` });
    ok(sc.blocked && !/Denver/.test(sc.output || ''), 'a shell command naming it is refused');
    const wf = await head.run('write_file', { path: path.join(bdir, 'private', b, 'memories.json'), content: '{}' });
    ok(wf.blocked, 'writing into another owner\'s store is refused');
    const asB = orch.buildToolbox({ brain, artifacts: null }).for('head', { workspace: bdir, actor: b });
    const sb = await asB.run('private_memory', { action: 'search', query: 'Denver move plan' });
    ok(!/Denver/.test(sb.output), 'owner B, through the tool, cannot see owner A\'s memory');
    const agent = orch.buildToolbox({ brain, artifacts: null }).for('agent', { workspace: bdir, actor: a });
    ok(!agent.has('private_memory'), 'sub-agents never get private memory');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
