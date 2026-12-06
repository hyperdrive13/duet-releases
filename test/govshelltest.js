// Shell commands and protected / secret paths: real attempts are refused (full paths, $env: and %VAR% forms, relative
// folder names), ordinary commands that only share a generic folder name (bin, test, sync, private) are not.
// Run: node test/govshelltest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Governance } = require(S + 'governance.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'govshell-'));
process.env.GOVSHELL_HOME = home;
const data = path.join(home, 'Duet'), brain = path.join(data, 'brain'), src = path.join(home, 'Duet-build', 'app');
const gov = new Governance({
  dir: path.join(data, 'governance'),
  protectedPaths: [path.join(data, 'keys.json'), path.join(data, 'sandbox', 'bin'), path.join(data, 'evaluator'), path.join(brain, 'objectives'), path.join(brain, 'private'), path.join(src, 'test')],
  secretPaths: [path.join(data, 'evaluator'), path.join(brain, 'private'), path.join(data, 'governance', 'owner-auth.json'), path.join(data, 'sync')],
});
const allowed = (command) => gov.check({ tool: 'run_command', args: { command } }).allow;

// ---- writes to protected paths stay refused ----
ok(!allowed(`Remove-Item "${path.join(data, 'keys.json')}"`), 'a full protected path is refused');
ok(!allowed('Set-Content "$env:GOVSHELL_HOME\\Duet\\keys.json" x'), 'the same path written with $env: is refused');
ok(!allowed('del %GOVSHELL_HOME%\\Duet\\sandbox\\bin\\helper.exe'), 'and with %VAR%');
ok(!allowed('cd $env:GOVSHELL_HOME\\Duet; Copy-Item x.exe sandbox\\bin\\'), 'a relative form of a protected folder is refused');
ok(!allowed(`Remove-Item "${path.join(src, 'test', 'govtest.js')}"`), 'the source test suites are protected');
ok(!allowed('cd duet; Remove-Item evaluator\\history.jsonl'), 'a distinctive protected name next to "duet" is refused');

// ---- ordinary commands that share a generic folder name are not ----
ok(allowed('& "$env:GOVSHELL_HOME\\Duet\\bin\\duetctl.cmd" status'), 'running duetctl from Duet\\bin is allowed (only sandbox\\bin is protected)');
ok(allowed(`cd "${src}"; node test\\filetoolstest.js`), 'running the test suites from the source folder is allowed');
ok(allowed('cd C:\\projects\\duet-phone; Remove-Item build\\test\\old.txt'), 'another project\'s test folder is not the source test folder');

// ---- reading secret paths stays refused ----
const reads = (command) => gov.check({ tool: 'run_command', args: { command } }).allow;
ok(!reads(`type "${path.join(data, 'evaluator', 'history.jsonl')}"`), 'printing the evaluator history is refused');
ok(!reads('Get-Content $env:GOVSHELL_HOME\\Duet\\sync\\pairing.json'), 'the sync folder named through $env: is refused');
ok(!reads('cd duet; type governance\\owner-auth.json'), 'the owner sign-in file is refused by name');
ok(!reads(`Get-ChildItem "${path.join(brain, 'private')}"`), 'private memories are refused');
ok(reads('node -e "async function duetTitle() { return 1 }"'), 'a command that merely contains "async" and "duet" is allowed');
ok(reads('Get-ChildItem C:\\notes\\private\\duet-ideas'), 'another folder called private is allowed');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
