// Three-pass recall (directive section 7): 1 direct (keyword/semantic), 2 cross-linked context, 3 historical /
// contradictory / relational. Run: node test/recalltest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Brain } = require(S + 'brain.js');
const { Strand } = require(S + 'strand.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-'));
  const brain = new Brain(dir);
  const all = ['claude', 'gemini', 'local'];
  brain.saveMemory({ name: 'engine-server-port', description: 'Engine server port', body: 'The PolyStrata engine server for Duet listens locally on port 8080. See [[engine-launch-flags]].', type: 'project', scope: all }, { by: 'user' });
  brain.saveMemory({ name: 'engine-launch-flags', description: 'How the engine is started', body: 'Launch with --kv fp16 and --threads 10.', type: 'project', scope: all }, { by: 'user' });
  brain.saveMemory({ name: 'engine-moved', description: 'Note after the reinstall', body: 'After the reinstall the Duet engine server answers locally on port 8081 instead.', type: 'project', scope: all }, { by: 'local' });
  brain.saveMemory({ name: 'garden', description: 'Garden', body: 'Tomatoes need six hours of sun.', type: 'project', scope: all }, { by: 'user' });

  const settings = { memoryWeightVector: 0, memoryMode: 'recall', memoryRecallK: 1 };
  const st = new Strand({ brain, llama: null, getSettings: () => settings });
  brain.strand = st;

  const hits = await st.recall('engine server port');
  const by = new Map(hits.map((h) => [h.m.name, h]));
  ok(hits[0]?.pass === 1, 'pass 1: the direct hit comes first and is labelled pass 1');
  ok(by.get('engine-launch-flags')?.pass === 2, 'pass 2: the memory it links to comes in as context');
  const other = hits[0].m.name === 'engine-server-port' ? 'engine-moved' : 'engine-server-port';
  ok(by.get(other)?.pass === 3 && /contradicts/.test(by.get(other).via), 'pass 3: a memory that gives the port a different value comes in, marked as a contradiction');
  ok(hits[0].conflicts?.some((c) => c.with === other && c.term === 'port'), 'the direct hit carries the conflict');
  ok(!by.has('garden'), 'unrelated memories stay out');

  settings.memoryRecallPasses = 1;
  const one = await st.recall('engine server port');
  ok(one.every((h) => h.pass === 1), 'with passes set to 1 only direct hits come back');
  settings.memoryRecallPasses = 3;

  const block = await st.recallBlock('engine server port');
  ok(/conflict/i.test(block) && /8080/.test(block) && /8081/.test(block), 'the recalled text tells the model about the conflict and both values');

  try { st.stopEmbed?.(); } catch { /* none */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
