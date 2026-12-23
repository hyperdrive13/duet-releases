// Claim-without-tool guard: a command, script or helper that could not have written a file must not excuse
// "I wrote/updated <file>". Run: DUET_DATA=$(mktemp -d) node test/claim-check.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.DUET_DATA) process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-claim-'));
const A = await import('../server/agents.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, extra); } };

const avail = ['write_file', 'edit_file', 'propose_belief', 'save_memory', 'seravex_journal', 'run_command', 'run_script', 'crew_run', 'spawn_agent', 'finish_check'];
const FILE = 'I updated server/agents.js with the fix.';
// the successful calls of a run, as the loop records them: names, and the calls themselves
const claims = (text, ...done) => A.unbackedClaims(text, new Set(done.map((d) => d.name)), avail, done);
const cmd = (command) => ({ name: 'run_command', args: { command } });

// commands that only look: the file claim stands unbacked
ok('ls does not back a file claim', claims(FILE, cmd('ls -la server')).length === 1);
ok('git status does not back a file claim', claims(FILE, cmd('git status --short')).length === 1);
ok('git diff piped to head does not back a file claim', claims(FILE, cmd('cd /tmp/x && git diff HEAD~1 | head -50')).length === 1);
ok('cat + grep with 2>&1 does not back a file claim', claims(FILE, cmd('cat server/agents.js 2>&1 | grep -n BY_OTHERS')).length === 1);
ok('finish_check only sets a check: it does not back a file claim', claims(FILE, { name: 'finish_check', args: { command: 'npm test' } }).length === 1);
ok('a script that only reads does not back a file claim', claims(FILE, { name: 'run_script', args: { code: 'const t = await tool("read_file", {path: "a.js"}); print(t.length)' } }).length === 1);
ok('a script that only computes does not back a file claim', claims(FILE, { name: 'run_script', args: { code: 'print(1 + 1)' } }).length === 1);
ok('a reviewer (reads only) does not back a file claim', claims(FILE, { name: 'spawn_agent', args: { pod: 'reviewer', task: 'look' } }).length === 1);
ok('a crew of reviewers does not back a file claim', claims(FILE, { name: 'crew_run', args: { parts: [{ name: 'a', task: 'x', pod: 'reviewer' }] } }).length === 1);

// things that can have written: the claim is left alone
ok('a command that redirects output backs a file claim', claims(FILE, cmd('node gen.js > out.json')).length === 0);
ok('sed -i backs a file claim', claims(FILE, cmd("sed -i 's/a/b/' server/agents.js")).length === 0);
ok('git checkout backs a file claim', claims(FILE, cmd('git checkout -- server/agents.js')).length === 0);
ok('a command chain with one writer backs a file claim', claims(FILE, cmd('ls && touch x.js')).length === 0);
ok('command substitution is not trusted as read-only', claims(FILE, cmd('echo $(rm -rf x)')).length === 0);
ok('find -delete is not read-only', claims(FILE, cmd('find . -name "*.tmp" -delete')).length === 0);
ok('run_admin always backs a file claim', claims(FILE, { name: 'run_admin', args: { command: 'Set-Content a.js x' } }).length === 0);
ok('a script that writes backs a file claim', claims(FILE, { name: 'run_script', args: { code: 'await tool("write_file", {path: "a.js", content: "x"})' } }).length === 0);
ok('a script with a computed tool name is not trusted as read-only', claims(FILE, { name: 'run_script', args: { code: 'const n = pick(); await tool(n, {})' } }).length === 0);
ok('a crew with a builder backs a file claim', claims(FILE, { name: 'crew_run', args: { parts: [{ name: 'a', task: 'x', pod: 'builder' }] } }).length === 0);
ok('a crew given as a JSON string is read too', claims(FILE, { name: 'crew_run', args: { parts: JSON.stringify([{ name: 'a', task: 'x', pod: 'builder' }]) } }).length === 0);
ok('spawn_agent to a builder backs a file claim', claims(FILE, { name: 'spawn_agent', args: { pod: 'builder', task: 'write it' } }).length === 0);
ok('artifact backs a file claim', claims(FILE, { name: 'artifact', args: { name: 'a.html', content: 'x' } }).length === 0);
ok('write_file itself still backs a file claim', claims(FILE, { name: 'write_file', args: { path: 'a', content: 'b' } }).length === 0);

// other claims never were excused by commands
ok('a command does not back a belief claim', claims("I've saved that belief for you.", cmd('touch x')).length === 1);
// old three-argument callers are unchanged
ok('without the calls, a name still excuses the claim (old callers)', A.unbackedClaims(FILE, ['crew_run'], avail).length === 0);

console.log(pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
