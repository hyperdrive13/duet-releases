// Inference baseline against the running engine (OpenAI-compatible streaming). node bench.js [url] [runs]
const url = process.argv[2] || 'http://127.0.0.1:8080';
const runs = Number(process.argv[3]) || 3;
const prompts = [
  { name: 'short', text: 'In two sentences, what does a torque converter do?', max: 160 },
  { name: 'long-prompt', text: 'Summarise the following in three bullet points.\n\n' + 'The engine control unit reads the crank and cam sensors, the mass air flow, intake air temperature, throttle position and oxygen sensors, then sets injector pulse width and ignition timing. '.repeat(40), max: 200 },
  { name: 'generation', text: 'Write a 300-word explanation of how a CAN bus arbitrates between two nodes that start sending at once.', max: 512 },
];
async function one(p) {
  const t0 = performance.now();
  const r = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: p.text }], max_tokens: p.max, stream: true, temperature: 0.6, chat_template_kwargs: { enable_thinking: false } }) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  let first = null, chunks = 0, buf = '', usage = null, timings = null, text = '';
  const dec = new TextDecoder();
  for await (const part of r.body) {
    buf += dec.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim(); if (d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch { continue; }
      const c = j.choices?.[0]?.delta?.content || j.choices?.[0]?.delta?.reasoning_content || '';
      if (c) { if (first == null) first = performance.now(); chunks++; text += c; }
      if (j.usage) usage = j.usage; if (j.timings) timings = j.timings;
    }
  }
  const end = performance.now();
  const genTok = usage?.completion_tokens ?? timings?.predicted_n ?? chunks;
  const promptTok = usage?.prompt_tokens ?? timings?.prompt_n ?? null;
  return { name: p.name, ttftMs: Math.round(first - t0), totalMs: Math.round(end - t0), promptTok, genTok,
    genTokPerSec: timings?.predicted_per_second ? Math.round(timings.predicted_per_second * 10) / 10 : Math.round((genTok / ((end - first) / 1000)) * 10) / 10,
    promptTokPerSec: timings?.prompt_per_second ? Math.round(timings.prompt_per_second) : (promptTok ? Math.round(promptTok / ((first - t0) / 1000)) : null) };
}
(async () => {
  const out = [];
  for (const p of prompts) for (let i = 0; i < runs; i++) { try { out.push(await one(p)); } catch (e) { out.push({ name: p.name, error: e.message.slice(0, 200) }); } }
  const med = (a) => { const s = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const summary = {};
  for (const p of prompts) { const r = out.filter((x) => x.name === p.name && !x.error); summary[p.name] = { n: r.length, ttftMs: med(r.map((x) => x.ttftMs)), genTokPerSec: med(r.map((x) => x.genTokPerSec)), promptTokPerSec: med(r.map((x) => x.promptTokPerSec)), promptTok: r[0]?.promptTok, genTok: med(r.map((x) => x.genTok)) }; }
  console.log(JSON.stringify({ at: new Date().toISOString(), url, runs: out, summary }, null, 1));
})();
