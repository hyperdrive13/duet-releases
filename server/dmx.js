/* DMX/1 — Duet Matrix Exchange, protocol version 1.

   Duet Matrix's own wire. Everything Duet serves speaks it: Duet-to-Duet peer
   links, the phone bridge, and the SERAVEX core. (Outside engines are reached
   through internal adapters in providers.js; Duet itself never serves their
   format.)

   Routes (all under /dmx/1):
     GET  /dmx/1/hello      → { dmx: 1, node: { id, name }, caps: [...] }
     GET  /dmx/1/engines    → { engines: [{ engine, label, origin }] }
     POST /dmx/1/exchange   ← { engine, turns: [{ who, say }], tune: { heat, nucleus, span, keep, floor, echo, seed }, flow }
                              heat=temperature · nucleus=top-p · span=max reply tokens · keep=top-k · floor=min-p · echo=repeat penalty
                              who: "owner" (the person) | "duet" (the model) | "frame" (standing instructions)
                            → flow=false: { engine, say, tally: { in, out } }
                            → flow=true:  content-type application/x-dmx-stream, one JSON frame per line:
                                           {"k":"say","t":"…"}  text piece
                                           {"k":"tally","in":n,"out":n}
                                           {"k":"fault","why":"…"}
                                           {"k":"end"}
     POST /dmx/1/measure    ← { text } → { count }
     GET  /dmx/1/status     → { ready, busy, model, engine, tps, vram_used_gb, vram_total_gb }   (compute nodes)

   Auth: header  x-dmx-session: <session token>  (issued by pairing).       */

export const DMX_VERSION = 1;
export const DMX_STREAM_TYPE = 'application/x-dmx-stream';
export const DMX_HEADER = 'x-dmx-session';

const ROLE_TO_WHO = { user: 'owner', assistant: 'duet', system: 'frame' };
const WHO_TO_ROLE = { owner: 'user', duet: 'assistant', frame: 'system' };

export const toTurns = (messages) => (messages || []).filter((m) => m && typeof m.content === 'string').map((m) => ({ who: ROLE_TO_WHO[m.role] || 'owner', say: m.content }));
export const fromTurns = (turns) => (Array.isArray(turns) ? turns : []).filter((t) => t && typeof t.say === 'string').map((t) => ({ role: WHO_TO_ROLE[t.who] || 'user', content: t.say }));
export const toTune = (p = {}) => ({ ...(p.temperature !== undefined ? { heat: p.temperature } : {}), ...(p.top_p !== undefined ? { nucleus: p.top_p } : {}), ...(p.max_tokens ? { span: p.max_tokens } : {}), ...(p.top_k !== undefined ? { keep: p.top_k } : {}), ...(p.min_p !== undefined ? { floor: p.min_p } : {}), ...(p.repeat_penalty !== undefined ? { echo: p.repeat_penalty } : {}), ...(p.seed !== undefined ? { seed: p.seed } : {}), ...(p.think !== undefined ? { think: Boolean(p.think) } : {}), ...(p.think_budget ? { think_budget: Number(p.think_budget) } : {}), ...(p.show_think ? { show_think: true } : {}) });
export const fromTune = (t = {}) => ({ ...(t.heat !== undefined ? { temperature: Number(t.heat) } : {}), ...(t.nucleus !== undefined ? { top_p: Number(t.nucleus) } : {}), ...(t.span ? { max_tokens: Number(t.span) } : {}), ...(t.keep !== undefined ? { top_k: Number(t.keep) } : {}), ...(t.floor !== undefined ? { min_p: Number(t.floor) } : {}), ...(t.echo !== undefined ? { repeat_penalty: Number(t.echo) } : {}), ...(t.seed !== undefined ? { seed: Number(t.seed) } : {}), ...(t.think !== undefined ? { think: Boolean(t.think) } : {}) });

/* ------------------------------------------------------------------ client */
const headersFor = (token) => ({ 'content-type': 'application/json', ...(token ? { [DMX_HEADER]: token } : {}) });

export async function dmxEngines(base, token, timeout = 4000) {
  const r = await fetch(`${base}/dmx/1/engines`, { headers: headersFor(token), signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`DMX engines ${r.status}`);
  const j = await r.json();
  return (Array.isArray(j.engines) ? j.engines : []).map((e) => String(e.engine)).filter(Boolean);
}

export async function dmxHello(base, token, timeout = 2500) {
  const r = await fetch(`${base}/dmx/1/hello`, { headers: headersFor(token), signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`DMX hello ${r.status}`);
  const j = await r.json();
  if (j.dmx !== DMX_VERSION) throw new Error('not a DMX/1 node');
  return j;
}

/* Streams an exchange: yields {delta} pieces and one {usage}. */
export async function* dmxExchange(base, token, { engine, messages, params, signal }) {
  const r = await fetch(`${base}/dmx/1/exchange`, {
    method: 'POST', headers: headersFor(token), signal,
    body: JSON.stringify({ engine, turns: toTurns(messages), tune: toTune(params), flow: true })
  });
  if (!r.ok || !r.body) {
    const t = await r.text().catch(() => '');
    let why = t.slice(0, 300);
    try { why = JSON.parse(t).why || why; } catch {}
    throw new Error(`DMX ${r.status}: ${why || r.statusText}`);
  }
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let f;
      try { f = JSON.parse(line); } catch { continue; }
      if (f.k === 'say' && f.t) yield { delta: f.t };
      else if (f.k === 'tally') yield { usage: { prompt_tokens: Number(f.in) || 0, completion_tokens: Number(f.out) || 0 } };
      else if (f.k === 'fault') throw new Error(f.why || 'DMX fault');
      else if (f.k === 'end') return;
    }
  }
}

/* ------------------------------------------------------------------ server */
/* Serves DMX/1 for this node.
   node: { id, name }
   engines(): Promise<[{ engine, label, origin }]>
   exchange({ engine, messages, params, signal }): async iterator of {delta}|{usage}
   measure(text): number                                                   */
export async function dmxServe(req, res, url, { node, engines, exchange, measure, readBody, onExchange, status, load, agentTask, agentStatus }) {
  const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const p = url.pathname.replace(/\/+$/, '');
  if (p === '/dmx/1/hello' && req.method === 'GET') return send(200, { dmx: DMX_VERSION, node, caps: ['exchange', 'flow', 'tally', 'measure', ...(status ? ['status'] : [])] });
  // GET /dmx/1/status → { ready, busy, model, engine, tps, vram_used_gb, vram_total_gb, gpu } (compute-node load sharing)
  if (p === '/dmx/1/status' && req.method === 'GET' && status) return send(200, await status());
  // GET /dmx/1/bulk?mb=N → N MB (max 512) of zeros: measures a network path's throughput (hardware link test)
  if (p === '/dmx/1/bulk' && req.method === 'GET') {
    const mb = Math.max(1, Math.min(512, Number(url.searchParams.get('mb')) || 64));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(mb << 20), 'cache-control': 'no-store' });
    const chunk = Buffer.alloc(1 << 20);
    let sent = 0;
    const pump = () => { while (sent < mb) { sent++; if (!res.write(chunk)) return res.once('drain', pump); } res.end(); };
    return pump();
  }
  // POST /dmx/1/agent { task } → this node's head agent takes the task (if its owner allows): { id }
  // GET  /dmx/1/agent/<id>      → { status, output, error }
  if (p === '/dmx/1/agent' && req.method === 'POST' && agentTask) {
    const b = await readBody(req);
    try { return send(200, await agentTask(String(b.task || ''), String(b.from || ''))); } catch (err) { return send(err.status || 400, { why: err.message }); }
  }
  if (p.startsWith('/dmx/1/agent/') && req.method === 'GET' && agentStatus) {
    const r = await agentStatus(decodeURIComponent(p.slice('/dmx/1/agent/'.length)));
    return r ? send(200, r) : send(404, { why: 'unknown task' });
  }
  // POST /dmx/1/load { model } → this node loads a model from its own disk (only if its owner allows remote loads)
  if (p === '/dmx/1/load' && req.method === 'POST' && load) {
    const b = await readBody(req);
    try { return send(200, await load(String(b.model || ''))); } catch (err) { return send(err.status || 400, { why: err.message }); }
  }
  if (p === '/dmx/1/engines' && req.method === 'GET') return send(200, { engines: await engines() });
  if (p === '/dmx/1/measure' && req.method === 'POST') {
    const b = await readBody(req);
    return send(200, { count: measure(String(b.text || '')) });
  }
  if (p === '/dmx/1/exchange' && req.method === 'POST') {
    const b = await readBody(req);
    const messages = fromTurns(b.turns);
    if (!messages.length) return send(400, { why: 'no turns' });
    const params = fromTune(b.tune);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    onExchange?.(b.engine, messages.length);
    const it = exchange({ engine: b.engine, messages, params, signal: ac.signal });
    if (b.flow) {
      res.writeHead(200, { 'content-type': DMX_STREAM_TYPE, 'cache-control': 'no-store' });
      const frame = (o) => res.write(JSON.stringify(o) + '\n');
      try {
        for await (const ev of it) {
          if (ev.delta) frame({ k: 'say', t: ev.delta });
          if (ev.usage) frame({ k: 'tally', in: ev.usage.prompt_tokens || 0, out: ev.usage.completion_tokens || 0 });
        }
        frame({ k: 'end' });
      } catch (err) {
        frame({ k: 'fault', why: err.message });
      }
      return res.end();
    }
    let say = '', tally = { in: 0, out: 0 };
    try {
      for await (const ev of it) {
        if (ev.delta) say += ev.delta;
        if (ev.usage) tally = { in: ev.usage.prompt_tokens || 0, out: ev.usage.completion_tokens || 0 };
      }
    } catch (err) { return send(502, { why: err.message }); }
    return send(200, { engine: b.engine, say, tally });
  }
  return send(404, { why: 'unknown DMX route' });
}
