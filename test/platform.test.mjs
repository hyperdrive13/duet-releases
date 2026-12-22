/* Platform tests: agents with real tool calls, governance and approvals, the
   audit chain, evolution, usage, terminal, artifacts, the phone bridge and
   pairing, DMX/1, and switching engines without losing memory.

   A fake outside engine (chat-completions wire, reached through the relay
   adapter) plays the model, so no real model is ever loaded. The engine-host
   test uses the weightless "echo" kind. Everything runs in a throwaway data
   folder. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4197, LAN = 4198, FAKE = 4199;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-platform-'));
fs.writeFileSync(path.join(DATA, 'network.json'), JSON.stringify({ lan: { enabled: false, port: LAN } }));
const base = `http://127.0.0.1:${PORT}`;
let passed = 0;
const ok = (name, cond, extra = '') => { assert.ok(cond, `${name} ${extra}`); passed++; console.log('ok  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (p, opts = {}) => {
  const r = await fetch(base + p, { headers: { 'content-type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, ...body };
};

/* ---------------------------------------------------- fake outside engine */
// Turn 1: ask for write_file, then artifact; turn 2: final answer. A prompt
// containing "DELETE" asks for a risky command instead.
const seenBy = { system: [] };
const fake = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  try { const b0 = JSON.parse(raw || '{}'); for (const m of b0.messages || []) if (m.role === 'system' || m.role === 'user') seenBy.system.push({ auth: req.headers.authorization || '', text: m.content }); } catch {}
  if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'fake-7b' }] })); }
  const body = JSON.parse(raw || '{}');
  const msgs = body.messages || [];
  const toolMsgs = msgs.filter((m) => m.role === 'tool');
  const user = msgs.filter((m) => m.role === 'user').pop()?.content || '';
  const reply = (message, usage = { prompt_tokens: 50, completion_tokens: 20 }) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: message.content || 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage }));
  };
  if (!body.tools) return reply({ role: 'assistant', content: /Score/.test(user) ? '82' : 'A plain answer from fake-7b.' });
  if (/DELETE/.test(user) && !toolMsgs.length) {
    return reply({ role: 'assistant', content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'Remove-Item -Recurse .\\nothing-here' }) } }] });
  }
  if (!toolMsgs.length) {
    return reply({ role: 'assistant', content: null, tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello/hello.txt', content: 'hi from the crew' }) } },
      { id: 'c2', type: 'function', function: { name: 'artifact', arguments: JSON.stringify({ name: 'radar.html', content: '<h1>radar</h1>', detail: 'canvas · no deps' }) } }
    ] });
  }
  reply({ role: 'assistant', content: `Done. Tool results: ${toolMsgs.map((m) => m.content.slice(0, 40)).join(' | ')}` });
});
await new Promise((r) => fake.listen(FAKE, '127.0.0.1', r));

/* --------------------------------------------------------------- server */
const server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DUET_PREMIUM: '0', DUET_DATA: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

async function waitTaskDone(id, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await j(`/api/tasks/${id}`);
    if (r.task && r.task.status !== 'running') return r.task;
    await sleep(250);
  }
  throw new Error('task did not finish');
}

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch {} await sleep(150); }

  const st = await j('/api/station');
  ok('station lists 5 bays, 9 pods, 3 schedules', st.bays.length === 5 && st.pods.length === 9 && st.schedules.length === 3);
  ok('cloud bays without keys are not ready', st.bays.find((b) => b.id === 'claude').ready === false && st.bays.find((b) => b.id === 'local').ready === true);

  // sim engine: a plain task finishes
  let t = (await j('/api/dispatch', { method: 'POST', body: { text: 'say hello', bay: 'local' } })).task;
  t = await waitTaskDone(t.id);
  ok('a task on the simulated engine finishes', t.status === 'done' && t.output.length > 0);

  // switch the main engine to the fake outside engine (relay adapter)
  const cfg = await j('/api/config', { method: 'POST', body: { provider: 'engine', baseUrl: `http://127.0.0.1:${FAKE}/v1` } });
  ok('main engine can point at an outside engine', cfg.state.provider === 'engine');

  t = (await j('/api/dispatch', { method: 'POST', body: { text: 'build the radar page', bay: 'local' } })).task;
  t = await waitTaskDone(t.id);
  ok('agent runs real tools (write_file + artifact) and finishes', t.status === 'done' && t.toolCalls === 2 && /wrote/.test(t.output), JSON.stringify(t).slice(0, 300));
  ok('write_file wrote into the workspace', fs.readFileSync(path.join(DATA, 'workspace', 'hello', 'hello.txt'), 'utf8') === 'hi from the crew');
  const arts = await j('/api/artifacts');
  ok('artifact appears in the gallery with its detail', arts.items.some((a) => a.name === 'radar.html' && a.detail === 'canvas · no deps'));

  // risky command waits for the owner; deny it
  t = (await j('/api/dispatch', { method: 'POST', body: { text: 'DELETE the folder', bay: 'local' } })).task;
  let gov;
  for (let i = 0; i < 40; i++) { gov = await j('/api/governance'); if (gov.approvals.length) break; await sleep(150); }
  ok('a recursive delete waits for owner approval', gov.approvals.length === 1 && gov.approvals[0].risk === 'recursive delete');
  await j(`/api/approvals/${gov.approvals[0].id}`, { method: 'POST', body: { ok: false } });
  t = await waitTaskDone(t.id);
  ok('a denied action is reported back to the agent', t.status === 'done' && /declined/.test(t.output));

  // governance switches block tools
  await j('/api/governance', { method: 'POST', body: { perms: { writes: false } } });
  t = await waitTaskDone((await j('/api/dispatch', { method: 'POST', body: { text: 'build again', bay: 'local' } })).task.id);
  ok('switching file writes off blocks write_file', /blocked/.test(t.output));
  await j('/api/governance', { method: 'POST', body: { perms: { writes: true } } });

  // emergency stop
  await j('/api/estop', { method: 'POST', body: { on: true } });
  const blocked = await j('/api/dispatch', { method: 'POST', body: { text: 'x', bay: 'local' } });
  ok('emergency stop refuses new tasks', blocked.status === 400 && /emergency/.test(blocked.error));
  await j('/api/estop', { method: 'POST', body: { on: false } });

  // audit chain
  let v = await j('/api/audit/verify');
  ok('audit chain verifies', v.ok && v.entries > 5);
  const auditFile = path.join(DATA, 'audit.jsonl');
  const original = fs.readFileSync(auditFile, 'utf8');
  fs.writeFileSync(auditFile, original.replace('"dispatch"', '"dispatcH"'));
  v = await j('/api/audit/verify');
  ok('editing one audit line breaks the chain', v.ok === false);
  fs.writeFileSync(auditFile, original);

  // usage
  const u = await j('/api/usage');
  ok('usage counts the local engine', u.rows.some((r) => r.source === 'Local' && r.prompt + r.completion > 0));

  // evolution trial on the fake engine (judge answers 82)
  await j('/api/evolution/run', { method: 'POST' });
  let evo;
  for (let i = 0; i < 600; i++) { evo = await j('/api/evolution'); if (!evo.running && evo.experiments.length) break; await sleep(200); }
  ok('an evolution trial scores and records a result', evo.experiments.length === 1 && evo.experiments[0].before === 82);

  // matrix settings drive the server
  const ms = await j('/api/mind', { method: 'POST', body: { settings: { temperature: 0.42, recall_depth: 3 } } });
  const stt = await j('/api/state');
  ok('Matrix settings reach the engine params', ms.settings.temperature === 0.42 && stt.state.params.temperature === 0.42);

  // terminal
  const term = await fetch(base + '/api/term', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 't1', line: 'echo duet-terminal' }) }).then((r) => r.text());
  ok('terminal runs a real command', term.includes('duet-terminal') && term.includes('"type":"done"'));
  await fetch(base + '/api/term', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 't1', line: 'cd hello' }) }).then((r) => r.text());
  const ls = await fetch(base + '/api/term', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 't1', line: process.platform === 'win32' ? 'Get-ChildItem -Name' : 'ls' }) }).then((r) => r.text());
  ok('terminal keeps its folder after cd', ls.includes('hello.txt'));

  // memory survives an engine switch
  await j('/api/memory', { method: 'POST', body: { type: 'fact', text: 'The owner is still choosing between two models.' } });
  const memBefore = (await j('/api/memory')).items.length;
  await j('/api/engine/load', { method: 'POST', body: { model: 'echo', kind: 'echo' } });
  let h;
  for (let i = 0; i < 100; i++) { h = await j('/api/engine'); if (h.state !== 'loading') break; await sleep(200); }
  if (h.state === 'ready') {
    await j('/api/config', { method: 'POST', body: { provider: 'host' } });
    const sse = await fetch(base + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'ping host' }], prompt: 'ping host' }) }).then((r) => r.text());
    const said = sse.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))).filter((e) => e.type === 'delta').map((e) => e.text).join('');
    ok('chat runs through the Duet engine host over DMX/1', said.includes('[echo engine] ping host') && sse.includes('"type":"done"'), said);
    await j('/api/engine/load', { method: 'POST', body: { model: 'echo', kind: 'echo' } });
    for (let i = 0; i < 100; i++) { h = await j('/api/engine'); if (h.state !== 'loading') break; await sleep(200); }
    ok('switching the loaded engine works', h.state === 'ready');
    await j('/api/engine/unload', { method: 'POST' });
  } else {
    console.log(`skip engine host chat (python not usable here: ${h.why})`);
  }
  const memAfter = (await j('/api/memory')).items;
  ok('memory is untouched by loading, switching and unloading engines', memAfter.length === memBefore && memAfter.some((m) => /two models/.test(m.text)));
  ok('a backup of memory is taken before a model change', fs.readdirSync(path.join(DATA, 'backups')).length >= 1);
  await j('/api/config', { method: 'POST', body: { provider: 'sim' } });

  // Private memory: a cloud bay never sees the owner's memories
  await j('/api/bays/chatgpt', { method: 'POST', body: { apiKey: 'test-key', baseUrl: `http://127.0.0.1:${FAKE}/v1`, model: 'fake-7b' } });
  await j('/api/memory', { method: 'POST', body: { type: 'fact', text: 'Secret radar fact for privacy test.' } });
  seenBy.system.length = 0;
  t = await waitTaskDone((await j('/api/dispatch', { method: 'POST', body: { text: 'build the radar page', bay: 'chatgpt' } })).task.id);
  const cloudSaw = seenBy.system.filter((x) => x.auth === 'Bearer test-key').map((x) => x.text).join('\n');
  ok('a cloud bay runs the agent with its own key', t.status === 'done' && cloudSaw.length > 0);
  ok('Private memory: the cloud bay never receives memories', !/Secret radar fact/.test(cloudSaw) && !/Things you remember/.test(cloudSaw));
  await j('/api/config', { method: 'POST', body: { provider: 'engine' } });
  seenBy.system.length = 0;
  await waitTaskDone((await j('/api/dispatch', { method: 'POST', body: { text: 'build the radar page', bay: 'local' } })).task.id);
  await j('/api/config', { method: 'POST', body: { provider: 'sim' } });
  ok('the local engine does recall memories', seenBy.system.some((x) => /Secret radar fact/.test(x.text)));

  // phone bridge + pairing + DMX/1
  const net = await j('/api/network/lan', { method: 'POST', body: { enabled: true } });
  ok('phone bridge starts on the LAN port', net.lan.enabled && net.url.includes(`:${LAN}`));
  const lan = `http://127.0.0.1:${LAN}`;
  const noAuth = await fetch(`${lan}/api/state`);
  ok('the bridge refuses unpaired requests', noAuth.status === 401);
  const pairPage = await (await fetch(`${lan}/`)).text();
  ok('an unpaired browser gets the pair page', pairPage.includes('Pair this device'));
  const bad = await fetch(`${lan}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '000000x' }) });
  ok('a wrong code is refused', bad.status === 401);
  const phone = await fetch(`${lan}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: net.code, name: 'test phone' }) });
  const cookie = phone.headers.get('set-cookie').split(';')[0];
  const remoteState = await fetch(`${lan}/api/state`, { headers: { cookie } });
  ok('a paired phone can use the app', remoteState.ok);
  const remoteShutdown = await fetch(`${lan}/api/shutdown`, { method: 'POST', headers: { cookie } });
  ok('a phone cannot shut the PC app down', remoteShutdown.status === 403);
  const csrf = await fetch(`${lan}/api/state`, { headers: { cookie, origin: 'http://evil.example' } });
  ok('the bridge blocks cross-site requests', csrf.status === 403);

  const peer = await (await fetch(`${lan}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: net.code, name: 'peer duet', kind: 'peer' }) })).json();
  const hello = await (await fetch(`${lan}/dmx/1/hello`, { headers: { 'x-dmx-session': peer.token } })).json();
  ok('DMX/1 hello identifies the node', hello.dmx === 1 && hello.node.id === net.id);
  const flow = await (await fetch(`${lan}/dmx/1/exchange`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dmx-session': peer.token }, body: JSON.stringify({ turns: [{ who: 'owner', say: 'hello peer' }], tune: { heat: 0.2 }, flow: true }) })).text();
  const frames = flow.trim().split('\n').map((l) => JSON.parse(l));
  ok('DMX/1 exchange streams say/tally/end frames', frames.some((f) => f.k === 'say') && frames.some((f) => f.k === 'tally') && frames.at(-1).k === 'end');
  const peerApp = await fetch(`${lan}/api/state`, { headers: { 'x-dmx-session': peer.token } });
  ok('a peer session cannot use the app API', peerApp.status === 403);

  let locked = 0;
  for (let i = 0; i < 6; i++) { const r = await fetch(`${lan}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'nope' }) }); if (r.status === 429) locked++; }
  ok('repeated wrong codes lock the address out', locked >= 1);

  await j('/api/network/lan', { method: 'POST', body: { enabled: false } });

  console.log(`\n${passed} passed, 0 failed`);
} catch (err) {
  console.error(err);
  console.error('--- server log ---\n' + log.slice(-3000));
  process.exitCode = 1;
} finally {
  server.kill();
  fake.close();
  await sleep(300);
  fs.rmSync(DATA, { recursive: true, force: true });
}
