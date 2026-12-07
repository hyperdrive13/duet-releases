// The model may not run git commands that throw away uncommitted work (a creator's edits in progress).
// Run: node test/govgittest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { Governance, discardsWork } = require(S + 'governance.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const refused = ['git stash', 'git stash push -m wip', 'git stash -u', 'git stash save x', 'git stash drop', 'git stash clear',
  'cd app; git stash; git pull', 'git reset --hard', 'git reset --hard HEAD~1', 'git checkout -- src/local.js', 'git checkout .',
  'git restore src/main.js', 'git restore --staged --worktree x', 'git clean -fd', 'git clean -xdf', 'git -C app stash'];
const allowed = ['git status', 'git stash list', 'git stash show -p', 'git stash pop', 'git stash apply', 'git add -A; git commit -m x',
  'git checkout main', 'git checkout -b feature', 'git restore --staged src/x.js', 'git reset HEAD~1', 'git reset --soft HEAD~1',
  'git clean -n', 'git log --oneline', 'echo stash', 'node test/x.js'];
for (const c of refused) ok(discardsWork(c), `refused: ${c}`);
for (const c of allowed) ok(!discardsWork(c), `allowed: ${c}`);

const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'duet-govgit-'));
const g = new Governance({ dir });
const r = g.check({ tool: 'run_command', args: { command: 'git stash' } });
ok(!r.allow && /uncommitted work/.test(r.reason) && /commit/i.test(r.reason), 'a model tool call that would discard work is refused, and told to commit instead');
ok(g.check({ tool: 'run_command', args: { command: 'git commit -am wip' } }).allow, 'committing is allowed');
ok(g.check({ tool: 'run_command', args: { command: 'git stash' }, actor: 'creator-a' }).allow, 'an owner is not limited by this rule');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
