// Endurance (acceptance test R): a defined mixed workload through the real toolbox, governance, memory and stores,
// measuring throughput drift, heap, storage growth and recovery after a restart.
// Run: node test/endurancetest.js            (20 s, the build gate)
//      DUET_ENDURANCE_SEC=1800 node test/endurancetest.js   (a long run; DUET_ENDURANCE_REPORT=<file> writes JSON)
//      DUET_ENDURANCE_MODEL=http://127.0.0.1:8080 ...        (also keeps the model generating the whole time, through its
//                                                             OpenAI-compatible API, and checks it for errors and drift)
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const orch = require(S + 'orchestrator.js');
const { Brain } = require(S + 'brain.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const SEC = Number(process.env.DUET_ENDURANCE_SEC) || 20;
const sizeOf = (d) => { let n = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); n += e.isDirectory() ? sizeOf(p) : fs.statSync(p).size; } } catch { /* gone */ } return n; };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'endurance-'));
  const brain = new Brain(root);
  const sh = orch.sharedOf(brain);
  const owner = sh.governance.owners()[0].id;
  const box = orch.buildToolbox({ brain, artifacts: null });
  const head = box.for('head', { workspace: root, actor: owner });
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(work, `f${i}.txt`), `file ${i}\n`.repeat(50));

  const heap0 = process.memoryUsage().heapUsed;
  const disk0 = sizeOf(root);
  const t0 = Date.now(), until = t0 + SEC * 1000;
  const windows = []; // ops per second, per second
  let ops = 0, errors = 0, cycle = 0, winStart = Date.now(), winOps = 0;
  const lat = [];
  const step = async (fn) => {
    const s = process.hrtime.bigint();
    try { await fn(); } catch (e) { errors++; if (errors < 5) console.error('op failed:', e.message); }
    lat.push(Number(process.hrtime.bigint() - s) / 1e6);
    ops++; winOps++;
    if (Date.now() - winStart >= 1000) { windows.push(winOps / ((Date.now() - winStart) / 1000)); winOps = 0; winStart = Date.now(); }
  };
  // The model arm: one generation after another for the whole run, short and long answers in turn, thinking off.
  const MODEL = process.env.DUET_ENDURANCE_MODEL;
  const gen = [];
  let genErrors = 0;
  const modelLoop = MODEL ? (async () => {
    for (let k = 0; Date.now() < until; k++) {
      const long = k % 3 === 2;
      const t = performance.now();
      try {
        const r = await fetch(`${MODEL.replace(/\/$/, '')}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: long ? `Explain, in about 250 words, how a thermostat keeps a room at temperature (variant ${k}).` : `In one sentence, what is ${k % 40} times ${(k % 13) + 2}?` }], max_tokens: long ? 400 : 60, stream: true, reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } }) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        let first = null, n = 0, buf = '';
        const dec = new TextDecoder();
        for await (const part of r.body) {
          buf += dec.decode(part, { stream: true });
          let j;
          while ((j = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, j).trim(); buf = buf.slice(j + 1);
            if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
            try { const d = JSON.parse(line.slice(5)).choices?.[0]?.delta; if (d?.content || d?.reasoning_content) { if (first == null) first = performance.now(); n++; } } catch { /* partial line */ }
          }
        }
        if (first == null) throw new Error('no tokens');
        const end = performance.now();
        gen.push({ long, ttft: first - t, tps: n > 1 ? (n - 1) / ((end - first) / 1000) : null });
      } catch (e) { genErrors++; if (genErrors < 5) console.error('model request failed:', e.message); }
    }
  })() : null;
  while (Date.now() < until) {
    const i = cycle++;
    await step(() => head.run('read_file', { path: path.join(work, `f${i % 20}.txt`) }));
    await step(() => head.run('list_dir', { path: work }));
    await step(() => head.run('read_file', { path: path.join(work, `missing-${i % 50}.txt`) })); // failures, guard, cool-down
    await step(() => head.run('world', { action: 'observe', subject: `device-${i % 30}`, attribute: 'state', value: i % 3 ? 'on' : 'off', source: 'endurance' }));
    if (i % 5 === 0) await step(() => head.run('world', { action: 'predict', subject: `device-${(i + 1) % 30}`, attribute: 'state', value: 'on', basis: 'pattern' }));
    await step(() => head.run('strategy', { action: 'record', domain: `task-${i % 7}`, strategy: i % 2 ? 'a' : 'b', ok: i % 3 !== 0, ms: 10 }));
    if (i % 10 === 0) await step(() => head.run('creation', { action: 'register', name: `tool-${i % 40}`, kind: 'tool', objective: 'endurance tool', source: `tools/${i % 40}` }));
    if (i % 4 === 0) await step(() => head.run('private_memory', { action: 'save', name: `note-${i % 25}`, body: `private note ${i}` }));
    await step(() => head.run('private_memory', { action: 'search', query: `note ${i % 25}` }));
    if (i % 3 === 0) await step(() => brain.saveMemory({ name: `endurance-${i % 60}`, type: 'project', description: `fact ${i % 60}`, body: `Endurance fact number ${i} about device ${i % 30}.`, scope: ['local'] }, { by: 'duet' }));
    if (i % 25 === 0) await step(async () => { const l = await sh.workers.acquire({ label: 'w', role: `role-${i % 4}`, task: 't', turnId: `turn-${i}` }); l.end({ ok: i % 2 === 0, report: 'r' }); });
    if (i % 50 === 0) await step(() => sh.failures.consolidate());
    if (MODEL && i % 20 === 0) await new Promise((r) => setImmediate(r)); // lets the model arm's stream make progress
  }
  if (modelLoop) await modelLoop;
  const secs = (Date.now() - t0) / 1000;
  if (global.gc) global.gc();
  const heap1 = process.memoryUsage().heapUsed;
  const disk1 = sizeOf(root);
  const tenth = Math.max(1, Math.floor(windows.length / 10));
  const firstRate = median(windows.slice(0, tenth)), lastRate = median(windows.slice(-tenth));
  const latFirst = median(lat.slice(0, Math.floor(lat.length / 10))), latLast = median(lat.slice(-Math.floor(lat.length / 10)));
  const report = {
    seconds: Math.round(secs), ops, opsPerSec: Math.round(ops / secs), errors,
    throughput: { firstTenth: Math.round(firstRate), lastTenth: Math.round(lastRate) },
    medianLatencyMs: { firstTenth: +latFirst.toFixed(2), lastTenth: +latLast.toFixed(2) },
    heapMB: { start: +(heap0 / 2 ** 20).toFixed(1), end: +(heap1 / 2 ** 20).toFixed(1) },
    diskKB: { start: Math.round(disk0 / 1024), end: Math.round(disk1 / 1024), perOpBytes: Math.round((disk1 - disk0) / ops) },
    stores: { failures: sh.failures.list().length, workers: sh.workers.history(1e9).length, memories: brain.listMemories().length, worldSubjects: sh.world.subjects().length },
  };
  let modelDrift = null;
  if (MODEL) {
    const longs = gen.filter((g) => g.long && g.tps), shorts = gen.filter((g) => !g.long);
    const part = (a, last) => { const k = Math.max(1, Math.floor(a.length / 5)); return last ? a.slice(-k) : a.slice(0, k); };
    modelDrift = {
      requests: gen.length, errors: genErrors,
      tokPerSec: { firstFifth: +median(part(longs, false).map((g) => g.tps)).toFixed(1), lastFifth: +median(part(longs, true).map((g) => g.tps)).toFixed(1) },
      ttftMs: { firstFifth: Math.round(median(part(shorts, false).map((g) => g.ttft))), lastFifth: Math.round(median(part(shorts, true).map((g) => g.ttft))) },
    };
    report.model = modelDrift;
  }
  console.log(JSON.stringify(report, null, 1));
  if (process.env.DUET_ENDURANCE_REPORT) fs.writeFileSync(process.env.DUET_ENDURANCE_REPORT, JSON.stringify({ at: new Date().toISOString(), node: process.version, ...report }, null, 1));

  ok(errors === 0 && ops > 500, `${ops} operations in ${report.seconds} s without an error (${report.opsPerSec}/s)`);
  ok(latLast < Math.max(3 * latFirst, latFirst + 5), `no latency drift: median ${latFirst.toFixed(2)} → ${latLast.toFixed(2)} ms`);
  ok(heap1 - heap0 < 200 * 2 ** 20, `heap stays bounded (${report.heapMB.start} → ${report.heapMB.end} MB)`);
  ok(report.diskKB.perOpBytes < 4096, `storage grows ${report.diskKB.perOpBytes} bytes per operation (the audit log, mostly)`);
  ok(report.stores.failures <= 1000 && report.stores.workers <= 200 && report.stores.memories <= 60 && report.stores.worldSubjects <= 30, 'capped stores stay within their caps; repeated writes update rather than grow');
  ok(sh.governance.verify().ok, 'the audit chain still verifies after the run');
  if (modelDrift) {
    ok(modelDrift.errors === 0 && modelDrift.requests >= 3, `the model answered ${modelDrift.requests} requests without an error`);
    ok(modelDrift.tokPerSec.lastFifth >= 0.7 * modelDrift.tokPerSec.firstFifth, `generation speed holds: ${modelDrift.tokPerSec.firstFifth} → ${modelDrift.tokPerSec.lastFifth} tok/s`);
    ok(modelDrift.ttftMs.lastFifth <= Math.max(2 * modelDrift.ttftMs.firstFifth, modelDrift.ttftMs.firstFifth + 500), `first-token time holds: ${modelDrift.ttftMs.firstFifth} → ${modelDrift.ttftMs.lastFifth} ms`);
  }

  // recovery: a restart reads back the same state
  const before = { creations: sh.creations.list().length, strategies: sh.strategies.domains().length, world: sh.world.subjects().length, priv: sh.privateMemory.list(owner).length };
  orch.setFaults({}); // clears the shared cache: everything is loaded again from disk
  const sh2 = orch.sharedOf(new Brain(root));
  const after = { creations: sh2.creations.list().length, strategies: sh2.strategies.domains().length, world: sh2.world.subjects().length, priv: sh2.privateMemory.list(owner).length };
  ok(JSON.stringify(before) === JSON.stringify(after) && Object.values(sh2.health).every((h) => h.ok), `restart recovers the same state (${JSON.stringify(after)})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
