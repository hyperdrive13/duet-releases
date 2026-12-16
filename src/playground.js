'use strict';
// Self-edit playground. Jay's rule (Dec 15, 2026): Duet's models may change Duet's settings and its own source code,
// but every change is tried in a playground first and only a change that passes there reaches the real Duet.
//
//   <root>\app          the self-edit repo: a git clone of Duet Matrix on branch "self-edit" (what gets built and installed)
//   <root>\playground   a git worktree of it on branch "playground": the model edits and experiments here
//   playground_test     the full test suite (every test\*.js) runs in the playground
//   playground_live     the changed app starts hidden from the playground with its own throwaway user data folder in
//                       %TEMP% (never the user's data, ctl on a random port, no engine, no phone server, no partners) and
//                       is checked: it starts, the chat store and chat box work, engine switching works, no visible
//                       console window or window appears
//   promote             only when the test result AND the live result are for exactly the playground's current files:
//                       commit in the playground, fast-forward self-edit, build (runs the suite again) and apply, logged
//   undo                reverts the last promoted change (git revert on self-edit) and restores the previous version
// Failures stay in the playground with a report; the real Duet and its data are never touched by them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const FORK = 'https://github.com/hyperdrive13/duet-releases.git';
const BRANCH = 'self-edit';
const PG_BRANCH = 'playground';
const ID = ['-c', 'user.name=Duet self-edit', '-c', 'user.email=self-edit@duet.local'];
// The playground copy of Duet: no engine load, no CPU helper, no phone server, no partners, no channels, no updates,
// no tray, no crash watcher, no evolution of its own. Live UI on so the checks can look into the window.
const PLAYGROUND_SETTINGS = {
  localAutoLoad: false, helperEnabled: false, remoteEnabled: false, nexusEnabled: false, channels: {}, autoUpdate: false,
  keepInTray: false, crashRestart: false, evolve: 'off', evolveCode: 'off', autoBackup: false, liveUi: true,
  objectivesAuto: false, curiosityAuto: false, selfUpdatePush: false, notifyWhenDone: false, moddedMigrated: 1, autonomyMigrated: 1,
};

let getSettings = () => ({});
const deps = {}; // { installedCommit, build, apply, rollback, runTests, syntaxCheck } from selfupdate (tests pass stubs)
function setup({ settings, ...rest } = {}) { if (settings) getSettings = settings; Object.assign(deps, rest); }

const root = () => getSettings().duetSourceDir || path.join(os.homedir(), 'Documents', 'Duet-Matrix-build');
const appDir = () => path.join(root(), 'app');
const pgDir = () => path.join(root(), 'playground');
const stateFile = () => path.join(root(), 'playground-state.json');
const logFile = () => path.join(root(), 'self-edit-log.json');
const runsDir = () => path.join(root(), 'playground-runs');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1)); };

/** Only Duet Matrix's own source can be a self-edit repo (the original Duet's Documents\Duet-build is refused). */
function isMatrixSource(dir) { return readJson(path.join(dir, 'package.json'), {}).productName === 'Duet Matrix'; }

function run(cmd, args, { cwd, timeout = 120000, env } = {}) {
  return new Promise((resolve, reject) => execFile(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } },
    (e, so, se) => (e ? reject(new Error(String(se || e.message).trim().slice(0, 800))) : resolve(String(so).trim()))));
}
const git = (dir, args, timeout) => run('git', ['-C', dir, ...args], { timeout });

function linkModules() {
  const from = path.join(appDir(), 'node_modules'); const to = path.join(pgDir(), 'node_modules');
  if (fs.existsSync(from) && !fs.existsSync(to)) fs.symlinkSync(from, to, 'junction');
}

async function prepare({ installedCommit = deps.installedCommit?.() } = {}) {
  fs.mkdirSync(root(), { recursive: true });
  const out = [];
  if (!fs.existsSync(path.join(appDir(), '.git'))) {
    if (fs.existsSync(appDir()) && fs.readdirSync(appDir()).length) throw new Error(appDir() + ' exists but is not a git repo. Move it away or set duetSourceDir in Matrix -> Self-update.');
    const url = getSettings().selfEditRepo || FORK;
    await run('git', ['clone', '-q', url, appDir()], { cwd: root(), timeout: 900000 });
    out.push('Cloned ' + url + ' into ' + appDir() + '.');
  }
  if (!isMatrixSource(appDir())) throw new Error(appDir() + ' is not Duet Matrix source (package.json productName). Self-edits only ever touch Duet Matrix\'s own self-edit repo.');
  if (!(await git(appDir(), ['branch', '--list', BRANCH]))) {
    let base = installedCommit || null;
    if (base) { try { await git(appDir(), ['cat-file', '-e', base + '^{commit}']); } catch { try { await git(appDir(), ['fetch', '-q', 'origin'], 600000); await git(appDir(), ['cat-file', '-e', base + '^{commit}']); } catch { base = null; } } }
    await git(appDir(), ['checkout', '-q', '-B', BRANCH, base || 'HEAD']);
    out.push('Branch ' + BRANCH + ' starts at ' + (base || 'the cloned HEAD') + (base ? ' (the installed version).' : '.'));
  } else if ((await git(appDir(), ['rev-parse', '--abbrev-ref', 'HEAD'])) !== BRANCH) {
    if (await git(appDir(), ['status', '--porcelain'])) throw new Error(appDir() + ' has uncommitted changes on another branch; not switching.');
    await git(appDir(), ['checkout', '-q', BRANCH]);
  }
  if (!fs.existsSync(path.join(appDir(), 'node_modules'))) {
    await run('cmd.exe', ['/d', '/s', '/c', 'npm ci --no-audit --no-fund'], { cwd: appDir(), timeout: 1800000 });
    out.push('Installed packages (npm ci).');
  }
  if (!fs.existsSync(path.join(pgDir(), '.git'))) {
    await git(appDir(), ['worktree', 'add', '-q', '-B', PG_BRANCH, pgDir(), BRANCH]);
    out.push('Playground worktree: ' + pgDir() + '.');
  }
  linkModules();
  out.push('Ready. Edit files under ' + path.join(pgDir(), 'src') + ', then playground_test, playground_live, promote.');
  return { output: out.join('\n') };
}

function ready() { return fs.existsSync(path.join(pgDir(), '.git')) && fs.existsSync(path.join(appDir(), '.git')) && isMatrixSource(appDir()); }
function needReady() { if (!ready()) throw new Error('The playground is not set up yet: call duet_self_update with action "prepare" first.'); }

/** The playground's current files as one git tree id: test and live results count only for exactly these files. */
async function fingerprint() {
  await git(pgDir(), ['add', '-A']);
  return git(pgDir(), ['write-tree']);
}

/** The promotion gate (pure): both results must exist, pass, and be for the current files. */
function gate(state, tree) {
  const s = state || {};
  for (const [k, label, act] of [['tests', 'the test suite', 'playground_test'], ['live', 'the live checks', 'playground_live']]) {
    const r = s[k];
    if (!r) return { allow: false, why: label + ' has not run in the playground: run ' + act };
    if (r.tree !== tree) return { allow: false, why: 'the playground changed since ' + label + ' ran: run ' + act + ' again' };
    if (!r.ok) return { allow: false, why: label + ' failed in the playground (see the report): fix it there and run ' + act + ' again' };
  }
  return { allow: true, why: 'tests and live checks passed for these exact files' };
}

function saveResult(kind, result) {
  const st = readJson(stateFile(), {});
  st[kind] = result;
  for (const k of ['tests', 'live']) if (st[k] && st[k].tree !== result.tree) delete st[k];
  writeJson(stateFile(), st);
  try { fs.mkdirSync(runsDir(), { recursive: true }); fs.writeFileSync(path.join(runsDir(), new Date().toISOString().replace(/[:.]/g, '-') + '-' + kind + '.json'), JSON.stringify(result, null, 1)); } catch { /* report only */ }
}

async function test() {
  needReady();
  const tree = await fingerprint();
  const errors = deps.syntaxCheck ? deps.syntaxCheck(pgDir()) : [];
  const tests = errors.length ? { ok: false, files: [] } : await deps.runTests(pgDir());
  const files = (tests.files || []).map(({ file, ok, ms, tail }) => ({ file, ok, ms, tail: ok ? undefined : tail }));
  const result = { tree, ok: !errors.length && !!tests.ok, syntax: errors, files, at: Date.now() };
  saveResult('tests', result);
  const failed = files.filter((f) => !f.ok);
  return {
    output: result.ok ? 'Playground tests passed: ' + files.length + ' test files (tree ' + tree.slice(0, 10) + '). Next: playground_live.'
      : 'Playground tests FAILED; live Duet is unchanged.\n' + (errors.length ? 'Syntax:\n' + errors.join('\n') + '\n' : '') + failed.map((f) => '--- ' + f.file + '\n' + (f.tail || '')).join('\n'),
    exitCode: result.ok ? 0 : 1,
  };
}

async function ctlCall(conn, tool, args = {}, timeoutMs = 30000) {
  const r = await fetch('http://127.0.0.1:' + conn.port + '/tool', { method: 'POST', headers: { 'content-type': 'application/json', 'x-duet-token': conn.token }, body: JSON.stringify({ tool, args, model: 'user' }), signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && !(j.exitCode > 0), text: typeof j.output === 'string' ? j.output : typeof j === 'string' ? j : JSON.stringify(j) };
}

const WINDOWS_PS = String.raw`param([int]$Root)
$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)
$set = New-Object 'System.Collections.Generic.HashSet[int]'; [void]$set.Add($Root); $more = $true
while ($more) { $more = $false; foreach ($p in $all) { if ($set.Contains([int]$p.ParentProcessId) -and $set.Add([int]$p.ProcessId)) { $more = $true } } }
@(Get-Process -Id @($set) -ErrorAction SilentlyContinue | Select-Object Id, ProcessName, @{n='hwnd';e={[int64]$_.MainWindowHandle}}, MainWindowTitle) | ConvertTo-Json -Compress`;

/** Processes in the playground app's tree that show a window (MainWindowHandle is set only for visible windows). */
async function visibleWindows(pid) {
  const f = path.join(os.tmpdir(), 'duet-playground-windows.ps1');
  fs.writeFileSync(f, WINDOWS_PS);
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f, String(pid)], { timeout: 60000 });
  const list = out ? [].concat(JSON.parse(out)) : [];
  return list.filter((p) => p && p.hwnd);
}

async function live({ timeoutSec = 90 } = {}) {
  needReady();
  const tree = await fingerprint();
  const electron = path.join(appDir(), 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!fs.existsSync(electron)) throw new Error('Electron is missing in ' + appDir() + '\\node_modules: run prepare again.');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-playground-'));
  writeJson(path.join(data, 'settings.json'), PLAYGROUND_SETTINGS);
  const env = { ...process.env, DUET_USER_DATA: data, DUET_PLAYGROUND: '1' };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'DUET_INSTALLED_COMMIT', 'DUET_CTL_FILE']) delete env[k];
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 600) });
  let log = '';
  const child = spawn(electron, [pgDir()], { cwd: pgDir(), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { log = (log + d).slice(-6000); }); child.stderr.on('data', (d) => { log = (log + d).slice(-6000); });
  let exited = null; child.on('exit', (code) => { exited = code; });
  try {
    const ctlFile = path.join(data, 'duet-ctl.json');
    const until = Date.now() + timeoutSec * 1000;
    let conn = null;
    while (Date.now() < until && exited === null) { conn = readJson(ctlFile, null); if (conn && conn.port) break; await new Promise((r) => setTimeout(r, 500)); }
    let st = conn && conn.port ? await ctlCall(conn, 'status').catch((e) => ({ ok: false, text: e.message })) : { ok: false, text: exited !== null ? 'exited with code ' + exited : 'no control file after ' + timeoutSec + ' s' };
    add('starts', st.ok && /^Duet /.test(st.text), st.text.split('\n')[0]);
    if (conn && st.ok) {
      // The window must have loaded (the bridge and the chat box), and the chat store must create and list chats.
      // Wait for the window (bridge + chat box), then create exactly one chat in the throwaway store and read it back.
      let win = { ok: false, text: '' };
      for (let i = 0; i < 30 && !/"input":\s*true/.test(win.text); i++) {
        win = await ctlCall(conn, 'ui', { action: 'eval', timeout_sec: 10, code: 'return { input: !!document.querySelector("textarea"), bridge: !!(window.duet && window.duet.listChats) };' }).catch((e) => ({ ok: false, text: e.message }));
        if (!/"input":\s*true/.test(win.text)) await new Promise((r) => setTimeout(r, 1000));
      }
      const chat = /"input":\s*true/.test(win.text) ? await ctlCall(conn, 'ui', { action: 'eval', timeout_sec: 15, code: 'const before = (await window.duet.listChats()).length; const c = await window.duet.createChat(); const after = (await window.duet.listChats()).length; return { created: !!(c && c.id), before, after };' }).catch((e) => ({ ok: false, text: e.message })) : { ok: false, text: 'the window never showed the chat box: ' + win.text };
      const cj = (() => { try { return JSON.parse(chat.text); } catch { return {}; } })();
      add('chat', cj.created === true && cj.after === cj.before + 1, chat.text.replace(/\s+/g, ' '));
      // Engine switching: each engine choice is saved and read back, and the app keeps answering.
      const orig = (await ctlCall(conn, 'settings', { action: 'get', key: 'localKind' })).text.trim();
      const seen = [];
      for (const kind of ['polystrata', 'llamacpp', 'strata']) {
        await ctlCall(conn, 'settings', { action: 'set', key: 'localKind', value: kind });
        seen.push(kind + '=' + (await ctlCall(conn, 'settings', { action: 'get', key: 'localKind' })).text.trim());
      }
      await ctlCall(conn, 'settings', { action: 'set', key: 'localKind', value: orig.replace(/^"|"$/g, '') || 'llamacpp' });
      const still = await ctlCall(conn, 'status').catch((e) => ({ ok: false, text: e.message }));
      add('engine switch', seen.every((s) => s.split('=')[1] === JSON.stringify(s.split('=')[0])) && still.ok, seen.join(', '));
      const vis = process.platform === 'win32' ? await visibleWindows(child.pid).catch((e) => [{ ProcessName: 'check failed: ' + e.message, hwnd: 1 }]) : [];
      add('no visible windows', vis.length === 0, vis.map((p) => p.ProcessName + (p.MainWindowTitle ? ' "' + p.MainWindowTitle + '"' : '')).join(', ') || 'none');
    }
    add('still running', exited === null, exited === null ? '' : 'exited with code ' + exited);
  } finally {
    if (exited === null) { try { await run('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 30000 }); } catch { try { child.kill(); } catch { /* gone */ } } }
    await new Promise((r) => setTimeout(r, 1500));
    try { fs.rmSync(data, { recursive: true, force: true }); } catch { /* temp folder, cleaned by Windows later */ }
  }
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  const result = { tree, ok, checks, log: ok ? undefined : log.slice(-3000), at: Date.now() };
  saveResult('live', result);
  return { output: (ok ? 'Playground live checks passed' : 'Playground live checks FAILED; live Duet is unchanged') + ':\n' + checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.name + (c.detail ? ': ' + c.detail : '')).join('\n') + (ok ? '\nNext: promote.' : '\n' + log.slice(-1500)), exitCode: ok ? 0 : 1 };
}

async function reset() {
  needReady();
  await git(pgDir(), ['reset', '-q', '--hard', BRANCH]);
  await git(pgDir(), ['clean', '-fdq']);
  try { fs.rmSync(stateFile(), { force: true }); } catch { /* none */ }
  return { output: 'The playground is back at self-edit ' + (await git(pgDir(), ['rev-parse', '--short', 'HEAD'])) + '.' };
}

const readLog = () => readJson(logFile(), []);
function appendLog(entry) { const l = readLog(); l.push(entry); writeJson(logFile(), l.slice(-200)); return entry; }

async function promote({ message = '' } = {}) {
  needReady();
  const tree = await fingerprint();
  const st = readJson(stateFile(), {});
  const g = gate(st, tree);
  if (!g.allow) return { output: 'Not promoted: ' + g.why + '. Live Duet is unchanged.', exitCode: 1 };
  if (!(await git(pgDir(), ['diff', '--cached', '--name-only', BRANCH]))) return { output: 'Nothing to promote: the playground has the same files as self-edit.', exitCode: 1 };
  if (await git(appDir(), ['status', '--porcelain'])) return { output: appDir() + ' has uncommitted changes; not promoting. Edit only in the playground.', exitCode: 1 };
  const msg = String(message || 'Self-edit from the playground').replace(/\s+/g, ' ').slice(0, 200);
  if (await git(pgDir(), ['diff', '--cached', '--name-only'])) await git(pgDir(), [...ID, 'commit', '-q', '-m', msg]);
  const commit = await git(pgDir(), ['rev-parse', 'HEAD']);
  const before = await git(appDir(), ['rev-parse', 'HEAD']);
  const files = (await git(appDir(), ['diff', '--name-only', before, commit])).split('\n').filter(Boolean);
  await git(appDir(), ['merge', '-q', '--ff-only', commit]);
  const base = { commit: commit.slice(0, 10), before: before.slice(0, 10), message: msg, files, at: new Date().toISOString(), tests: (st.tests.files || []).length, live: st.live.checks.map((c) => c.name) };
  const b = await deps.build({ message: msg });
  if (b && b.exitCode) { await git(appDir(), ['reset', '-q', '--hard', before]); appendLog({ ...base, status: 'build failed', note: String(b.output || '').slice(0, 400) }); return { output: 'Not promoted: the build failed (' + String(b.output || '').slice(0, 600) + '). self-edit is back at ' + before.slice(0, 7) + '; live Duet is unchanged.', exitCode: 1 }; }
  const a = await deps.apply({});
  if (a && a.exitCode) { await git(appDir(), ['reset', '-q', '--hard', before]); appendLog({ ...base, status: 'not applied', note: String(a.output || '').slice(0, 400) }); return { output: 'Not promoted: ' + String(a.output || '').slice(0, 600) + ' self-edit is back at ' + before.slice(0, 7) + '.', exitCode: 1 }; }
  appendLog({ ...base, status: 'promoted' });
  try { fs.rmSync(stateFile(), { force: true }); } catch { /* none */ }
  return { output: 'Promoted ' + commit.slice(0, 7) + ' (' + files.length + ' file(s)): ' + (a && a.output ? a.output : 'built and applied') + '\nIt is in the change log (Matrix -> Self-update); one click there undoes it.' };
}

async function undo() {
  needReady();
  const l = readLog();
  const e = [...l].reverse().find((x) => x.status === 'promoted');
  if (!e) return { output: 'There is no promoted self-edit to undo.', exitCode: 1 };
  if (await git(appDir(), ['status', '--porcelain'])) return { output: appDir() + ' has uncommitted changes; not undoing.', exitCode: 1 };
  await git(appDir(), [...ID, 'revert', '--no-edit', e.commit]);
  const rev = await git(appDir(), ['rev-parse', '--short', 'HEAD']);
  try { await git(pgDir(), ['reset', '-q', '--hard', BRANCH]); } catch { /* playground resets next prepare */ }
  e.status = 'undone'; e.undoneAt = new Date().toISOString(); e.undoCommit = rev;
  writeJson(logFile(), l);
  // The previous installed version comes back (kept by the updater); without one, the reverted source is built and applied.
  let r = deps.rollback ? await deps.rollback() : { exitCode: 1 };
  if (r && r.exitCode) { const b = await deps.build({ message: 'Undo self-edit ' + e.commit }); r = b && b.exitCode ? b : await deps.apply({}); }
  return { output: 'Undid self-edit ' + e.commit + ' (' + e.message + '): reverted as ' + rev + ' on self-edit. ' + (r && r.output ? r.output : ''), exitCode: r && r.exitCode ? 1 : 0 };
}

async function status() {
  if (!ready()) return { output: 'Self-edit playground: not set up. Source root ' + root() + '. Call duet_self_update with action "prepare" (clones Duet Matrix there on branch self-edit and makes the playground worktree).' };
  const tree = await fingerprint();
  const st = readJson(stateFile(), {});
  const lines = ['Playground (edit here): ' + pgDir(), 'Self-edit repo (built and installed, never edit directly): ' + appDir() + ' on ' + BRANCH + ' @ ' + (await git(appDir(), ['rev-parse', '--short', 'HEAD']))];
  const diff = await git(pgDir(), ['diff', '--cached', '--stat', BRANCH]);
  lines.push(diff ? 'Playground changes:\n' + diff : 'No playground changes.');
  lines.push('Gate: ' + gate(st, tree).why + '.');
  const l = readLog().slice(-5).reverse();
  if (l.length) lines.push('Recent self-edits:\n' + l.map((e) => e.commit.slice(0, 7) + ' ' + e.status + ' ' + e.at.slice(0, 16) + ' ' + e.message).join('\n'));
  return { output: lines.join('\n') };
}

function changeLog() { return { root: root(), ready: ready(), entries: readLog().slice(-50).reverse(), canUndo: readLog().some((e) => e.status === 'promoted') }; }

module.exports = { setup, prepare, test, live, reset, promote, undo, status, changeLog, gate, fingerprint, isMatrixSource, root, appDir, pgDir, ready, BRANCH, PG_BRANCH, PLAYGROUND_SETTINGS };
