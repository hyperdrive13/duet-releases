/* Compute-node tests: a paired node reached over two addresses (two network
   ports, played here by 127.0.0.1 and 127.0.0.2), its status, requests spread
   over both paths, failover when one port goes dark, and the `auto` source
   sending work to the node while this PC is busy.

   The node is a fake DMX/1 server; nothing real is loaded. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4187, NODE_PORT = 4188;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-nodes-'));
fs.writeFileSync(path.join(DATA, 'network.json'), JSON.stringify({ lan: { enabled: false, port: 4186 } }));
fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ provider: 'sim' }));
const base = `http://127.0.0.1:${PORT}`;
let passed = 0;
const ok = (name, cond, extra = '') => { assert.ok(cond, `${name} ${extra}`); passed++; console.log('ok  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (p, opts = {}) => {
  const r = await fetch(base + p, { headers: { 'content-type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

/* ------------------------------------------------- fake node, two "ports" */
const hits = { '127.0.0.1': 0, '127.0.0.2': 0 };
const TOKEN = 'node-token-1';
function nodeServer(addr) {
  return http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/duet/hello') return send(200, { duet: true, id: 'node-1', name: 'node pc' });
    if (req.url === '/pair') return send(200, { ok: true, token: TOKEN, id: 'node-1', name: 'node pc' });
    if (req.headers['x-dmx-session'] !== TOKEN) return send(401, { error: 'pair first' });
    if (req.url === '/dmx/1/status') return send(200, { ready: true, busy: 0, model: 'node-model', engine: 'Duet Core', tps: 150 });
    if (req.url === '/dmx/1/engines') return send(200, { engines: [{ engine: 'node-model' }] });
    if (req.url === '/dmx/1/exchange') {
      hits[addr]++;
      res.writeHead(200, { 'content-type': 'application/x-dmx-stream' });
      res.write(JSON.stringify({ k: 'say', t: `from ${addr}` }) + '\n');
      res.write(JSON.stringify({ k: 'tally', in: 5, out: 3 }) + '\n');
      return res.end(JSON.stringify({ k: 'end' }) + '\n');
    }
    send(404, {});
  });
}
const portA = nodeServer('127.0.0.1'), portB = nodeServer('127.0.0.2');
await new Promise((r) => portA.listen(NODE_PORT, '127.0.0.1', r));
await new Promise((r) => portB.listen(NODE_PORT, '127.0.0.2', r));

const server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DUET_DATA: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

async function chat(source) {
  const r = await fetch(base + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source, messages: [{ role: 'user', content: 'hi' }], stream: true }) });
  return r.text();
}

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch {} await sleep(150); }

  const paired = await j('/api/peers/pair', { method: 'POST', body: { host: '127.0.0.1', port: NODE_PORT, code: '000000', hosts: '127.0.0.2' } });
  ok('a node pairs with both of its addresses', paired.peer?.id === 'node-1', JSON.stringify(paired));

  let nodes;
  for (let i = 0; i < 20; i++) { nodes = await j('/api/nodes'); if (nodes.nodes?.[0]?.paths?.every((p) => p.up) && nodes.nodes[0].status) break; await sleep(500); }
  const n = nodes.nodes[0];
  ok('both paths are probed and up', n.paths.length === 2 && n.paths.every((p) => p.up), JSON.stringify(n.paths));
  ok('the node reports its status', n.status?.ready === true && n.status.model === 'node-model');

  const replies = [];
  for (let i = 0; i < 4; i++) replies.push(await chat('peer:node-1'));
  ok('chat runs on the node', replies.every((t) => t.includes('from 127.0.0.')), replies[0].slice(0, 200));
  ok('requests are spread over both ports', hits['127.0.0.1'] > 0 && hits['127.0.0.2'] > 0, JSON.stringify(hits));

  portB.close(); portB.closeAllConnections?.();
  const before = hits['127.0.0.1'];
  const after = [];
  for (let i = 0; i < 3; i++) after.push(await chat('peer:node-1'));
  ok('one port down: every request still answers', after.every((t) => t.includes('from 127.0.0.1')), after.join(' | ').slice(0, 300));
  ok('the dead port is skipped', hits['127.0.0.1'] - before === 3);

  const idle = await j('/api/nodes');
  ok('auto stays on this PC while it is free', idle.autoNext === 'main', idle.autoNext);
  const srcs = await j('/api/sources');
  ok('auto is offered as a model source', srcs.sources.some((s) => s.id === 'auto'));
} catch (err) {
  console.error(err.message);
  console.error(log.slice(-1500));
  process.exitCode = 1;
} finally {
  server.kill();
  portA.close(); portB.close();
  await sleep(300);
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${process.exitCode ? 1 : 0} failed`);
}
