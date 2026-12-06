const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Toolbox } = require(S + 'toolbox.js');
const { Galaxy, parseJson } = require(S + 'galaxy.js');
const { coreProvider } = require(S + 'local.js');
const { buildToolbox } = require(S + 'orchestrator.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'galaxy-'));
  let settings = {};
  const events = [];
  const g = new Galaxy({ dir, getSettings: () => settings, emit: (e) => events.push(e) });
  const box = new Toolbox().add(coreProvider())
    .add({ id: 'memory', defs: () => [{ name: 'search_memory', description: 'Search memory.', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'mem' }) })
    .add({ id: 'system', defs: () => [{ name: 'system', description: 'What this PC has: devices, toolchains, drives.', parameters: { type: 'object', properties: { what: { type: 'string' } } } }], run: (n, a) => ({ output: `sys:${a.what}` }) })
    .add({ id: 'ui', defs: () => [{ name: 'ui', description: 'Change the Duet interface.', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'ui', exitCode: 1 }) });
  g.attach(box);

  let set = box.for('head', { workspace: dir });
  const names = set.names();
  ok(names.includes('run_command') && names.includes('search_memory') && names.includes('galaxy'), 'core orbit declared');
  ok(!names.includes('system') && !names.includes('ui'), 'outer stars not declared');
  ok(set.all.some((d) => d.name === 'system'), 'set.all keeps every star');
  const gdef = set.defs.find((d) => d.name === 'galaxy');
  ok(/Outer stars now: .*Senses: system/.test(gdef.description), 'galaxy description carries the star map');

  // search / inspect / use
  let r = await set.run('galaxy', { action: 'search', query: 'connected devices toolchains' });
  ok(/^system \[Senses, outer/.test(r.output), 'search finds a star by what it does');
  r = await set.run('galaxy', { action: 'inspect', tool: 'system' });
  ok(/"what"/.test(r.output), 'inspect shows parameters');
  r = await set.run('galaxy', { action: 'use', tool: 'system', args: { what: 'devices' } });
  ok(r.output === 'sys:devices', 'use runs an outer star');
  r = await set.run('galaxy', { action: 'use', tool: 'system', args: '{"what":"drives"}' });
  ok(r.output === 'sys:drives', 'use accepts JSON-string args');
  ok(g.data.stars.system.uses === 2 && !g.data.stars.galaxy, 'usage recorded for the star, not the galaxy call');
  r = await set.run('system', { what: 'x' });
  ok(r.output === 'sys:x', 'a direct call to an undeclared star still routes');
  await set.run('galaxy', { action: 'use', tool: 'ui' });
  ok(g.data.failures.some((f) => f.tool === 'ui'), 'failure recorded (exit code 1)');
  ok(events.some((e) => e.type === 'galaxy-pulse' && e.tool === 'system'), 'pulse emitted for the view');

  // forge (powershell + node + errors)
  r = await set.run('galaxy', { action: 'forge', name: 'add_numbers', description: 'Adds two numbers a and b and prints the sum.', language: 'powershell',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } }, code: '$a = $env:DUET_ARGS | ConvertFrom-Json\nWrite-Output ($a.a + $a.b)', test_args: { a: 2, b: 40 } });
  ok(/Forged add_numbers v1/.test(r.output) && /exit 0/.test(r.output) && /42/.test(r.output), 'forge powershell + test run');
  set = box.for('head', { workspace: dir });
  r = await set.run('galaxy', { action: 'use', tool: 'add_numbers', args: { a: 1, b: 2 } });
  ok(r.output.trim() === '3' && r.exitCode === 0, 'forged tool usable through the galaxy');
  r = await set.run('galaxy', { action: 'forge', name: 'echo_node', description: 'Echoes its args back as JSON.', language: 'node', code: 'console.log(JSON.stringify(JSON.parse(process.env.DUET_ARGS)))' });
  set = box.for('head', { workspace: dir });
  r = await set.run('echo_node', { hi: 1 });
  ok(r.output.trim() === '{"hi":1}', 'node forged tool');
  r = await set.run('galaxy', { action: 'forge', name: 'run_command', description: 'shadow the shell tool.', code: 'x' });
  ok(r.exitCode === -1 && /built-in/.test(r.output), 'cannot forge over a built-in tool');
  r = await set.run('galaxy', { action: 'forge', name: 'Bad Name', description: 'whatever it does', code: 'x' });
  ok(r.exitCode === -1, 'bad names rejected');
  r = await set.run('galaxy', { action: 'forge', name: 'add_numbers', description: 'Adds two numbers a and b (v2).', language: 'powershell', code: '$a = $env:DUET_ARGS | ConvertFrom-Json\nWrite-Output ($a.a + $a.b + 0)' });
  ok(/v2/.test(r.output) && fs.existsSync(path.join(dir, 'tools', 'add_numbers', 'main.ps1.prev')), 'reforge keeps the previous version');
  const slow = await new Galaxy({ dir, getSettings: () => ({}) }).runForged('add_numbers', { a: 1, b: 1 }, {});
  ok(slow.output.trim() === '2', 'forged tools load from disk in a new Galaxy');

  // gravity
  for (let i = 0; i < 12; i++) await set.run('galaxy', { action: 'use', tool: 'system', args: { what: 'all' } });
  g.rebalance();
  ok(g.data.pinned.system === 'auto', 'gravity pulls a much-used star into the core orbit');
  ok(box.for('head').names().includes('system'), 'pulled-in star is declared');
  g.data.stars.system.scoreAt = Date.now() - 200 * 864e5;
  g.rebalance();
  ok(!g.data.pinned.system, 'an unused star drifts back out');
  await set.run('galaxy', { action: 'pin', tool: 'ui' });
  ok(box.for('head').names().includes('ui'), 'pin by the model');
  await set.run('galaxy', { action: 'unpin', tool: 'ui' });
  ok(!box.for('head').names().includes('ui'), 'unpin');

  // growth
  settings = { galaxyGrowEvery: 2 };
  g.data.sinceGrow = 0; g.data.lastGrow = 0;
  g.noteAnswer();
  ok(!g.growDue(), 'not due before N answers');
  g.noteAnswer();
  await set.run('galaxy', { action: 'use', tool: 'ui' });
  ok(g.growDue(), 'due after N answers with failures');
  let asked = '';
  const res = await g.grow(async (sys, p) => { asked = p; return 'Sure:\n```json\n{"forge":{"name":"ui_fixer","description":"Applies UI changes safely with a retry.","language":"node","code":"console.log(\\"fixed\\")","why":"ui kept failing"}}\n```'; }, box);
  ok(res.forged === 'ui_fixer' && /ui \{\}/.test(asked) && g.forged.get('ui_fixer').by === 'self-grown', 'growth forges a tool from the model\'s answer');
  ok(!g.growDue(), 'growth resets the counter');
  const none = await g.grow(async () => '{"none":"fine as is"}', box);
  ok(/none/.test(none.note), 'growth can decide nothing is needed');
  g.forged.get('ui_fixer').created = new Date(Date.now() - 20 * 864e5).toISOString();
  const pr = await g.grow(async () => '{"none":"x"}', box);
  ok(pr.retired.includes('ui_fixer') && fs.existsSync(path.join(dir, 'retired')), 'unused self-grown tools retire after two weeks');
  ok(parseJson('blah {"a":{"b":1}} trailing }') .a.b === 1, 'parseJson tolerates noise');

  // retire, snapshot, flat
  r = await set.run('galaxy', { action: 'retire', tool: 'echo_node' });
  ok(/Retired/.test(r.output) && !box.for('head').all.some((d) => d.name === 'echo_node'), 'retire a forged tool');
  const snap = g.snapshot(box);
  const st = snap.stars.find((x) => x.name === 'add_numbers');
  ok(st && st.forged && st.constellation === 'Forged' && st.uses >= 1 && snap.events.length > 3, 'snapshot has stars, forged info, events');
  settings = { galaxyMode: 'flat' };
  ok(box.for('head').names().includes('system') && box.for('head').names().includes('add_numbers'), 'flat mode declares everything');
  settings = {};

  // real toolbox
  const real = buildToolbox({ brain: null }).for('head');
  ok(real.names().includes('galaxy') && real.names().includes('job') && real.names().includes('plan') && real.all.some((d) => d.name === 'system'), 'real toolbox: core orbit + galaxy, system reachable');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
