// Shared by registry.test.mjs and spar.test.mjs: throwaway Duet servers (temporary data folders) on a scripted stand-in
// for the model. Each Duet asks the stand-in under its own name, so a script knows whose model it is playing.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(120); } };
export function counter() {
  let pass = 0, fail = 0;
  const ok = (name, cond, x = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, typeof x === 'string' ? x : JSON.stringify(x).slice(0, 600)); } };
  return { ok, end: () => { console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }, failed: (m) => { fail++; console.log('FAIL', m); } };
}

/* The stand-in. script(who, messages, system): a string is the reply, [tool, args] a tool call. */
export const GOOD_FORM = '{"fits":"yes","private":"no","harm":"no","hides":"no","commands":"no"}';
export async function model(script) {
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const who = req.url.split('/')[1];
    if (req.url.endsWith('/models')) { res.setHeader('content-type', 'application/json'); return res.end('{"data":[{"id":"stand-in"}]}'); }
    const j = JSON.parse(b || '{}'), sys = String(j.messages.find((m) => m.role === 'system')?.content || '');
    const s = await script(who, j.messages, sys);
    if (res.destroyed) return;
    if (j.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const p of String(s).match(/[\s\S]{1,40}/g) || ['']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`); return res.end('data: [DONE]\n\n'); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: Array.isArray(s) ? { role: 'assistant', content: '', tool_calls: [{ id: `c${Date.now()}`, type: 'function', function: { name: s[0], arguments: JSON.stringify(s[1]) } }] } : { role: 'assistant', content: String(s) } }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.close(); srv.closeAllConnections?.(); } };
}

export function duet(port, { who, base, sim = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-mesh-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(sim ? { provider: 'sim' } : { provider: 'engine', baseUrl: `${base}/${who}/v1` }));
  // its own host port: a throwaway Duet must never find the engine of the real one
  const p = spawn(process.execPath, ['server/index.js'], { cwd: APP, env: { ...process.env, DUET_DATA: dir, PORT: String(port), DUET_HOST_PORT: String(port + 500), DUET_NO_WARM: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  const api = async (m, u, b) => { const r = await fetch(url + u, { method: m, headers: { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `${u}: ${r.status}`); return j; };
  // an agent of this Duet uses one tool; what the tool answered comes back
  const agent = async (tool, args) => {
    const { task } = await api('POST', '/api/dispatch', { text: `[[${tool}]] ${Buffer.from(JSON.stringify(args)).toString('base64')}`, pod: 'seravex' });
    const t = await until(async () => { const x = (await api('GET', `/api/tasks/${task.id}`)).task; return x.status !== 'running' && x; });
    return String(t?.output || '');
  };
  return { dir, p, url, api, agent, art: path.join(dir, 'workspace', 'artifacts'), log: () => log, up: () => until(async () => { try { return (await fetch(url + '/api/health')).ok; } catch { return false; } }) };
}
/* The part of a script that plays an agent for duet().agent(). */
export function playAgent(messages) {
  const user = messages.find((m) => m.role === 'user' && /\[\[(\w+)\]\] [\w+/=]+/.test(String(m.content))); if (!user) return null;
  const [, tool, args] = /\[\[(\w+)\]\] ([\w+/=]+)/.exec(String(user.content)), got = messages.filter((m) => m.role === 'tool').at(-1);
  return got ? `GOT ${String(got.content)}` : [tool, JSON.parse(Buffer.from(args, 'base64').toString('utf8'))];
}
export async function link(A, B, pa, pb, names = ['Alpha', 'Beta']) {
  await A.api('POST', '/api/links/settings', { enabled: true, port: pa, public_url: `http://127.0.0.1:${pa}`, name: names[0], sync_every_min: 1440 });
  await B.api('POST', '/api/links/settings', { enabled: true, port: pb, public_url: `http://127.0.0.1:${pb}`, name: names[1], sync_every_min: 1440 });
  const { invite } = await A.api('POST', '/api/links/invite');
  await B.api('POST', '/api/links/accept', { invite });
  await sleep(400);
}
