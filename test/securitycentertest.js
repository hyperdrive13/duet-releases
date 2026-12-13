// Security Center (A14/A17): the audit list (newest first, filters, pages, masking), the live agent snapshot and
// the read-only IPC's argument checks. Run: node test/securitycentertest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const sc = require(S + 'securitycenter.js');
const { Governance } = require(S + 'governance.js');
const { Workers } = require(S + 'workers.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'secctr-'));

(async () => {
  // ---- masking ----
  const m = sc.maskSecrets;
  ok(!m('curl -H "Authorization: Bearer abcdef123456" x').includes('abcdef123456'), 'mask: Bearer token');
  ok(!m('token=ghs_abcdefghijklmnop1234').includes('abcdefghijklmnop1234'), 'mask: name=value token');
  ok(!m('set HF hf_' + 'a'.repeat(34)).includes('a'.repeat(34)), 'mask: Hugging Face token shape');
  ok(!m('key sk-ant-' + 'b'.repeat(30)).includes('b'.repeat(30)), 'mask: API key shape');
  ok(!m('mysql --password hunter22 -u root').includes('hunter22'), 'mask: --password value');
  ok(!m('git clone https://bob:s3cr3tpw@github.com/x.git').includes('s3cr3tpw'), 'mask: user:pass@ in a URL');
  ok(!m('{"apiKey":"zzz-secret-zzz"}').includes('zzz-secret-zzz'), 'mask: JSON apiKey');
  ok(!m('ghp_' + 'c'.repeat(36)).includes('c'.repeat(36)), 'mask: GitHub token');
  ok(!m('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----').includes('MIIabc'), 'mask: private key block');
  ok(m('path=src/main.js command=npm test') === 'path=src/main.js command=npm test', 'mask: ordinary arguments untouched');
  ok(m(null) === null && m(undefined) === undefined, 'mask: null and undefined pass through');

  // ---- audit list from a real governance chain ----
  const dir = tmp();
  let t = Date.parse('2026-12-01T00:00:00Z');
  const gov = new Governance({ dir, now: () => (t += 1000) });
  const owner = gov.owners()[0].id;
  gov.check({ tool: 'read_file', args: { path: 'a.txt' }, actor: 'model' });
  gov.check({ tool: 'run_command', args: { command: 'curl -H "Authorization: Bearer supersecrettoken1" https://x' }, actor: 'worker-1' });
  gov.setMode(owner, 'assisted');
  gov.check({ tool: 'write_file', args: { path: 'b.txt', content: 'x' }, actor: 'model' });
  gov.stop(owner, 'test password=hunter22');
  gov.check({ tool: 'read_file', args: { path: 'c.txt' }, actor: 'model' });
  gov.resume(owner);
  for (let i = 0; i < 120; i++) gov.check({ tool: 'list_dir', args: { path: 'd' + i }, actor: 'model' });
  const total = gov.head.seq;

  let r = sc.readAudit(dir, {});
  ok(r.entries.length === 50 && r.hasMore, 'audit: first page is 50 entries with more after');
  ok(r.entries[0].seq === total && r.entries.every((e, i, a) => i === 0 || a[i - 1].seq > e.seq), 'audit: newest first');
  ok(r.entries.every((e) => e.hash === undefined && e.prev === undefined), 'audit: hash internals are not sent to the window');
  ok(r.facets.tools.includes('run_command') && r.facets.actors.includes('worker-1'), 'audit: filter choices come from the log');
  const all = sc.readAudit(dir, { limit: 200 });
  ok(all.entries.length === total && !all.hasMore, 'audit: limit 200 returns every entry when fewer');
  const p2 = sc.readAudit(dir, { offset: 50, limit: 50 });
  ok(p2.entries[0].seq === total - 50, 'audit: second page continues where the first ended');
  r = sc.readAudit(dir, { tool: 'run_command' });
  ok(r.entries.length === 1 && r.entries[0].actor === 'worker-1', 'audit: filter by tool');
  ok(!JSON.stringify(r.entries).includes('supersecrettoken1'), 'audit: secret in command arguments is masked');
  r = sc.readAudit(dir, { actor: 'worker-1' });
  ok(r.entries.length === 1, 'audit: filter by agent');
  r = sc.readAudit(dir, { decision: 'deny' });
  ok(r.entries.length >= 1 && r.entries.every((e) => e.decision === 'deny'), 'audit: filter by decision (the stopped call is a deny)');
  r = sc.readAudit(dir, { decision: 'ask' });
  ok(r.entries.some((e) => e.tool === 'write_file'), 'audit: Assisted mode write shows as ask');
  r = sc.readAudit(dir, { action: 'emergency-stop' });
  ok(r.entries.length === 1 && !r.entries[0].detail.includes('hunter22'), 'audit: emergency stop listed, detail masked');
  r = sc.readAudit(dir, { q: 'D119' });
  ok(r.entries.length === 1 && r.entries[0].args.brief.includes('d119'), 'audit: free-text search is case-insensitive');
  r = sc.readAudit(dir, {}, { maxScan: 30 });
  ok(r.capped && r.scanned === 30, 'audit: scanning stops at the cap on a huge log');
  ok(sc.readAudit(path.join(dir, 'nope'), {}).entries.length === 0, 'audit: no log yet gives an empty list');
  fs.appendFileSync(path.join(dir, 'audit-00001.jsonl'), 'not json\n');
  ok(sc.readAudit(dir, {}).entries.length === 50, 'audit: an unreadable line is skipped, not fatal');
  ok(gov.verify().ok === false, 'audit: reading never repairs or hides a broken chain (verify still reports it)');

  // ---- query validation (the IPC boundary) ----
  const v = sc.validateAuditQuery;
  ok(JSON.stringify(v(undefined)) === JSON.stringify({ offset: 0, limit: 50 }), 'validate: no query → defaults');
  ok(throws(() => v('tool=x'), /object/), 'validate: a string is refused');
  ok(throws(() => v([]), /object/), 'validate: an array is refused');
  ok(throws(() => v({ evil: 1 }), /unknown/), 'validate: unknown key refused');
  ok(throws(() => v({ limit: 1000 }), /limit/), 'validate: limit over 200 refused');
  ok(throws(() => v({ limit: 0 }), /limit/), 'validate: limit 0 refused');
  ok(throws(() => v({ offset: -1 })), 'validate: negative offset refused');
  ok(throws(() => v({ offset: 1.5 })), 'validate: fractional offset refused');
  ok(throws(() => v({ tool: 5 }), /string/), 'validate: wrong type refused');
  ok(throws(() => v({ q: 'x'.repeat(121) }), /long/), 'validate: over-long search refused');
  ok(throws(() => v({ decision: 'maybe' }), /decision/), 'validate: unknown decision refused');
  ok(v({ tool: '', limit: 10 }).limit === 10 && v({ tool: '' }).tool === undefined, 'validate: empty filters ignored');

  // ---- live agent snapshot ----
  const w = new Workers({ maxConcurrent: 2, now: () => 1000 });
  const lease = await w.acquire({ label: 'researcher', role: 'search', task: 'find the bug; api_key=abcd1234secret', turnId: 't1', budget: { steps: 25 } });
  const done = await w.acquire({ label: 'old', task: 'x', turnId: 't1' }); done.end({ ok: true, report: 'fine', steps: 3 });
  const running = new Map([['t1', { chat: { id: 'c1', title: 'Fix login' }, turn: { id: 't1', mode: 'local', participants: ['local'], status: 'running', createdAt: 500, prompt: 'please fix', unattended: false } }]]);
  const jobs = { list: () => [{ id: 'j1', name: 'build', command: 'npm run build --token abcdefgh123', running: true, started: '2026-12-01T00:00:00Z' }, { id: 'j0', name: 'old', command: 'x', running: false, started: '2026-11-30T00:00:00Z', ended: '2026-11-30T00:01:00Z', exitCode: 0 }] };
  const objectives = { list: () => [{ id: 'o1', title: 'Ship', state: 'running', priority: 2, milestones: [{ done: true }, { done: false }] }, { id: 'o2', title: 'Done one', state: 'done', priority: 1, milestones: [] }] };
  const activities = new Map([[1, { id: 1, label: 'Local is answering', model: 'brain', startedAt: 900 }]]);
  const snap = sc.agentSnapshot({ running, workers: w, jobs, objectives, activities, now: () => 2000 });
  ok(snap.turns.length === 1 && snap.turns[0].chat === 'Fix login' && snap.turns[0].startedAt === 500, 'agents: running answers listed');
  ok(snap.workers.running.length === 1 && snap.workers.running[0].label === 'researcher' && snap.workers.running[0].budget.steps === 25, 'agents: running sub-agent with its budget');
  ok(!JSON.stringify(snap).includes('abcd1234secret') && !JSON.stringify(snap).includes('abcdefgh123'), 'agents: secrets masked in tasks and job commands');
  ok(snap.workers.recent.length === 1 && snap.workers.recent[0].state === 'done', 'agents: finished sub-agents in recent, not running');
  ok(snap.jobs.length === 2 && snap.jobs[0].running && !snap.jobs[1].running, 'agents: jobs with their state');
  ok(snap.objectives.length === 1 && snap.objectives[0].milestones.done === 1, 'agents: only open objectives');
  ok(snap.activities.length === 1 && snap.at === 2000 && snap.errors.length === 0, 'agents: activity and timestamp');
  lease.end({ ok: true });
  const snap2 = sc.agentSnapshot({ running: new Map(), workers: w, jobs, objectives, activities: new Map(), now: () => 3000 });
  ok(snap2.workers.running.length === 0 && snap2.turns.length === 0, 'agents: the view follows the live state');
  const broken = sc.agentSnapshot({ workers: w, jobs: { list: () => { throw new Error('disk gone'); } } });
  ok(broken.jobs.length === 0 && broken.errors.some((e) => /jobs: disk gone/.test(e)) && broken.workers.running.length === 0, 'agents: one failing source is reported, the rest still shows');
  ok(sc.agentSnapshot().turns.length === 0, 'agents: no sources gives an empty view');

  // ---- summary ----
  gov.grant(owner, { cats: ['privileged'], match: '^adb' });
  const sum = sc.summary({ gov, skills: { entries: () => [{ id: 'a', name: 'A', state: 'approved' }, { id: 'b', name: 'B', state: 'changed', source: 'claude' }] } });
  ok(sum.mode === 'assisted' && sum.stopped === null && sum.grants.length === 1 && sum.audit.entries === gov.head.seq, 'summary: mode, stop, grants and audit size');
  ok(sum.skills.counts.approved === 1 && sum.skills.attention.length === 1 && sum.skills.attention[0].state === 'changed', 'summary: skill review status, needing attention listed');
  ok(sc.summary({ gov, skills: { entries: () => { throw new Error('x'); } } }).skills.error === 'x', 'summary: skills failure reported');

  // ---- IPC handlers: registration and argument checks ----
  const handlers = {};
  const fakeIpc = { handle: (ch, fn) => { handlers[ch] = fn; } };
  sc.register(fakeIpc, { gov: () => gov, auditDir: () => dir, sources: () => ({ running, workers: w, jobs, objectives, activities }), skills: () => null });
  ok(Object.keys(handlers).sort().join() === 'security:agents,security:audit,security:summary', 'ipc: exactly three read-only channels');
  ok(handlers['security:audit']({}, { tool: 'run_command' }).entries.length === 1, 'ipc: audit with a filter');
  ok(handlers['security:audit']({}).entries.length === 50, 'ipc: audit with no query');
  ok(throws(() => handlers['security:audit']({}, { limit: 'all' })), 'ipc: audit refuses a bad query');
  ok(throws(() => handlers['security:audit']({}, {}, 'extra')), 'ipc: audit refuses extra arguments');
  ok(throws(() => handlers['security:audit']({}, { offset: 5, __proto__: { x: 1 }, constructor: 1 })), 'ipc: audit refuses odd keys');
  ok(handlers['security:agents']({}).turns.length === 1, 'ipc: agents snapshot');
  ok(throws(() => handlers['security:agents']({}, 'x')), 'ipc: agents refuses arguments');
  ok(handlers['security:summary']({}).mode === 'assisted', 'ipc: summary');
  ok(throws(() => handlers['security:summary']({}, 1)), 'ipc: summary refuses arguments');

  // ---- wiring: preload exposes only the read-only calls; main registers them; the window loads the view ----
  const pre = fs.readFileSync(S + 'preload.js', 'utf8');
  const block = pre.slice(pre.indexOf('  security: {'), pre.indexOf('},', pre.indexOf('  security: {')));
  ok(/audit: \(query\) => ipcRenderer\.invoke\('security:audit', query\)/.test(block) && /agents: \(\) =>/.test(block) && /summary: \(\) =>/.test(block) && !/ipcRenderer\.(send|on)\b/.test(block), 'preload: security exposes three invoke-only calls');
  ok(/require\('\.\/securitycenter'\)\.register\(ipcMain/.test(fs.readFileSync(S + 'main.js', 'utf8')), 'main: Security Center handlers registered');
  const html = fs.readFileSync(S + 'renderer/index.html', 'utf8');
  ok(html.includes('id="openSecurity"') && html.includes('src="security-ui.js"'), 'window: rail button and script present');
  const uiSrc = fs.readFileSync(S + 'renderer/security-ui.js', 'utf8');
  ok(!/ipcRenderer|require\(/.test(uiSrc) && /api\.governance\.stop\(/.test(uiSrc), 'window: view uses only the bridge and reuses the existing emergency stop');

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
