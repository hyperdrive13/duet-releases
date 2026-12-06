// The context compiler (directive section 9): per-turn context from relevant sources under a budget, with
// priorities, deduplication, temporal priority, evidence labels and a manifest. Run: node test/contexttest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { compile } = require(S + 'contextcompiler.js');
const { World } = require(S + 'world.js');
const { Failures } = require(S + 'failures.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const long = (w, n) => Array(n).fill(w).join(' ');
  let r = compile({ budget: 400, sections: [
    { id: 'private', title: 'Private', priority: 1, items: [{ text: 'P1 owner fact' }] },
    { id: 'recall', title: 'Memories', priority: 2, items: [{ text: `R1 ${long('alpha', 20)}` }, { text: `R2 ${long('beta', 20)}` }] },
    { id: 'world', title: 'World', priority: 5, items: [{ text: `W1 ${long('gamma', 40)}` }] },
  ] });
  ok(r.text.length <= 400 + 120, `the budget holds (${r.text.length} chars for a 400 budget, headings included)`);
  ok(/P1/.test(r.text) && /R1/.test(r.text) && !/W1/.test(r.text), 'higher priority goes in first; the lowest is dropped when the budget runs out');
  ok(r.manifest.find((m) => m.id === 'world').dropped === 1 && r.manifest.find((m) => m.id === 'private').items === 1, 'the manifest says what went in and what was dropped');

  // deduplication across sections
  r = compile({ budget: 4000, sections: [
    { id: 'recall', title: 'Memories', priority: 2, items: [{ text: 'Use the project gradle wrapper, not gradle.' }] },
    { id: 'failures', title: 'Lessons', priority: 3, items: [{ text: 'use the project Gradle wrapper,  not gradle' }, { text: 'Check the network first' }] },
  ] });
  ok((r.text.match(/wrapper/gi) || []).length === 1 && /network/.test(r.text) && r.manifest.find((m) => m.id === 'failures').duplicates === 1, 'the same fact from two sources appears once');

  // temporal priority inside a section, and per-section caps
  r = compile({ budget: 4000, sections: [{ id: 'world', title: 'World', priority: 1, max: 2, items: [{ text: 'old', at: 1 }, { text: 'newest', at: 3 }, { text: 'newer', at: 2 }] }] });
  ok(/newest[\s\S]*newer/.test(r.text) && !/old/.test(r.text), 'newer items first; a section cap keeps only the best few');
  ok(compile({ budget: 4000, sections: [{ id: 'x', title: 'X', priority: 1, items: [] }] }).text === '', 'empty sections leave nothing');
  r = compile({ budget: 4000, sections: [{ id: 'w', title: 'World', priority: 1, items: [{ text: 'router ip 192.168.0.1', source: 'ipconfig' }] }] });
  ok(/\(ipconfig\)/.test(r.text), 'evidence: each item keeps its source');
  r = compile({ budget: 4000, sections: [{ id: 'reg', title: '', priority: 0, raw: '## Registry\nhead: working\n\n' }, { id: 'a', title: 'A', priority: 1, items: [{ text: 'x' }] }] });
  ok(r.text.startsWith('## Registry') && /## A/.test(r.text), 'pre-built blocks pass through as they are');

  // relevance from the world model and failure records: only what the message is about
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-'));
  const w = new World({ dir });
  w.observe('phone', 'android', '15', { source: 'adb getprop' });
  w.observe('router', 'ip', '192.168.0.1', { source: 'ipconfig' });
  w.assume('phone', 'bootloader', 'locked', { why: 'stock phone' });
  const rel = w.relevant('flash a new rom on my phone', 5);
  ok(rel.length === 2 && rel.every((x) => /phone/.test(x.text)) && rel.some((x) => /assumption/.test(x.text)) && rel[0].source, `world facts about what the message mentions, labelled (${rel.map((x) => x.text).join(' | ')})`);
  ok(w.relevant('write a poem', 5).length === 0, 'nothing when the message is about something else');
  const f = new Failures({ dir: path.join(dir, 'f'), remember: () => {} });
  const rec = f.record({ name: 'run_command', args: { command: 'fastboot flash boot boot.img' }, output: 'fastboot: not recognized', exitCode: 1 });
  f.lesson(rec.id, { rootCause: 'platform tools not installed', lesson: 'Install Google.PlatformTools before fastboot' });
  f.record({ name: 'fetch_url', args: { url: 'https://x' }, output: 'ENOTFOUND', exitCode: 1 });
  const fl = f.relevant('fastboot flash the boot image', 3);
  ok(fl.length === 1 && /PlatformTools/.test(fl[0].text), 'failure lessons that match the message (only ones with a lesson)');

  // integration: a turn's context for the local model is compiled, and the manifest is kept on the entry
  try {
    const orch = require(S + 'orchestrator.js');
    ok(typeof orch.compileTurnContext === 'function', 'the turn uses the compiler');
    const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-box-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
    const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false, strand: null };
    const sh = orch.sharedOf(brain);
    sh.world.observe('phone', 'android', '15', { source: 'adb getprop' });
    const c = await orch.compileTurnContext({ brain, body: 'flash my phone', chatId: 'c1', actor: null, settings: { contextBudgetTokens: 800 } });
    ok(/android/.test(c.text) && c.manifest.some((m) => m.id === 'world' && m.items === 1), 'world facts reach the turn, with a manifest');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
