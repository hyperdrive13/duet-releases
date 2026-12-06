// Interactive latency under background load (acceptance L): foreground first-token time and speed, alone and while
// N background generations run on the same engine. node loadlat.js [url] [bgStreams] [runs] [gateSlots]
// gateSlots > 0: the background streams go through Duet's SlotGate with that many permits (as Duet now does).
const path = require('path');
const url = process.argv[2] || 'http://127.0.0.1:8080';
const bgN = Number(process.argv[3]) || 1;
const runs = Number(process.argv[4]) || 5;
const gateSlots = Number(process.argv[5]) || 0;
const gate = gateSlots ? new (require(path.join(__dirname, '..', '..', 'src', 'slotgate.js')).SlotGate)({ limit: () => gateSlots }) : null;
async function stream(text, max, signal) {
  const t0 = performance.now();
  const r = await fetch(`${url}/v1/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: text }], max_tokens: max, stream: true, temperature: 0.6, reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } }) });
  let first = null, n = 0, buf = '';
  const dec = new TextDecoder();
  for await (const part of r.body) {
    buf += dec.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
      try { const j = JSON.parse(line.slice(5)); const c = j.choices?.[0]?.delta?.content || j.choices?.[0]?.delta?.reasoning_content; if (c) { if (first == null) first = performance.now(); n++; } } catch { /* partial */ }
    }
  }
  const end = performance.now();
  return { ttft: first - t0, tps: n / ((end - first) / 1000) };
}
const fg = (i) => stream(`Question ${i}: in one sentence, why do diesel engines not need spark plugs?`, 60);
const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
(async () => {
  const alone = [];
  for (let i = 0; i < runs; i++) alone.push(await fg(i));
  const ctl = new AbortController();
  const bg = Array.from({ length: bgN }, (_, k) => (async () => {
    while (!ctl.signal.aborted) {
      let release = null;
      try { if (gate) release = await gate.acquire(ctl.signal); await stream(`Background job ${k}: write a long, detailed essay about the history of fuel injection.`, 800, ctl.signal); } catch { /* aborted */ } finally { release?.(); }
    }
  })());
  await new Promise((r) => setTimeout(r, 3000)); // let the background streams get going
  const loaded = [];
  for (let i = 0; i < runs; i++) loaded.push(await fg(100 + i));
  ctl.abort(); await Promise.allSettled(bg);
  const s = (a) => ({ ttftMs: Math.round(med(a.map((x) => x.ttft))), tokPerSec: Math.round(med(a.map((x) => x.tps)) * 10) / 10 });
  console.log(JSON.stringify({ at: new Date().toISOString(), bgStreams: bgN, gateSlots, runs, alone: s(alone), underLoad: s(loaded) }, null, 1));
})();
