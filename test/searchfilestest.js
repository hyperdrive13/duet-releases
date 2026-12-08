// search_files: finds text, filters by glob, never reads into folders the model may not read (at any depth),
// and reports bad input clearly. Run: node test/searchfilestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'), path = require('path'), os = require('os');
const { executeTool, setReadGuard } = require(S + 'local.js');
const { Governance } = require(S + 'governance.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-search-'));
  const w = (rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  w('src/a.js', 'const turbo = 1;\nfunction boost() {}\n');
  w('src/b.txt', 'turbo notes\n');
  w('node_modules/x/index.js', 'turbo inside node_modules\n');
  w('brain/private/secret.md', 'turbo private fact\n');
  w('evaluator/held.json', '{"turbo": "held-out"}\n');
  const gov = new Governance({ dir: path.join(os.tmpdir(), `duet-search-gov-${process.pid}`), secretPaths: [path.join(root, 'brain', 'private'), path.join(root, 'evaluator')] });
  setReadGuard((p) => gov.isSecretPath(p));
  const run = (args) => executeTool('search_files', args, { workspace: root });

  let r = await run({ pattern: 'turbo' });
  ok(/a\.js:1:/.test(r.output) && /b\.txt:1:/.test(r.output), 'finds the text, with file and line');
  ok(!/node_modules/.test(r.output), 'skips node_modules');
  ok(!/private fact|held-out/.test(r.output), 'never reads into private memory or the evaluator, even when they are below the folder searched');
  r = await run({ pattern: 'turbo', path: path.join(root, 'brain', 'private') });
  ok(r.exitCode === -1 && !/private fact/.test(r.output), 'searching a secret folder directly is refused');
  r = await run({ pattern: 'turbo', glob: '*.js' });
  ok(/a\.js/.test(r.output) && !/b\.txt/.test(r.output), 'a glob filters file names');
  r = await run({ pattern: 'boo+st', regex: true });
  ok(/a\.js:2:/.test(r.output), 'regex search works');
  r = await run({ pattern: '(', regex: true });
  ok(r.exitCode === 1 && /Invalid regex/.test(r.output), 'a bad regex is reported, not thrown');
  r = await run({ pattern: 'x', path: path.join(root, 'nope') });
  ok(r.exitCode === 1 && /not found/i.test(r.output), 'a missing folder is reported');
  r = await run({});
  ok(r.exitCode === 1 && /pattern/.test(r.output), 'a missing pattern is reported');
  for (let i = 0; i < 30; i++) w(`many/f${i}.txt`, 'turbo\n');
  r = await run({ pattern: 'turbo', path: path.join(root, 'many'), max: 5 });
  ok(r.output.split('\n').filter((l) => /:1:/.test(l)).length === 5 && /first 5 matches/.test(r.output), 'stops at max and says so');

  setReadGuard(null);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* in use */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
