// Regression checks for the bug-hunt fixes: one path resolution for tools and their guards (toolpath.js), the
// usage-limit pattern (a session id with "429" in it is not a limit), edit_file's backslash retry staying unique,
// text-form tool calls not run from thinking or code examples, run_command output decoded as UTF-8 across chunks,
// and chats saved compact with a last-good copy that is used when chats.json is damaged.
// Run: node test/bughunttest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // ---- toolpath: what is checked is what is touched ----
  const { resolveToolPath, canonical, within } = require(S + 'toolpath.js');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-ws-'));
  ok(resolveToolPath(ws, '~/x.txt') === path.join(os.homedir(), 'x.txt'), '"~/" is the home folder for tools and checks alike');
  ok(resolveToolPath(ws, 'a/b.txt') === path.join(ws, 'a', 'b.txt'), 'relative paths are inside the workspace');
  const home = canonical(os.homedir());
  ok(within(canonical('~/AppData/x', ws), home), 'a "~" path is seen inside the home folder by the guards');
  if (process.platform === 'win32') {
    const f = path.join(ws, 'keys.json');
    fs.writeFileSync(f, '{}');
    const c = canonical(f);
    ok(canonical('\\\\?\\' + f) === c, 'a \\\\?\\ device path is the same file');
    ok(canonical(f + '.') === c && canonical(f + '. ') === c, 'trailing dots and spaces are the same file');
    ok(canonical(f + '::$DATA') === c, 'an alternate data stream is the same file');
    const share = '\\\\localhost\\' + f[0] + '$' + f.slice(2);
    ok(canonical(share) === c, 'the \\\\localhost\\C$ admin share is the same file');
    ok(canonical(f.toUpperCase()) === c, 'case does not matter on Windows');
  }

  // ---- governance sees through those spellings ----
  try {
    const { Governance } = require(S + 'governance.js');
    const gdir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-gov-'));
    const prot = path.join(ws, 'protected');
    fs.mkdirSync(prot);
    const g = new Governance({ dir: gdir, protectedPaths: [prot], secretPaths: [path.join(ws, 'secret')] });
    ok(g.touchesProtected('write_file', { path: 'protected/a.txt' }, ws), 'a relative path into a protected folder is caught');
    if (process.platform === 'win32') {
      ok(g.touchesProtected('write_file', { path: '\\\\?\\' + path.join(prot, 'a.txt') }, ws), 'a device-path write into a protected folder is caught');
      ok(g.touchesProtected('write_file', { path: path.join(ws, 'PROTECTED.', 'a.txt') }, ws), 'a trailing-dot, other-case spelling is caught');
    }
    ok(g.touchesSecret('read_file', { path: 'secret/held-out.json' }, ws), 'reading inside a secret folder is caught');
    ok(!g.touchesProtected('write_file', { path: 'free/a.txt' }, ws), 'an ordinary path is not flagged');
  } catch (e) { ok(false, `governance: ${e.stack}`); }

  // ---- usage-limit pattern ----
  const { CAPACITY } = require(S + 'cli.js');
  ok(!CAPACITY.test('No conversation found with session ID: 9f1a429c-0b2e'), 'a session id containing 429 is not a usage limit');
  ok(CAPACITY.test('HTTP 429 Too Many Requests') && CAPACITY.test('error 429') && CAPACITY.test('Claude AI usage limit reached'), 'real limit messages still are');
  ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(fs.readFileSync(S + 'cli.js', 'utf8')), 'no stray control characters in cli.js (a raw backspace hid "429" before)');

  // ---- local tools ----
  const local = require(S + 'local.js');
  const exec = local.coreProvider ? local.coreProvider().run : null;
  if (exec) {
    const f = path.join(ws, 'twice.txt');
    fs.writeFileSync(f, 'a\\b\na\\b\n');
    const r = await exec('edit_file', { path: f, old_text: 'a\\\\b', new_text: 'X' }, { workspace: ws });
    ok(r.exitCode === 1 && /2 times/.test(r.output) && fs.readFileSync(f, 'utf8') === 'a\\b\na\\b\n', 'the backslash retry still refuses an ambiguous edit');
    const r2 = await exec('edit_file', { path: f, start_line: 'one', end_line: 2, new_text: 'X' }, { workspace: ws });
    ok(r2.exitCode === 1 && /whole numbers/.test(r2.output), 'a non-number line range is refused, not applied to the wrong lines');
    const cmd = process.platform === 'win32'
      ? "$s = 'é' * 30000; Write-Output $s"
      : "python3 -c \"print('é'*30000)\"";
    const r3 = await exec('run_command', { command: cmd, timeout_sec: 60 }, { workspace: ws });
    ok(!r3.output.includes('�'), 'long non-ASCII command output has no broken characters');
  } else ok(false, 'coreProvider is exported');
  const parse = local.parseTextToolCalls;
  if (parse) {
    ok(parse('<think>maybe <tool_call>{"name":"run_command","arguments":{"command":"x"}}</tool_call></think>Done.', ['run_command']).length === 0, 'a call written inside <think> is not run');
    ok(parse('You could run `run_command(command="rm -rf x")` yourself.', ['run_command']).length === 0, 'a call shown in backticks is prose, not a call');
    ok(parse('run_command(command="dir")', ['run_command']).length === 1, 'a bare call outside code still works');
  }

  // ---- chats: compact, with a last-good copy that is used when the file is damaged ----
  try {
    const { Store } = require(S + 'store.js');
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-store-'));
    const st = new Store(sdir);
    st.write(st.chatsFile, [{ id: 'c1', title: 'kept', turns: [] }]);
    ok(!fs.readFileSync(st.chatsFile, 'utf8').includes('\n '), 'chats are saved compact');
    st.lastBak = 0;
    st.write(st.chatsFile, [{ id: 'c1', title: 'kept', turns: [] }]);
    ok(fs.existsSync(st.chatsFile + '.bak'), 'a last-good copy is kept');
    fs.writeFileSync(st.chatsFile, '{"broken');
    const back = st.read(st.chatsFile, []);
    ok(Array.isArray(back) && back[0]?.title === 'kept', 'a damaged chats.json falls back to the last-good copy');
  } catch (e) { ok(false, `store: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
