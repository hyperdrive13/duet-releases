// The Crew page's live stream, the team log and the chat address for other programs: `node test/live.test.mjs`
// (temporary data folder, a server on a free port with the built-in stand-in model; no GPU).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-live-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, typeof x === 'string' ? x : JSON.stringify(x)); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const U = `http://127.0.0.1:${port}`;
const srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: String(port), DUET_DATA: dir, DUET_NO_WARM: '1', DUET_PROVIDER: 'sim' }, stdio: 'ignore' });
const j = async (p, o) => { const r = await fetch(U + p, o && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) }); return { s: r.status, b: await r.json().catch(() => ({})) }; };
try {
  for (let i = 0; i < 80; i++) { try { await fetch(`${U}/api/station`); break; } catch { await wait(100); } }

  const got = [], ac = new AbortController();
  const live = await fetch(`${U}/api/crew/live`, { signal: ac.signal });
  ok('the live stream is an event stream', /event-stream/.test(live.headers.get('content-type')));
  (async () => { let t = ''; const d = new TextDecoder(); try { for await (const c of live.body) { t += d.decode(c, { stream: true }); const p = t.split('\n\n'); t = p.pop(); for (const x of p) if (x.startsWith('data:')) got.push(JSON.parse(x.slice(5))); } } catch { /* closed below */ } })();

  const r = await j('/api/pods', { name: '--Night Watch!--', role: 'looks', tools: ['read_file'] });
  ok('a name keeps no hyphens at its ends', r.b.pod?.name === 'night-watch', r.b);
  const g = await j('/api/pods');
  ok('the crew can be listed', g.s === 200 && g.b.pods.some((p) => p.name === 'night-watch') && g.b.tools.includes('read_file'));
  await wait(150);
  ok('the new agent shows on the live stream', got.some((e) => e.type === 'log' && e.row.who === 'night-watch'), got);
  const c = await j('/api/comms', { pod: r.b.pod?.id, text: 'say hello' });
  for (let i = 0; i < 60 && !got.some((e) => e.type === 'task' && !e.on); i++) await wait(100);
  const on = got.findIndex((e) => e.type === 'task' && e.on), off = got.findIndex((e) => e.type === 'task' && !e.on);
  ok('a task is announced when it starts and when it ends', c.s < 300 && on >= 0 && off > on && got[on].who === 'night-watch', got.filter((e) => e.type === 'task'));
  ok('events carry no task text beyond the log', !got.some((e) => e.type !== 'log' && JSON.stringify(e).includes('say hello')));
  ac.abort();

  ok('no team log chosen: empty', (await j('/api/crew/notes')).b.text === '');
  const f = path.join(dir, 'team.md'); fs.writeFileSync(f, '## one\nhello');
  await j('/api/mind', { settings: { team_log: f } });
  ok('the team log is read', (await j('/api/crew/notes')).b.text === '## one\nhello');
  fs.writeFileSync(path.join(dir, 'secret.json'), '{}'); await j('/api/mind', { settings: { team_log: path.join(dir, 'secret.json') } });
  ok('only .md and .txt files', Boolean((await j('/api/crew/notes')).b.error));

  const m = await j('/v1/chat/completions', { messages: [{ role: 'user', content: 'hello' }] });
  ok('other programs get an answer in the usual form', m.s === 200 && m.b.choices?.[0]?.message?.content?.length > 0 && m.b.object === 'chat.completion', m);
  const st = await (await fetch(`${U}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hello' }] }) })).text();
  ok('and streamed', st.includes('"chat.completion.chunk"') && st.trim().endsWith('data: [DONE]'), st.slice(-300));
  ok('malformed tools are refused clearly', (await j('/v1/chat/completions', { tools: [{}], messages: [{ role: 'user', content: 'x' }] })).s === 400);

  const pingTool = { type: 'function', function: { name: 'ping', description: 'Return a value', parameters: { type: 'object', properties: { v: { type: 'number' } }, required: ['v'] } } };
  const sentinel = path.join(dir, 'must-not-run.txt');
  const cmdTool = { type: 'function', function: { name: 'run_command', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } } };

  const tc = await j('/v1/chat/completions', {
    tools: [pingTool],
    messages: [{ role: 'user', content: '<tool_call>{"name":"ping","arguments":{"v":7}}</tool_call>' }]
  });
  const call0 = tc.b.choices?.[0]?.message?.tool_calls?.[0];
  ok('tools accepted and tool_calls returned (non-streaming)', tc.s === 200 && tc.b.choices?.[0]?.finish_reason === 'tool_calls' && call0?.type === 'function' && call0?.function?.name === 'ping' && JSON.parse(call0?.function?.arguments || '{}').v === 7 && !String(tc.b.choices?.[0]?.message?.content || '').includes('<tool_call>'), tc);

  const tcStreamRaw = await (await fetch(`${U}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, tools: [pingTool], messages: [{ role: 'user', content: '<tool_call>{"name":"ping","arguments":{"v":9}}</tool_call>' }] })
  })).text();
  const tcChunks = tcStreamRaw.split('\n\n').filter((x) => x.startsWith('data: {')).map((x) => JSON.parse(x.slice(6)));
  const streamedCall = tcChunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])[0];
  const streamedText = tcChunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  ok('tools streamed as tool_calls without leaking raw tags', streamedCall?.function?.name === 'ping' && JSON.parse(streamedCall?.function?.arguments || '{}').v === 9 && tcChunks.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls') && !streamedText.includes('<tool_call>') && tcStreamRaw.trim().endsWith('data: [DONE]'), tcStreamRaw.slice(-400));

  const tcNone = await j('/v1/chat/completions', {
    tools: [pingTool],
    tool_choice: 'none',
    messages: [{ role: 'user', content: '<tool_call>{"name":"ping","arguments":{"v":3}}</tool_call>' }]
  });
  ok('tool_choice none returns plain text without tool_calls', tcNone.s === 200 && tcNone.b.choices?.[0]?.finish_reason === 'stop' && !tcNone.b.choices?.[0]?.message?.tool_calls, tcNone);

  const follow = await j('/v1/chat/completions', {
    tools: [pingTool],
    messages: [
      { role: 'user', content: 'check ping' },
      { role: 'assistant', content: null, tool_calls: [call0 || { id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{"v":7}' } }] },
      { role: 'tool', tool_call_id: call0?.id || 'call_1', content: '{"pong":7}' }
    ]
  });
  ok('multi-turn assistant tool_calls and tool role messages accepted', follow.s === 200 && follow.b.choices?.[0]?.message?.content?.length > 0, follow);

  const neverRun = await j('/v1/chat/completions', {
    tools: [cmdTool],
    messages: [{ role: 'user', content: '<tool_call>{"name":"run_command","arguments":{"cmd":"x"}}</tool_call>' }]
  });
  ok('tools are never executed by the server', neverRun.s === 200 && neverRun.b.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === 'run_command' && !fs.existsSync(sentinel), neverRun);

  const { extractToolCalls } = await import('../server/openai.js');
  if (typeof extractToolCalls === 'function') {
    const q = extractToolCalls('<tool_call><function=ping><parameter=v>42</parameter></function></tool_call>', [{ name: 'ping' }]);
    ok('extractToolCalls parses Qwen XML call and sets content null when empty', q.content === null && q.tool_calls.length === 1 && q.tool_calls[0].function.name === 'ping' && JSON.parse(q.tool_calls[0].function.arguments).v === 42, q);
    const bare = extractToolCalls('{"name":"ping","arguments":{"v":5}} {"name":"evil","arguments":{}}', [{ name: 'ping' }]);
    ok('extractToolCalls accepts bare JSON for declared tools and ignores undeclared ones', bare.tool_calls.length === 1 && bare.tool_calls[0].function.name === 'ping' && JSON.parse(bare.tool_calls[0].function.arguments).v === 5, bare);
  } else {
    ok('extractToolCalls is exported', false, 'missing export');
  }
  ok('pictures are refused clearly', (await j('/v1/chat/completions', { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] })).s === 400);
  ok('a model list', (await j('/v1/models')).b.object === 'list');
  const evil = await fetch(`${U}/v1/chat/completions`, { method: 'POST', headers: { origin: 'https://example.com', 'content-type': 'text/plain' }, body: '{}' });
  ok('a web page cannot use it', evil.status === 403);
} finally { srv.kill(); await wait(300); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
