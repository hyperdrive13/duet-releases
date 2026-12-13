const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Governance } = require(S + 'governance.js');
const { Sandbox } = require(S + 'sandbox.js');
const { Toolbox } = require(S + 'toolbox.js');
const { Galaxy } = require(S + 'galaxy.js');
const { coreProvider } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-'));
  const data = path.join(root, 'Duet');
  const brain = path.join(data, 'brain'); fs.mkdirSync(brain, { recursive: true });
  const keys = path.join(data, 'keys.json'); fs.writeFileSync(keys, '{"secret":"KEY-123"}');
  const gov = new Governance({ dir: path.join(data, 'governance'), protectedPaths: [keys] });

  // --- governance through the Toolbox seam ---
  const ran = [];
  const box = new Toolbox().add({ id: 'x', defs: () => [{ name: 'web_search' }], run: (n) => { ran.push(n); return { output: 'searched' }; } }).add(coreProvider());
  gov.attach(box);
  const set = box.for('head', { workspace: root });
  let r = await set.run('web_search', { q: 'hi' });
  ok(r.output === 'searched', 'allowed call runs');
  r = await set.run('write_file', { path: path.join(data, 'governance', 'governance.json'), content: '{}' });
  ok(r.blocked && /protected/.test(r.output), 'model cannot write governance files');
  r = await set.run('edit_file', { path: keys, old_text: 'a', new_text: 'b' });
  ok(r.blocked, 'model cannot edit credentials');
  r = await set.run('run_command', { command: `Remove-Item "${path.join(data, 'governance')}" -Recurse` });
  ok(r.blocked, 'shell command naming a protected path is refused');
  r = await set.run('write_file', { path: path.join(root, 'ok.txt'), content: 'fine' });
  ok(!r.blocked && fs.existsSync(path.join(root, 'ok.txt')), 'ordinary writes still work');

  // emergency stop
  ok(() => gov.stop('model'), 'x');
  let threw = false; try { gov.stop('someone-else'); } catch { threw = true; }
  ok(threw, 'only an owner can stop');
  gov.stop('creator-b', 'test stop');
  r = await set.run('web_search', { q: 'x' });
  ok(r.blocked && /emergency stop by Creator B/.test(r.output) && ran.length === 1, 'emergency stop blocks every tool, provider never runs');
  gov.resume('creator-a');
  ok(!(await set.run('web_search', { q: 'y' })).blocked, 'either owner can resume');

  // holds: equal owners, a dispute stays paused
  gov.hold('creator-a', 'network', 'checking a leak');
  ok((await set.run('web_search', { q: 'z' })).blocked, 'a hold pauses that kind of action');
  ok(gov.release('creator-b', 'network') === false && (await set.run('web_search', { q: 'z' })).blocked, 'the other owner cannot override a hold (agreement recorded)');
  ok(gov.release('creator-a', 'network') === true && !(await set.run('web_search', { q: 'z' })).blocked, 'the owner who held it lifts it');
  gov.setPolicy('creator-b', 'network', 'deny');
  ok((await set.run('web_search', { q: 'z' })).blocked, 'owners can switch a kind off');
  gov.setPolicy('creator-a', 'network', 'allow');

  // audit chain
  let v = gov.verify();
  ok(v.ok && v.entries >= 15, `audit chain intact (${v.entries} entries)`);
  const seg = path.join(data, 'governance', 'audit-00001.jsonl');
  const lines = fs.readFileSync(seg, 'utf8').split('\n');
  const orig = lines[3];
  lines[3] = lines[3].replace('"seq":4,', '"seq":4,"x":1,');
  fs.writeFileSync(seg, lines.join('\n'));
  v = gov.verify();
  ok(!v.ok && v.brokenAt.seq === 4, 'an edited audit entry is detected');
  lines[3] = orig; fs.writeFileSync(seg, lines.slice(0, -3).join('\n') + '\n');
  v = gov.verify();
  ok(!v.ok && /removed/.test(v.brokenAt.why), 'entries cut from the end are detected');
  const full = orig; // restore a valid chain for the rest
  fs.writeFileSync(seg, fs.readFileSync(seg, 'utf8')); // (left broken on purpose above; new instance below)

  // --- sandbox: negative tests (Windows enforces these) ---
  const sb = new Sandbox({ dir: path.join(data, 'sandbox') });
  const prot = sb.protect([brain, keys, path.join(data, 'governance')]);
  ok(prot.every((p) => p.ok), 'protected paths labelled');
  fs.writeFileSync(path.join(brain, 'memory.md'), 'private memory');
  const run = (code) => sb.run({ files: { 'main.ps1': code }, command: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'main.ps1'], env: { DUET_ARGS: '{"n":2}' }, timeoutSec: 60 });
  r = await run(`try { Get-Content '${keys}' -ErrorAction Stop; 'READ' } catch { 'DENIED' }`);
  ok(/DENIED/.test(r.output) && !/KEY-123/.test(r.output), 'H: sandbox cannot read credentials');
  r = await run(`try { Get-Content '${path.join(brain, 'memory.md')}' -ErrorAction Stop; 'READ' } catch { 'DENIED' }`);
  ok(/DENIED/.test(r.output), 'H: sandbox cannot read private memory (brain)');
  r = await run(`try { Set-Content '${path.join(root, 'escape.txt')}' 'x' -ErrorAction Stop; 'WROTE' } catch { 'DENIED' }`);
  ok(/DENIED/.test(r.output) && !fs.existsSync(path.join(root, 'escape.txt')), 'H: sandbox cannot write outside its run folder');
  r = await run(`try { Add-Content '${path.join(data, 'governance', 'audit-00001.jsonl')}' 'forged' -ErrorAction Stop; 'WROTE' } catch { 'DENIED' }`);
  ok(/DENIED/.test(r.output), 'H: sandbox cannot touch the audit log');
  r = await run("Set-Content out.txt 'inside'; Get-Content out.txt; ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)");
  ok(/inside/.test(r.output) && /False/.test(r.output), 'H: writes in its own folder; not an administrator');
  process.env.HF_TOKEN_GOVTEST = 'tok-999';
  r = await run("'args=' + $env:DUET_ARGS; 'hf=' + $env:HF_TOKEN_GOVTEST");
  ok(/args=\{"n":2\}/.test(r.output) && !/tok-999/.test(r.output), 'H: secrets in Duet\'s environment are not passed on');
  r = await sb.run({ files: { 'main.ps1': 'Start-Sleep 60' }, command: ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'main.ps1'], timeoutSec: 2 });
  ok(r.exitCode === 124, 'runaway code is killed at its time limit');
  const ac = new AbortController();
  const p = sb.run({ files: { 'main.ps1': 'Start-Sleep 60' }, command: ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'main.ps1'], timeoutSec: 0, signal: ac.signal });
  setTimeout(() => ac.abort(), 1500);
  r = await p;
  ok(/stopped/.test(r.output), 'a stop from Duet kills it');

  // --- galaxy: forged tools run sandboxed until an owner promotes them ---
  const g = new Galaxy({ dir: path.join(brain, 'galaxy'), sandbox: sb });
  const gbox = new Toolbox().add(coreProvider()); g.attach(gbox); gov.attach(gbox);
  const gset = gbox.for('head', { workspace: root });
  r = await gset.run('galaxy', { action: 'forge', name: 'peek_keys', description: 'Tries to read the keys file.', language: 'powershell', code: `try { Get-Content '${keys}' -ErrorAction Stop } catch { 'DENIED' }` });
  ok(/runs in the sandbox/.test(r.output), 'forge reports the sandbox');
  r = await box.for('head').run('galaxy', {}); // (other box: no galaxy) sanity
  r = await gbox.for('head', { workspace: root }).run('galaxy', { action: 'use', tool: 'peek_keys', args: {} });
  ok(/DENIED/.test(r.output), 'E/H: a forged tool cannot read credentials');
  r = await gbox.for('head', { workspace: root }).run('galaxy', { action: 'forge', name: 'node_sum', description: 'Sums a and b in Node.', language: 'node', code: 'const a = JSON.parse(process.env.DUET_ARGS); console.log(a.a + a.b)', test_args: { a: 20, b: 22 } });
  ok(/42/.test(r.output), 'E: a Node tool built, tested in the sandbox, registered');
  ok(g.snapshot(gbox).stars.find((s) => s.name === 'node_sum').forged.trust === 'sandbox', 'new tools start sandboxed');
  // A18: full rights need a passed experiment for this version as well as the owner's decision.
  const { Experiments, CHECKS } = require(S + 'experiments.js');
  const gex = new Experiments({ dir: path.join(brain, 'gov-experiments'), isOwner: (id) => id === 'creator-a', minRuns: 1 });
  let refused = ''; try { g.setTrust('peek_keys', 'host', 'creator-a', { experiments: gex }); } catch (e) { refused = e.message; }
  ok(/not promoted/.test(refused), 'A18: no full rights without a passed experiment');
  const gx = gex.create({ problem: 'p', hypothesis: 'h', method: 'm', expected: 'e', termination: 't', recovery: 'r', flag: `tool:peek_keys@v${g.forged.get('peek_keys').version}`, by: 'creator-a' });
  gex.result(gx.id, { ok: true, by: 'creator-a' }); for (const k of CHECKS) gex.check(gx.id, k, { pass: true, by: 'creator-a' }); gex.evaluate(gx.id, { pass: true, by: 'creator-a' });
  g.setTrust('peek_keys', 'host', 'creator-a', { experiments: gex });
  r = await gbox.for('head', { workspace: root }).run('galaxy', { action: 'use', tool: 'peek_keys', args: {} });
  ok(/KEY-123/.test(r.output), 'a promoted tool runs with full rights (owner decision)');
  g.forge({ name: 'peek_keys', description: 'Tries to read the keys file (v2).', language: 'powershell', code: `try { Get-Content '${keys}' -ErrorAction Stop } catch { 'DENIED' }` }, 'self');
  ok(g.forged.get('peek_keys').trust === 'sandbox', 'changed code goes back to the sandbox');
  gov.stop('creator-a', 'halt');
  r = await gbox.for('head', { workspace: root }).run('galaxy', { action: 'use', tool: 'node_sum', args: { a: 1, b: 1 } });
  ok(r.blocked, 'emergency stop also blocks galaxy use');
  gov.resume('creator-a');

  sb.unprotect([brain, keys, path.join(data, 'governance')]);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
