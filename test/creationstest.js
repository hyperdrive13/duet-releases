// The creation registry (directive section 13). Run: node test/creationstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Creations } = require(S + 'creations.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creations-'));
  const notes = [];
  let c = new Creations({ dir, remember: (m) => notes.push(m) });

  const a = c.register({ name: 'flashlight-app', kind: 'app', objective: 'A phone flashlight', rationale: 'asked by an owner', by: 'model', source: 'apps/flashlight', dependencies: ['android-sdk'], expected: 'toggles the torch', recovery: 'adb uninstall com.example.flashlight' });
  ok(a.id && a.status === 'proposed' && a.version === 1 && a.created, 'register: id, version 1, proposed until built');
  ok(throws(() => c.register({ kind: 'app' })), 'a creation needs a name');
  c.setStatus(a.id, 'built', { note: 'gradle assembleDebug ok', by: 'model' });
  c.setStatus(a.id, 'tested', { note: 'unit tests 4/4', by: 'model', tests: '4/4 passing' });
  ok(c.get(a.id).status === 'tested' && c.get(a.id).history.length === 3 && c.get(a.id).tests === '4/4 passing', 'status moves are kept in its history with notes');
  ok(throws(() => c.setStatus(a.id, 'shipped')), 'only known statuses: proposed, built, tested, installed, retired');
  c.deploy(a.id, { where: 'phone (adb)', ok: true, note: 'installed v1', by: 'model' });
  ok(c.get(a.id).status === 'installed' && c.get(a.id).deployments[0].where === 'phone (adb)', 'a successful deployment marks it installed and is recorded');
  c.deploy(a.id, { where: 'tablet', ok: false, note: 'adb unauthorized' });
  ok(c.get(a.id).status === 'installed' && c.get(a.id).deployments.length === 2 && !c.get(a.id).deployments[1].ok, 'a failed deployment is recorded without changing what is installed');

  const a2 = c.register({ name: 'flashlight-app', kind: 'app', objective: 'A phone flashlight with SOS', by: 'model', source: 'apps/flashlight' });
  ok(a2.id === a.id && a2.version === 2 && a2.status === 'proposed' && a2.versions.length === 1 && a2.versions[0].version === 1, 'registering the same name again makes a new version and keeps the old one');

  c.link(a.id, { memory: 'phone-setup', capability: 'galaxy:adb_install', objective: 'obj-1' });
  ok(c.get(a.id).links.memories.includes('phone-setup') && c.get(a.id).links.capabilities.includes('galaxy:adb_install') && c.get(a.id).links.objectives.includes('obj-1'), 'linked to memories, capabilities and objectives');
  ok(notes.length && notes.at(-1).name === 'creation-flashlight-app' && /flashlight/.test(notes.at(-1).body) && /proposed/.test(notes.at(-1).body), 'each change leaves a memory note, so it is recalled after a restart');

  c.register({ name: 'can-sniffer', kind: 'tool', objective: 'Read CAN bus frames for diagnostics', by: 'model' });
  c.register({ name: 'backup-script', kind: 'script', objective: 'Nightly copy of the brain folder', by: 'creator-a' });
  ok(c.find('diagnose the CAN bus')[0]?.name === 'can-sniffer', 'find: the right creation for a need (reuse before building)');
  ok(c.list({ kind: 'script' }).length === 1 && c.list({ status: 'installed' }).length === 0, 'list by kind and status');

  c = new Creations({ dir, remember: () => {} }); // restart
  ok(c.get(a.id)?.version === 2 && c.list().length === 3, 'it survives a restart');
  c.retire(a.id, { why: 'replaced by the system torch', by: 'creator-a' });
  ok(c.get(a.id).status === 'retired' && c.find('flashlight').every((x) => x.status !== 'retired' || x.id === a.id), 'retired creations are kept, marked retired');
  ok(c.find('flashlight', { active: true }).length === 0, 'and left out when only active ones are wanted');

  // the model's tool
  const t = c.provider();
  let out = await t.run('creation', { action: 'find', query: 'nightly brain backup' }, {});
  ok(/backup-script/.test(out.output), 'tool: find');
  out = await t.run('creation', { action: 'register', name: 'obd-reader', kind: 'tool', objective: 'Read OBD-II codes', source: 'tools/obd' }, {});
  ok(/registered/.test(out.output) && c.list().some((x) => x.name === 'obd-reader' && x.by === 'model'), 'tool: register (attributed to the model)');
  const id = c.list().find((x) => x.name === 'obd-reader').id;
  out = await t.run('creation', { action: 'status', id, status: 'built', note: 'compiles' }, {});
  ok(c.get(id).status === 'built', 'tool: status');
  out = await t.run('creation', { action: 'get', id }, {});
  ok(/obd-reader/.test(out.output) && /built/.test(out.output) && /Read OBD-II codes/.test(out.output), 'tool: get shows the record');

  // integration: a tool forged in the galaxy is registered, tested, retired, and noted in memory
  try {
    const { sharedOf, buildToolbox } = require(S + 'orchestrator.js');
    const bdir = path.join(dir, 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
    const saved = [];
    const brain = { dir: bdir, saveMemory: (m) => saved.push(m), listMemories: () => [], isQuarantined: () => false };
    const sh = sharedOf(brain);
    const box = buildToolbox({ brain, artifacts: null });
    const set = box.for('head', { workspace: dir });
    await set.run('galaxy', { action: 'forge', name: 'say_ok', description: 'Prints ok.', language: 'powershell', code: "Write-Output 'ok'", tests: [{ args: {}, expect: 'ok' }] });
    const rec = sh.creations.byName('tool', 'say_ok');
    ok(rec && rec.status === 'tested' && /say_ok/.test(rec.source) && rec.history.some((h) => h.status === 'built'), `forged tool → creation, built then tested (${rec?.status})`);
    await set.run('galaxy', { action: 'retire', tool: 'say_ok' });
    ok(sh.creations.byName('tool', 'say_ok').status === 'retired', 'retired in the galaxy → retired in the registry');
    ok(saved.some((m) => m.name === 'creation-say-ok'), 'and a memory note was written for it');
    ok(set.defs.some((d) => d.name === 'creation') && set.defs.some((d) => d.name === 'objective'), 'creation and objective tools are in the core orbit');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
