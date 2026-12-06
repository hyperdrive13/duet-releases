// The local model's file tools, through the real executeTool: append mode, a directory given as a file, and arguments
// the model cut off (invalid JSON) refused before any tool runs. Run: node test/filetoolstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { executeTool, TOOL_DEFS } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'filetools-'));
  const run = (name, args) => executeTool(name, args, { workspace: ws });

  ok(TOOL_DEFS.find((t) => t.name === 'write_file').parameters.properties.append?.type === 'boolean', 'write_file offers an append flag');

  let r = await run('write_file', { path: 'notes/a.txt', content: 'one\n' });
  ok(r.exitCode !== 1 && fs.readFileSync(path.join(ws, 'notes', 'a.txt'), 'utf8') === 'one\n', 'write_file creates the file and its folder');
  r = await run('write_file', { path: 'notes/a.txt', content: 'two\n', append: true });
  ok(/Appended/.test(r.output) && fs.readFileSync(path.join(ws, 'notes', 'a.txt'), 'utf8') === 'one\ntwo\n', 'append adds to the end');
  await run('write_file', { path: 'notes/a.txt', content: 'three\n' });
  ok(fs.readFileSync(path.join(ws, 'notes', 'a.txt'), 'utf8') === 'three\n', 'without append it overwrites');
  r = await run('write_file', { path: 'notes/new.txt', content: 'x', append: true });
  ok(fs.readFileSync(path.join(ws, 'notes', 'new.txt'), 'utf8') === 'x', 'append to a missing file creates it');

  r = await run('write_file', { path: 'notes', content: 'x' });
  ok(r.exitCode === 1 && /directory/.test(r.output) && fs.statSync(path.join(ws, 'notes')).isDirectory(), 'a folder given to write_file is reported, not overwritten');
  r = await run('edit_file', { path: 'notes', old_string: 'a', new_string: 'b' });
  ok(r.exitCode === 1 && /directory/.test(r.output), 'and to edit_file');

  const cut = '{"path": "notes/big.txt", "content": "half a fi';
  r = await run('write_file', { _raw: cut });
  ok(r.exitCode === 1 && /not valid JSON/.test(r.output) && r.output.includes(String(cut.length)), 'cut-off arguments are refused with their length');
  ok(!fs.existsSync(path.join(ws, 'notes', 'big.txt')) && !fs.existsSync(path.join(ws, 'undefined')), 'and nothing is written');
  r = await run('run_command', { _raw: '{"command": "echo hi' });
  ok(r.exitCode === 1 && /Nothing was done/.test(r.output), 'the same for any tool, before it runs');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
