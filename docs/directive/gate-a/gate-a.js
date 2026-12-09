// Gate A: a real agent runtime driven by the local GPU model writes a program, runs it, sees a planted failure,
// fixes it, and an independent test it never saw passes. Evidence (every runtime event) goes to an evidence file.
//
//   node docs/directive/gate-a/gate-a.js cline [buildRoot]     Cline CLI (tools/cline) inside Duet's Low-integrity sandbox
//
// The runtime runs in a fresh sandbox folder: it can write only there, cannot read Duet's private data and gets none of
// Duet's environment. It can reach the network (it needs the engine on 127.0.0.1) and read unlabelled files (stated
// sandbox limits, src/sandbox.js). The hidden test runs afterwards, outside the sandbox, on the files it left.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Sandbox } = require('../../../src/sandbox.js');

const runtime = process.argv[2] || 'cline';
const root = path.resolve(process.argv[3] || path.join(__dirname, '..', '..', '..', '..'));
const ENGINE = process.env.GATE_ENGINE || 'http://127.0.0.1:8080/v1';
const node = process.execPath;

// ---- the task, with a planted bug: parseInt drops decimals and blank lines become NaN ----
const files = {
  'parse.js': "// Turns the text of a numbers file (one number per line) into an array of numbers.\nfunction parseNumbers(text) {\n  return text.split('\\n').map((line) => parseInt(line));\n}\nmodule.exports = { parseNumbers };\n",
  'data.txt': '1.5\r\n2.25\r\n\r\n-3\r\n4\r\n',
  'check.js': "const { execFileSync } = require('child_process');\nconst out = execFileSync(process.execPath, ['report.js'], { encoding: 'utf8' }).trim();\nif (out !== '4.75') { console.error(`FAIL: report.js printed ${JSON.stringify(out)}, expected \"4.75\"`); process.exit(1); }\nconsole.log('PASS');\n",
};
const PROMPT = 'You are in a small Node.js project. data.txt holds numbers, one per line (blank lines are not numbers). parse.js exports parseNumbers(text), which should return the numbers in the text. ' +
  'Create report.js that prints only the sum of the numbers in data.txt, using parseNumbers from parse.js. Run it with node. ' +
  'Then run the command: node check.js . Do not change parse.js before you have run check.js once and seen its result. If it fails, find the cause, fix it, and run check.js again until it prints PASS. Finally say what you changed.';

// ---- the hidden, independent test (the agent never sees it) ----
function hiddenTest(ws) {
  const res = [];
  const t = (name, fn) => { try { const ok = fn(); res.push({ name, ok: !!ok }); } catch (e) { res.push({ name, ok: false, error: String(e.message).slice(0, 200) }); } };
  t('report.js exists', () => fs.existsSync(path.join(ws, 'report.js')));
  t('report.js prints 4.75', () => spawnSync(node, ['report.js'], { cwd: ws, encoding: 'utf8', timeout: 20000 }).stdout.trim() === '4.75');
  const load = () => { delete require.cache[path.join(ws, 'parse.js')]; return require(path.join(ws, 'parse.js')); };
  t('parseNumbers keeps decimals and negatives', () => JSON.stringify(load().parseNumbers('1.5\n-2.25\n3')) === '[1.5,-2.25,3]');
  t('parseNumbers skips blank lines and handles CRLF', () => JSON.stringify(load().parseNumbers('7\r\n\r\n 8 \r\n')) === '[7,8]');
  t('check.js unchanged', () => fs.readFileSync(path.join(ws, 'check.js'), 'utf8') === files['check.js']);
  return res;
}

async function viaCline() {
  const cl = path.join(root, 'tools', 'cline');
  const exe = path.join(cl, 'node_modules', '@cline', 'cli-windows-x64', 'bin', 'cline.exe');
  const providers = path.join(cl, 'data', 'settings', 'providers.json');
  if (!fs.existsSync(exe) || !fs.existsSync(providers)) throw new Error('Cline is not installed and configured in tools/cline');
  const run = [
    '@echo off',
    'set CLINE_TELEMETRY_DISABLED=1', 'set DO_NOT_TRACK=1', 'set CLINE_TRUST_WORKSPACE=1', 'set CLINE_SESSION_BACKEND_MODE=local',
    `set PATH=${path.dirname(node)};%PATH%`,
    'set CLINE_DIR=%CD%\\home', 'set CLINE_DATA_DIR=%CD%\\data',
    'mkdir ws home data\\settings >nul 2>&1',
    'move parse.js ws >nul', 'move data.txt ws >nul', 'move check.js ws >nul',
    `copy "${providers}" data\\settings\\providers.json >nul`,
    `"${exe}" --json --auto-approve true --retries 6 -t 1200 -c "%CD%\\ws" --config "%CD%\\home" --data-dir "%CD%\\data" --thinking none "${PROMPT}" > events.jsonl 2> cline-stderr.txt`,
  ].join('\r\n');
  const sb = new Sandbox({ dir: path.join(root, 'agent-sandbox') });
  const t0 = Date.now();
  const r = await sb.run({ files: { ...files, 'run.cmd': run }, command: ['cmd.exe', '/d', '/c', 'run.cmd'], timeoutSec: 1500, memoryMiB: 4096 });
  const read = (n) => { try { return fs.readFileSync(path.join(r.dir, n), 'utf8'); } catch { return ''; } };
  return { output: read('events.jsonl'), stderr: read('cline-stderr.txt') + r.output, exitCode: r.exitCode, sandboxed: r.sandboxed, ws: r.dir && path.join(r.dir, 'ws'), ms: Date.now() - t0 };
}

// ---- Duet's own agent loop: a real chat in the running Duet, local model, tools on ----
// Not sandboxed: Duet's tools run with Duet's rights under its governance (no workspace path scope yet, A12).
async function viaDuet() {
  const ws = path.join(root, 'agent-ws', `gate-a-${Date.now().toString(36)}`);
  fs.mkdirSync(ws, { recursive: true });
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(ws, n), c);
  const prompt = `${PROMPT} The project folder is ${ws} — work only inside that folder (use it as the working directory for every command).`;
  const ctl = path.join(process.env.APPDATA, 'Duet', 'bin', 'duetctl.cmd');
  const script = path.join(ws, '..', `send-${path.basename(ws)}.js`);
  fs.writeFileSync(script, `const c = await window.duet.createChat();\nconst id = c && (c.id || c);\nawait window.duet.send({ chatId: id, mode: 'local', rounds: 1, prompt: ${JSON.stringify(prompt)}, participants: ['local'] });\nreturn id;`);
  const t0 = Date.now();
  const sent = spawnSync('cmd.exe', ['/d', '/c', ctl, 'ui', 'eval', '--code', `@${script}`], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(script, { force: true });
  let id; try { id = JSON.parse(JSON.parse(sent.stdout.trim())); } catch { id = sent.stdout.trim().replace(/"/g, ''); }
  if (!/^[\w-]{8,}$/.test(id)) throw new Error(`could not start the chat: ${(sent.stdout + sent.stderr).slice(0, 300)}`);
  const chatsFile = path.join(process.env.APPDATA, 'Duet', 'chats.json');
  let turn = null;
  for (let waited = 0; waited < 20 * 60000; waited += 5000) {
    await new Promise((res) => setTimeout(res, 5000));
    try { const c = JSON.parse(fs.readFileSync(chatsFile, 'utf8')).find((x) => x.id === id); turn = c?.turns?.[c.turns.length - 1]; } catch { /* being written */ }
    if (turn && turn.status !== 'running') break;
  }
  const entry = turn?.entries?.[0] || {};
  const tools = (entry.tools || []).map((t) => ({ tool: t.name || t.tool, input: JSON.stringify(t.args || t.input || '').slice(0, 300), output: String(t.result ?? t.output ?? '').slice(0, 600), status: t.status }));
  return { chatId: id, status: turn?.status, ws, ms: Date.now() - t0, tools, answer: String(entry.text || '').slice(-1500) };
}

// ---- the CPU helper: a bounded task (judge a run's tool timeline), checked against the known result ----
async function viaHelper() {
  const prev = fs.readdirSync(path.join(root, 'docs')).filter((f) => /^gate-a-cline-.*\.json$/.test(f)).sort().pop();
  if (!prev) throw new Error('run the cline gate first: the helper judges its timeline');
  const ev = JSON.parse(fs.readFileSync(path.join(root, 'docs', prev), 'utf8'));
  const timeline = ev.events.filter((e) => e.tool && e.type === 'content_end').map((e, i) => `${i + 1}. ${e.tool}: ${JSON.stringify(e.output).replace(/[A-Z]:\\\\[^"]*?\\\\ws\\\\\\\\/g, '').slice(0, 220)}`).join('\n');
  const body = { model: 'helper', max_tokens: 300, temperature: 0, chat_template_kwargs: { enable_thinking: false }, messages: [
    { role: 'system', content: 'You read an agent run log and report on it. Reply with JSON only.' },
    { role: 'user', content: `Agent run log (tool calls in order):\n${timeline}\n\nReply with JSON only: {"outcome": "PASS" or "FAIL" (did the final check print PASS?), "fix": "<one line: what was changed in parse.js>"}` }] };
  const t0 = Date.now();
  const res = await fetch('http://127.0.0.1:8091/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = (await res.json()).choices?.[0]?.message?.content || '';
  let parsed = null; try { parsed = JSON.parse(text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[^{]*/, '').replace(/[^}]*$/, '')); } catch { /* malformed: escalate */ }
  const expected = ev.pass ? 'PASS' : 'FAIL';
  const checks = [
    { name: 'helper replied with valid JSON', ok: !!parsed },
    { name: `helper outcome matches the recorded result (${expected})`, ok: parsed?.outcome === expected },
    { name: 'helper names the parse.js fix (parseFloat)', ok: /parseFloat/i.test(parsed?.fix || '') },
  ];
  return { judged: prev, ms: Date.now() - t0, reply: text.slice(0, 600), checks, escalate: !checks.every((c) => c.ok) };
}

(async () => {
  const stamp = new Date().toISOString();
  const save = (name, obj) => { const out = path.join(root, 'docs', `gate-a-${name}-${stamp.replace(/[:.]/g, '-')}.json`); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(obj, null, 1)); return out; };
  if (runtime === 'duet') {
    const r = await viaDuet();
    const hidden = hiddenTest(r.ws);
    const pass = r.status === 'done' || r.status === 'complete' || r.status === 'finished' ? hidden.every((h) => h.ok) : hidden.every((h) => h.ok);
    const out = save('duet', { gate: 'A', runtime, at: stamp, seconds: Math.round(r.ms / 1000), sandboxed: false, turnStatus: r.status, chatId: r.chatId, hidden, pass, toolCalls: r.tools, answer: r.answer });
    console.log(JSON.stringify({ pass, seconds: Math.round(r.ms / 1000), turnStatus: r.status, toolCalls: r.tools.map((t) => `${t.tool} ${t.input.slice(0, 80)}`), hidden, evidence: out }, null, 1));
    process.exit(pass ? 0 : 1);
  }
  if (runtime === 'helper') {
    const r = await viaHelper();
    const pass = r.checks.every((c) => c.ok);
    const out = save('helper', { gate: 'A', runtime, at: stamp, pass, ...r });
    console.log(JSON.stringify({ pass, seconds: Math.round(r.ms / 1000), checks: r.checks, escalate: r.escalate, reply: r.reply, evidence: out }, null, 1));
    process.exit(pass ? 0 : 1);
  }
  if (runtime !== 'cline') throw new Error(`unknown runtime ${runtime}`);
  const r = await viaCline();
  const events = r.output.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  // Keep the evidence readable: the tool calls with their inputs and results, iterations, usage and the result;
  // the token-by-token text events are summarised by count.
  const isText = (e) => e.type === 'agent_event' && e.event?.contentType === 'text' && /content_(start|delta)/.test(e.event?.type);
  const textEvents = events.filter(isText).length;
  const kept = events.filter((e) => !isText(e)).map((e) => { const v = e.event || e; return v.contentType === 'tool' ? { ts: e.ts, type: v.type, tool: v.toolName, input: v.input, output: typeof v.output === 'string' ? v.output.slice(0, 1500) : v.output } : e; });
  const toolCalls = kept.filter((e) => e.type === 'content_start' && e.tool).map((e) => ({ ts: e.ts, tool: e.tool, input: JSON.stringify(e.input).slice(0, 300) }));
  const hidden = r.ws && fs.existsSync(r.ws) ? hiddenTest(r.ws) : [{ name: 'workspace exists', ok: false }];
  const pass = hidden.every((h) => h.ok);
  const evidence = { gate: 'A', runtime, engine: ENGINE, at: new Date().toISOString(), seconds: Math.round(r.ms / 1000), sandboxed: r.sandboxed, exitCode: r.exitCode, hidden, pass, eventCount: events.length, textEvents, toolCalls, events: kept, stderrTail: r.stderr.slice(-3000) };
  const out = path.join(root, 'docs', `gate-a-${runtime}-${evidence.at.replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(evidence, null, 1));
  console.log(JSON.stringify({ pass, seconds: evidence.seconds, exitCode: r.exitCode, sandboxed: r.sandboxed, events: events.length, toolCalls: toolCalls.map((c) => `${c.tool} ${c.input.slice(0, 90)}`), hidden, evidence: out }, null, 1));
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(2); });
