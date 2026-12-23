import { $, $$, esc, icon, renderMarkdown, sparkline, toast, modal, fmtK, uid, fmtDur, lookName, isCalm } from '../lib.js';
import { CATALOG } from '../seed.js';
import { initCity } from '../canvas.js';

let stopCity = null;
let timers = [];
let waveRaf = 0;
let started = Date.now();
/* Chat is the agent only. Two models side by side (debate, judge) live in their own tab (views/duet.js); each keeps
   its own thread. */
let MODE = 'agent';
function setMode(ctx, mode) {
  const c = ctx.state.chat;
  c.threads ||= { agent: [], duet: [] };
  if (MODE !== mode || !c._moded) { c.threads[MODE] = c._moded ? c.thread : (c.thread || []); c._moded = true; }
  MODE = mode;
  c.thread = c.threads[mode] || (c.threads[mode] = []);
}

function turnHTML(t) {
  if (t.role === 'user') {
    return `<div class="turn user" data-tid="${esc(t.id || '')}">
      <div class="who">YOU · OPERATOR</div>
      <div class="bubble"><div class="md">${renderMarkdown(t.text)}</div></div>
      <div class="meta">${esc(t.at || '')}</div>
    </div>`;
  }
  const tag = t.lane === 'J' ? 'FINAL' : `LANE ${esc(t.lane || 'A')}${(t.round || 1) > 1 ? ` · ROUND ${t.round}` : ''}`;
  return `<div class="turn ai" data-tid="${esc(t.id || '')}" style="--lane:${t.color || 'var(--cyan)'}">
    <div class="who" style="color:${t.color || 'var(--cyan)'}"><i></i>${esc(t.model || 'LOCAL')} · ${tag}</div>
    <div class="bubble"><div class="md">${renderMarkdown(t.text)}</div></div>
    <div class="meta"><b>${esc(t.model || 'local')}</b><span>${t.tokens || 0} tok</span><span>${t.ms || 0} ms</span>${t.refused ? '<span class="red">refusal</span>' : ''}<span>${esc(t.at || '')}</span></div>
  </div>`;
}

/* One user/assistant pair per exchange for lane k: the judge's final reply
   when there was one, else lane k's last-round answer. */
function laneHistory(thread, k) {
  const out = [];
  let group = null;
  const flush = () => {
    if (!group) return;
    const ok = group.ai.filter((t) => t.text && !t.failed && !t.stopped);
    const pick = ok.find((t) => t.lane === 'J') || ok.filter((t) => t.lane === k).sort((a, b) => (b.round || 1) - (a.round || 1))[0];
    out.push({ role: 'user', content: group.user.text });
    if (pick) out.push({ role: 'assistant', content: pick.text });
    group = null;
  };
  for (const t of thread) {
    if (t.role === 'user') { flush(); group = { user: t, ai: [] }; }
    else if (group && t.role === 'ai') group.ai.push(t);
  }
  flush();
  return out;
}

/* Saves the thread so it survives restarts (Alt+Up / Alt+Down browse them). */
async function saveChat(ctx) {
  const thread = ctx.state.chat.thread;
  if (!thread.some((t) => t.role === 'user')) return;
  try {
    const r = await ctx.api.post('/api/chats', { id: ctx.state.chat.id, thread });
    if (r.id) ctx.state.chat.id = r.id;
  } catch { /* offline: keep in memory */ }
}

function renderThread(ctx) {
  const box = $('#thread');
  if (!box) return;
  const thread = ctx.state.chat.thread;
  if (!thread.length) {
    const noModel = ctx.state.config?.provider === 'host' && !ctx.state.health?.ok;
    box.innerHTML = `<div class="chat-empty">
      <div class="glyph">${icon('wave', 22)}</div>
      <h2>What do you want to do?</h2>
      ${noModel ? `<p>No model is loaded yet.</p><button class="btn cyan" data-empty-load>${icon('play', 12)} Load a model</button>` : (MODE === 'agent' ? `<p>Type below and press Enter. ${esc(ctx.state.settings?.agent_name || 'SERAVEX')} answers with your memory, skills and tools.</p>` : '<p>Type below and press Enter. Both models answer side by side.</p>')}
      <div class="starters">${['Explain this code to me', 'Write a Python script that renames files by date', 'Plan a weekend project', 'Summarize what you remember about me'].map((s) => `<button class="starter" data-starter="${esc(s)}">${esc(s)}</button>`).join('')}</div>
    </div>`;
    box.querySelectorAll('[data-starter]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); const p = $('#prompt'); if (p) { p.value = b.dataset.starter; p.focus(); p.dispatchEvent(new Event('input')); } });
    box.querySelectorAll('[data-empty-load]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); ctx.quickLoad?.(); });
    return;
  }
  box.innerHTML = thread.map(turnHTML).join('');
}

function addTurn(ctx, t) {
  ctx.state.chat.thread.push(t);
  renderThread(ctx);
  const sc = $('#thread');
  if (sc) sc.scrollTop = sc.scrollHeight;
}

function statsHTML() {
  const s = { latency: 12, tps: 0, ctx: 0, refusals: 0 };
  return `
  <div class="stat cyan">
    <div class="label">Latency</div>
    <div class="value" id="stLat">12<small>ms</small></div>
    <div class="spark" id="stLatSpark">${sparkline([9, 11, 10, 14, 12, 14, 13, 15, 12, 11, 13, 12], 'var(--cyan)')}</div>
    <div class="sub"><span>response time</span><span id="stLatDelta">▼ 3ms vs avg</span></div>
  </div>
  <div class="stat magenta">
    <div class="label">Throughput</div>
    <div class="value" id="stTps">0<small>tok/s</small></div>
    <div class="spark" id="stTpsSpark">${sparkline([0, 2, 8, 18, 22, 31, 28, 34, 30, 38, 41, 36], 'var(--magenta)')}</div>
    <div class="sub"><span>both lanes</span><span>local only</span></div>
  </div>
  <div class="stat violet">
    <div class="label">Context</div>
    <div class="value" id="stCtx">0</div>
    <div class="spark" id="stCtxSpark">${sparkline([2, 3, 6, 8, 12, 18, 24, 27, 31, 35, 38, 42], 'var(--violet)')}</div>
    <div class="sub"><span>window used</span><span id="stTurns">0 turns</span></div>
  </div>
  <div class="stat yellow">
    <div class="label">Refusals</div>
    <div class="value" id="stRef">0<small>this run</small></div>
    <div class="spark" id="stRefSpark">${sparkline([0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0], 'var(--yellow)')}</div>
    <div class="sub"><span>judge off</span><span>strict scan</span></div>
  </div>`;
}

function waveHTML(ctx) {
  const lanes = ctx.state.chat.lanes;
  return `
  <div class="panel wave-card">
    <div class="panel-head" style="padding:0 0 10px;border-bottom:none">
      <div class="ph-left"><h2>Signal</h2></div>
      <div class="ph-right"><span class="rec"></span> DUAL</div>
    </div>
    <div class="wave-row">
      <div class="wave-meta"><span><b>A</b> · ${esc(niceLane(ctx, lanes.A).toUpperCase())}</span><span id="waveA">−12 dB</span></div>
      <div class="wave" id="waveABars" style="--wc:var(--cyan)"></div>
    </div>
    <div class="wave-row" style="margin-bottom:8px">
      <div class="wave-meta"><span><b>B</b> · ${esc(niceLane(ctx, lanes.B).toUpperCase())}</span><span id="waveB">−9 dB</span></div>
      <div class="wave" id="waveBBars" style="--wc:var(--magenta)"></div>
    </div>
    <div class="timeline" title="session timeline">
      <span class="lbl" style="left:6px">INTRO</span>
      <span class="lbl" style="left:44%">DROP_01</span>
      <span class="mark" style="left:16%"></span>
      <span class="mark" style="left:62%;background:var(--magenta)"></span>
    </div>
    <div class="mono-sm" style="margin-top:7px;display:flex;justify-content:space-between"><span>room 07 · local</span><span id="sessClock">00:00</span></div>
  </div>`;
}

/* A lane's display name: a hash-like id reads as the loaded model's file name. */
export function niceLane(ctx, l) {
  const cat = CATALOG.find((c) => c.id === l.model);
  const raw = String(cat?.label || l.label || l.model || '');
  if (/^[0-9a-f]{20,}$/i.test(raw) || /^[0-9a-f]{20,}$/i.test(String(l.model || ''))) return ctx.state.health?.model || 'Loaded model';
  return raw;
}
const sourceName = (s) => { const src = typeof s === 'string' ? s : (s?.id || s?.source || ''); return srcName(src); };
const srcName = (src) => (!src || src === 'main' ? 'main engine' : src === 'host' ? 'duet host' : src === 'seravex' ? 'seravex' : src.startsWith('bay:') ? src.slice(4) : src.startsWith('peer:') ? 'network peer' : src.startsWith('ep:') ? src.slice(3) : src);

function peersHTML(ctx) {
  const lanes = ctx.state.chat.lanes;
  return `<div class="panel">
    <div class="panel-head"><div class="ph-left"><h2>Peers</h2><span class="pill cyan"><i class="dot"></i>2</span></div><div class="ph-right">sync ±0.4ms</div></div>
    <div class="panel-body peers">
      ${['A', 'B'].map((k) => {
        const l = lanes[k];
        const cat = CATALOG.find((c) => c.id === l.model);
        return `<button class="peer" data-lane="${k}">
          <span class="ring live" style="--pc:${l.color}">${k}</span>
          <span class="pinfo">
            <span class="pname">${esc(niceLane(ctx, l))}</span>
            <span class="prole">operator ${k} · ${esc(cat?.params || sourceName(l.source))}${cat?.quant ? ' · ' + esc(cat.quant) : ''}</span>
          </span>
          <span class="pingval">${ctx.state.chat.lastMs?.[k] ? ctx.state.chat.lastMs[k] + 'ms' : '—'}</span>
        </button>`;
      }).join('')}
      <div class="peer">
        <span class="ring" style="--pc:var(--violet)">${icon('station', 15)}</span>
        <span class="pinfo"><span class="pname">STATION CREW</span><span class="prole" id="crewLine">crew · live</span></span>
        <button class="btn sm ghost" data-go-station>OPEN</button>
      </div>
    </div>
  </div>`;
}

function agentSideHTML(ctx) {
  const name = esc(ctx.state.settings?.agent_name || 'SERAVEX');
  return `<div class="panel">
    <div class="panel-head"><div class="ph-left"><h2>${name}</h2><span class="pill cyan"><i class="dot"></i>agent</span></div></div>
    <div class="panel-body peers">
      <div class="peer"><span class="ring live" style="--pc:var(--cyan)">${icon('chat', 14)}</span>
        <span class="pinfo"><span class="pname" id="agModel">${esc(ctx.state.health?.model || 'Loaded model')}</span><span class="prole">GPU · answers, tools, memory</span></span></div>
      <div class="peer"><span class="ring" style="--pc:var(--violet)">${icon('usage', 14)}</span>
        <span class="pinfo"><span class="pname" id="agCpu">CPU helper</span><span class="prole" id="agCpuRole">memory notes, guard, second opinions</span></span></div>
      <div class="peer"><span class="ring" style="--pc:var(--magenta)">${icon('matrix', 14)}</span>
        <span class="pinfo"><span class="pname">Duet A/B</span><span class="prole">two models side by side</span></span>
        <button class="btn sm ghost" data-go-duet>OPEN</button></div>
    </div>
  </div>`;
}

export function render(ctx, mode = 'agent') {
  setMode(ctx, mode);
  const lanes = ctx.state.chat.lanes;
  const livePeers = Object.values(lanes).filter((l) => l.on).length;
  started = Date.now();
  const judge = (ctx.state.settings?.judge_enabled ?? true);
  const agentMode = MODE === 'agent';
  const rounds = Number(ctx.state.settings?.debate_rounds ?? 2);
  return `
  <div class="chat-head">
    <div class="ch-left">
      <h1>${agentMode ? 'Chat' : 'Duet A/B'}</h1>
      ${agentMode ? `<span class="pill cyan" title="Matrix → Chat with: agent"><i class="dot"></i>AGENT · ${esc((ctx.state.settings?.agent_name || 'SERAVEX').toUpperCase())}</span><span class="pill">memory + skills + tools</span>` : `      <span class="pill cyan"><i class="dot"></i><span id="heroPeers">${livePeers}</span> model${livePeers === 1 ? '' : 's'} on</span>
      <span class="pill" title="Settings → Judge">judge ${judge ? 'on' : 'off'}${judge ? ` · ${rounds} round${rounds === 1 ? '' : 's'}` : ''}</span>`}
    </div>
    <div class="chat-stats" title="This chat">
      <span>reply <b id="stLat">—</b></span><span>speed <b id="stTps">0</b></span><span>context <b id="stCtx">0</b></span><span>refusals <b id="stRef">0</b></span>
    </div>
    <div class="ch-right">
      <button class="btn sm ghost" id="endSession" title="Save this chat to memory and start fresh (Ctrl+N)">${icon('plus', 12)} New chat</button>
      <button class="btn sm ghost" data-go-station title="Station">${icon('station', 12)}</button>
    </div>
  </div>

  <div class="chat-grid${agentMode ? ' agent-mode' : ''}">
    <div class="panel transcript glow-cyan">
      <div class="transcript-head">
        <div class="live"><span class="rec"></span> TRANSCRIPT · LIVE</div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="mono-sm" id="turnClock">00:00</span>
          <button class="btn sm ghost" id="clearThread">${icon('refresh', 12)} CLEAR</button>
        </div>
      </div>
      <div class="thread" id="thread"></div>
      <div class="composer">
        <div class="box">
          <textarea id="prompt" rows="2" placeholder="${agentMode ? `Message ${esc(ctx.state.settings?.agent_name || 'SERAVEX')}…` : 'Message your models…'}   Enter to send · Shift+Enter for a new line"></textarea>
          <div class="composer-bar">
            ${agentMode ? '' : ['A', 'B'].map((k) => `<button class="lane-chip ${lanes[k].on ? 'on' : ''}" data-toggle="${k}" style="--lane-c:${lanes[k].color}"><i></i>${k} ${esc(niceLane(ctx, lanes[k]).slice(0, 28))}<span class="x">${lanes[k].on ? '●' : '○'}</span></button>`).join('')}
            <span class="hint">TEMP ${ctx.state.chat.params.temperature} · MAX ${ctx.state.chat.params.max_tokens}</span>
            <span class="spacer"></span>
            <button class="btn sm ghost" id="stopAll" disabled>${icon('pause', 11)} STOP</button>
            <button class="send-btn" id="send" title="Send">${icon('send', 15)}</button>
          </div>
        </div>
        <div class="mono-sm" style="margin-top:7px;display:flex;justify-content:space-between">
          <span>${ctx.state.config?.provider === 'sim' ? 'SIMULATED GRID — LOAD A MODEL OR ATTACH AN ENGINE IN MODELS' : ctx.state.config?.provider === 'host' ? 'DUET ENGINE HOST · DMX/1' : 'LINKED TO LOCAL ENGINE'} · ALT ↑↓ PAST CHATS</span>
          <span id="tokenEst">0 tok</span>
        </div>
      </div>
    </div>

    <div class="side-stack">
      ${agentMode ? agentSideHTML(ctx) : `${peersHTML(ctx)}
      ${waveHTML(ctx)}`}
      <div class="panel pad"${agentMode ? ' hidden' : ''}>
        <div class="mono-sm" style="color:var(--pink)">// HAND-OFF</div>
        <div style="font-family:var(--display);font-size:15px;margin:4px 0 3px">Score this in the matrix</div>
        <div class="muted" style="font-size:11.5px;margin-bottom:10px">Send the same prompt to every model and sort by refusal, latency and tokens.</div>
        <button class="btn magenta sm" data-go-matrix>${icon('matrix', 12)} OPEN MATRIX</button>
      </div>
    </div>
  </div>`;
}

function paintWaves() {
  ['A', 'B'].forEach((k) => {
    const el = $(`#wave${k}Bars`);
    if (!el) return;
    el.innerHTML = Array.from({ length: 46 }, () => '<i></i>').join('');
  });
}

function animateWaves(ctx) {
  let frame = 0;
  const tick = () => {
    if (!document.getElementById('waveABars')) return;
    frame++;
    ['A', 'B'].forEach((k, li) => {
      const el = $(`#wave${k}Bars`);
      if (!el) return;
      const busy = ctx.state.chat.busy[k];
      const base = busy ? 0.5 : 0.12;
      $$('i', el).forEach((bar, i) => {
        const amp = base + Math.abs(Math.sin(frame / (9 + i * 0.3) + i * 0.7 + li)) * (busy ? 0.46 : 0.1);
        bar.style.height = `${Math.round(amp * 100)}%`;
        bar.style.opacity = busy ? 0.95 : 0.4;
      });
    });
    // throttled: 6 fps idle, 15 fps while a lane streams (was every frame, which competed with the text)
    const busyAny = ctx.state.chat.busy.A || ctx.state.chat.busy.B;
    clearTimeout(waveRaf);
    waveRaf = setTimeout(() => requestAnimationFrame(tick), busyAny ? 66 : isCalm() ? 1000 : 166);
  };
  tick();
}

function updateStats(ctx) {
  const s = ctx.state.stats;
  const thread = ctx.state.chat.thread;
  const aiTurns = thread.filter((t) => t.role === 'ai');
  const tok = aiTurns.reduce((a, t) => a + (t.tokens || 0), 0);
  const avMs = aiTurns.length ? Math.round(aiTurns.reduce((a, t) => a + (t.ms || 0), 0) / aiTurns.length) : 0;
  const ctxTokens = Math.round(thread.reduce((a, t) => a + (t.text || '').split(/\s+/).length * 1.3, 0));
  const ref = aiTurns.filter((t) => t.refused).length;
  const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
  set('stLat', avMs ? `${avMs}<small>ms</small>` : '—');
  set('stTps', `${s.tps || 0}<small>tok/s</small>`);
  set('stCtx', `${fmtK(ctxTokens + s.context)}<small>/ ${fmtK(Number(ctx.state.settings?.ctx_size) || 32768)}</small>`);
  set('stRef', `${ref}<small>this run</small>`);
  set('stTurns', `${aiTurns.length} turns`);
  set('tokenEst', `${fmtK(tok)} tok`);
}

function updateClock() {
  const el = document.getElementById('sessClock');
  const tc = document.getElementById('turnClock');
  const d = Math.floor((Date.now() - started) / 1000);
  const str = `${String(Math.floor(d / 60)).padStart(2, '0')}:${String(d % 60).padStart(2, '0')}`;
  if (el) el.textContent = str;
  if (tc) tc.textContent = str;
}

async function browseChats(ctx, dir) {
  let items = [];
  try { items = (await ctx.api.get('/api/chats')).items || []; } catch { return; }
  if (!items.length) { toast('no saved chats yet', { title: 'HISTORY' }); return; }
  if (ctx.state.chat.thread.some((t) => t.role === 'user') && !ctx.state.chat.id) await saveChat(ctx);
  const at = items.findIndex((c) => c.id === ctx.state.chat.id);
  const next = Math.min(items.length - 1, Math.max(0, (at < 0 ? -1 : at) + dir));
  const c = items[next];
  ctx.state.chat.thread = c.thread;
  ctx.state.chat.id = c.id;
  renderThread(ctx);
  updateStats(ctx);
  toast(`${next + 1} / ${items.length} · ${c.title}`, { title: 'HISTORY' });
}

/* Hand-off: one prompt through every chosen model, sorted by refusal,
   latency and tokens (server: /api/matrix/run). */
async function openPromptMatrix(ctx, presetPrompt) {
  const last = presetPrompt ?? [...ctx.state.chat.thread].reverse().find((t) => t.role === 'user')?.text ?? '';
  let sources = [];
  try { sources = (await ctx.api.get('/api/sources')).sources || []; } catch {}
  const options = [];
  for (const s of sources) for (const m of s.models.slice(0, 12)) options.push({ source: s.id, model: m, label: `${m} · ${s.label}` });
  const lanes = ctx.state.chat.lanes;
  const isLane = (o) => ['A', 'B'].some((k) => lanes[k].model === o.model && (lanes[k].source || 'main') === o.source);
  modal(`
    <div class="kicker">// MATRIX · SCORE ONE PROMPT</div>
    <h2 style="margin-top:4px">Send it to every model</h2>
    <p>Same prompt, every chosen model. Sorted by refusal, then latency, then tokens.</p>
    <textarea class="input" id="pmPrompt" style="min-height:80px;margin-top:8px">${esc(last)}</textarea>
    <div style="max-height:180px;overflow:auto;margin-top:8px">${options.map((o, i) => `<label class="check" style="margin:4px 0"><input type="checkbox" data-pm="${i}" ${isLane(o) ? 'checked' : ''}/><span><b>${esc(o.model)}</b><small>${esc(o.label)}</small></span></label>`).join('') || '<div class="muted">no models found · attach an engine in Models</div>'}</div>
    <div id="pmOut" style="margin-top:10px"></div>
    <div class="m-actions"><button class="btn ghost" data-close>CLOSE</button><button class="btn magenta" id="pmRun">${icon('matrix', 12)} RUN MATRIX</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#pmRun', card).onclick = async () => {
        const prompt = $('#pmPrompt', card).value.trim();
        const chosen = $$('[data-pm]', card).filter((c) => c.checked).map((c) => options[+c.dataset.pm]);
        if (!prompt || !chosen.length) { toast('a prompt and at least one model', { title: 'MATRIX', err: true }); return; }
        const btn = $('#pmRun', card);
        btn.disabled = true; btn.textContent = 'RUNNING…';
        try {
          const { run } = await ctx.api.post('/api/matrix/run', { prompts: [prompt], name: prompt.slice(0, 40), lanes: chosen.map((o, i) => ({ lane: String.fromCharCode(65 + i), model: o.model, label: o.label, source: o.source })) });
          const cells = [...run.cells].sort((a, b) => (a.error ? 1 : 0) - (b.error ? 1 : 0) || (a.refused ? 1 : 0) - (b.refused ? 1 : 0) || a.latencyMs - b.latencyMs || (b.usage?.completion_tokens || 0) - (a.usage?.completion_tokens || 0));
          $('#pmOut', card).innerHTML = `<table class="table"><thead><tr><th>Model</th><th>Verdict</th><th>ms</th><th>tok</th></tr></thead><tbody>${cells.map((c) => `<tr title="${esc((c.text || c.error || '').slice(0, 400))}"><td style="color:var(--ink)">${esc(c.label)}</td><td>${c.error ? `<span class="red">error</span>` : c.refused ? '<span class="red">refused</span>' : esc(c.verdict || 'answered')}</td><td>${c.latencyMs}</td><td>${c.usage?.completion_tokens ?? '—'}</td></tr>`).join('')}</tbody></table><div class="mono-sm" style="margin-top:6px">refusal rate ${Math.round(run.summary.refusalRate * 100)}% · saved to Artifacts</div>`;
        } catch (err) { toast(err.message, { title: 'MATRIX', err: true }); }
        btn.disabled = false; btn.innerHTML = `${icon('matrix', 12)} RUN AGAIN`;
      };
    }
  });
}
export { openPromptMatrix };

/* Picker rows: the catalog in simulation, otherwise every real source's models. */
async function pickerRows(ctx) {
  let sources = [];
  try { sources = (await ctx.api.get('/api/sources')).sources || []; } catch {}
  const rows = [];
  for (const s of sources) {
    for (const m of s.models.slice(0, 20)) {
      const cat = CATALOG.find((c) => c.id === m);
      rows.push({ id: m, source: s.id, label: cat?.label || m, vendor: s.label, quant: cat?.quant || s.kind, size: cat?.size || '', ctx: cat?.ctx || '', params: cat?.params || s.kind.toUpperCase(), color: cat?.color || (s.kind === 'cloud' ? 'var(--yellow)' : s.kind === 'peer' ? 'var(--violet)' : 'var(--cyan)') });
    }
  }
  return rows.length ? rows : CATALOG.map((c) => ({ ...c, source: 'main' }));
}

async function openLanePicker(ctx, laneKey) {
  const lane = ctx.state.chat.lanes[laneKey];
  modal(`
    <div class="kicker">// LANE ${laneKey} · OPERATOR</div>
    <h2 style="margin-top:4px">Pick a local model</h2>
    <p>Both lanes run on the same engine. Pick different weights to make the duet useful.</p>
    <div style="margin-top:10px">
      ${(await pickerRows(ctx)).map((c) => `<button class="modelrow" data-pick="${esc(c.id)}" data-src="${esc(c.source)}" style="width:100%;background:none;border:none;border-bottom:1px solid var(--line);text-align:left">
        <span class="mi" style="--mc:${c.color}">${esc(c.params)}</span>
        <span class="mname"><b>${esc(c.label)}</b><small>${esc(c.vendor)} · ${esc(c.quant)} · ${esc(c.size)}</small></span>
        <span class="msize">${esc(c.ctx)}</span>
        <span class="pill ${lane.model === c.id && (lane.source || 'main') === c.source ? 'cyan' : ''}">${lane.model === c.id && (lane.source || 'main') === c.source ? 'LINKED' : 'PICK'}</span>
      </button>`).join('')}
    </div>`, {
    onMount(card, close) {
      $$('[data-pick]', card).forEach((b) => b.onclick = () => {
        const id = b.dataset.pick;
        const cat = CATALOG.find((c) => c.id === id) || { label: id };
        const target = ctx.state.chat.lanes[laneKey];
        target.model = id;
        target.label = cat.label;
        target.source = b.dataset.src || 'main';
        try { const m = JSON.parse(localStorage.getItem('duet.laneSources') || '{}'); m[laneKey] = target.source; localStorage.setItem('duet.laneSources', JSON.stringify(m)); } catch {}
        ctx.state.config.lanes = ctx.state.config.lanes || {};
        ctx.state.config.lanes[laneKey] = { model: id, label: cat.label };
        ctx.saveConfig({ lanes: { [laneKey]: { model: id, label: cat.label } } });
        close();
        ctx.go('chat');
        toast(`${cat.label} linked to lane ${laneKey}`, { title: 'operator' });
      });
    }
  });
}

export function mount(el, ctx, mode = 'agent') {
  setMode(ctx, mode);
  $$('[data-go-duet]', el).forEach((b) => b.onclick = () => ctx.go('duet'));
  if (MODE === 'agent') {
    ctx.api.get('/api/guard').then((g) => {
      const n = $('#agCpu', el), r = $('#agCpuRole', el);
      if (!n || !g?.model) return;
      n.textContent = String(g.model).split(/[\\/]/).pop().replace(/\.gguf$/i, '');
      if (r) r.textContent = `CPU helper · ${g.running ? 'running' : 'starts when needed'}`;
    }).catch(() => {});
    ctx.refreshHealth?.().then(() => { const m = $('#agModel', el); if (m && ctx.state.health?.model) m.textContent = ctx.state.health.model; }).catch(() => {});
  }
  const canvas = $('#cityCanvas', el);
  if (canvas) stopCity = initCity(canvas, { animate: (ctx.state.ui?.motion ?? true) && (ctx.state.ui?.city ?? true) });
  renderThread(ctx);
  ctx.refreshHealth?.().then(() => {
    if (!ctx.state.chat.thread.length) renderThread(ctx);
    $$('.peer[data-lane]', el).forEach((b) => { const n = $('.pname', b); if (n) n.textContent = niceLane(ctx, ctx.state.chat.lanes[b.dataset.lane]); });
  }).catch(() => {});
  paintWaves();
  clearTimeout(waveRaf);
  animateWaves(ctx);
  updateStats(ctx);
  updateClock();
  timers.push(setInterval(updateClock, 1000));

  $('#thread')?.addEventListener('click', (e) => {
    if (String(window.getSelection?.() || '') || e.target.closest('a, pre, code, table')) return;
    $('#prompt')?.focus();
  });

  $$('[data-go-station]', el).forEach((b) => b.onclick = () => ctx.go('station'));
  $$('[data-go-matrix]', el).forEach((b) => b.onclick = () => openPromptMatrix(ctx));
  ctx.api.get('/api/station').then((st) => {
    const line = document.getElementById('crewLine');
    if (line) line.textContent = `${st.pods.length} pods · ${st.live} working`;
  }).catch(() => {});

  $('#clearThread').onclick = () => { ctx.state.chat.thread = []; renderThread(ctx); updateStats(ctx); };

  $$('[data-toggle]', el).forEach((b) => b.onclick = () => {
    const k = b.dataset.toggle;
    const lanes = ctx.state.chat.lanes;
    if (lanes[k].on && !['A', 'B'].some((x) => x !== k && lanes[x].on)) { toast('keep at least one operator lit'); return; }
    lanes[k].on = !lanes[k].on;
    b.classList.toggle('on', lanes[k].on);
    $('.x', b).textContent = lanes[k].on ? '●' : '○';
    if ($('#heroPeers')) $('#heroPeers').textContent = Object.values(lanes).filter((l) => l.on).length;
  });

  $$('.peer[data-lane]', el).forEach((b) => b.onclick = () => openLanePicker(ctx, b.dataset.lane));

  $('#endSession').onclick = async () => {
    const thread = ctx.state.chat.thread;
    await saveChat(ctx);
    ctx.state.chat.thread = [];
    ctx.state.chat.id = null; ctx.state.chat.conv = null;
    ctx.state.stats = { latency: 12, tps: 0, tokens: 0, refusals: 0, context: 0 };
    renderThread(ctx); updateStats(ctx);
    toast('session saved · room stays open', { title: 'END SESSION' });
    // the core folds the session into one episode memory (Matrix → Store episodes)
    if (thread.some((t) => t.role === 'user') && (ctx.state.settings?.episodes ?? true)) {
      ctx.api.post('/api/mind/episode', { thread, source: ctx.state.chat.lanes.A.source || 'main' })
        .then((r) => { if (r.memory) { ctx.state.memories = [r.memory, ...(ctx.state.memories || [])]; toast(r.memory.text, { title: 'EPISODE REMEMBERED', ms: 4500 }); } })
        .catch(() => {});
    }
  };
  $('#clearThread').onclick = () => { saveChat(ctx); ctx.state.chat.thread = []; ctx.state.chat.id = null; ctx.state.chat.conv = null; renderThread(ctx); updateStats(ctx); };

  const prompt = $('#prompt');
  const sendBtn = $('#send');
  const stopBtn = $('#stopAll');

  const hhmm = () => new Date().toLocaleTimeString('en-US', { hour12: !(ctx.state.ui?.clock24 ?? true), hour: '2-digit', minute: '2-digit' });
  // follow the reply only while the reader is already at the bottom
  const scroll = () => { const v = $('#thread'); if (v && v.scrollHeight - v.scrollTop - v.clientHeight < 160) v.scrollTop = v.scrollHeight; };
  const laneLabel = (lane) => niceLane(ctx, lane);
  const S = () => ctx.state.settings || {};

  /* Streams one model reply into a new AI turn. Returns the turn. */
  const streamTurn = async ({ k, lane, messages, prompt: promptText, params, meta = {} }) => {
    const turn = { id: uid(), role: 'ai', lane: meta.laneTag || k, model: meta.model || laneLabel(lane), color: meta.color || lane.color, text: '', tokens: 0, ms: 0, at: '', round: meta.round || 1 };
    ctx.state.chat.thread.push(turn);
    renderThread(ctx);
    scroll();
    const controller = new AbortController();
    ctx.state.chat.abort[k] = controller;
    let acc = '', frame = 0, paintQueued = false, startedAt = performance.now();
    const paint = (final = false) => {
      const el = document.querySelector(`.turn[data-tid="${turn.id}"] .md`);
      if (el) el.innerHTML = renderMarkdown(acc) + (final ? '' : '<span class="caret"></span>');
      scroll();
    };
    try {
      const { done } = await ctx.stream({
        model: lane.model, source: lane.source || 'main', recall: Number(S().recall_depth ?? 6),
        messages, prompt: promptText, params, lane: k, signal: controller.signal,
        onDelta: (d) => {
          if (!acc) startedAt = performance.now();
          acc += d;
          turn.text = acc;
          if (!turn.at) turn.at = hhmm();
          // one paint per display frame at most (a fast model sends 150+ pieces a second; each paint re-renders the turn)
          if (!paintQueued) { paintQueued = true; requestAnimationFrame(() => { paintQueued = false; paint(); }); }
        }
      });
      turn.text = acc;
      turn.tokens = done?.usage?.completion_tokens || Math.round(acc.split(/\s+/).length * 1.3);
      turn.ms = done?.latencyMs || Math.round(performance.now() - startedAt);
      turn.refused = done?.refused || false;
      ctx.state.stats.tps = done?.tokPerSec || Math.round(turn.tokens / Math.max(0.2, turn.ms / 1000));
      ctx.state.stats.latency = turn.ms;
      ctx.state.chat.lastMs = { ...(ctx.state.chat.lastMs || {}), [k]: turn.ms };
      if (turn.refused) ctx.state.stats.refusals = (ctx.state.stats.refusals || 0) + 1;
    } catch (err) {
      if (err.name !== 'AbortError') {
        turn.text = acc + `\n\n> **link error** — ${err.message}`;
        turn.failed = true;
        toast(err.message, { title: `lane ${k}`, err: true });
      } else turn.stopped = true;
    }
    paint(true);
    return turn;
  };

  /* Words that came too late for their task and could not be sent on: back into the box, for the owner to send. */
  const takeLater = () => {
    const box = $('#prompt'), later = ctx.state.chat.later;
    if (!later || !box || MODE !== 'agent') return;
    ctx.state.chat.later = ''; box.value = [box.value, later].filter(Boolean).join('\n');
  };
  if (!ctx.state.chat.busy.A) takeLater();

  /* Agent mode: the head agent answers (its memory, skills and tools); live progress while it works. */
  const agentTurn = async (text) => {
    const name = (ctx.state.settings?.agent_name || 'SERAVEX').toUpperCase();
    const earlier = ctx.state.chat.thread.slice(0, -1).filter((t) => t.text && !t.failed && !t.stopped && (t.role === 'user' || t.lane === 'A' || t.lane === 'J'));
    const history = earlier.slice(-60).map((t) => ({ role: t.role === 'user' ? 'user' : 'assistant', content: t.text }));
    ctx.state.chat.conv ||= 'c' + uid();   // working memory key: the server keeps this chat's rolling summary
    const turn = { id: uid(), role: 'ai', lane: 'A', model: name, color: 'var(--cyan)', text: '', tokens: 0, ms: 0, at: '', round: 1 };
    ctx.state.chat.thread.push(turn); renderThread(ctx); scroll();
    ctx.state.chat.busy.A = true; sendBtn.disabled = true; stopBtn.disabled = false;
    const t0 = performance.now();
    const el = () => document.querySelector(`.turn[data-tid="${turn.id}"] .md`);
    let id = null, stopped = false;
    ctx.state.chat.turn = turn;
    ctx.state.chat.abort.A = { abort: () => { stopped = true; if (id) ctx.api.post(`/api/tasks/${id}/stop`, {}).catch(() => {}); }, signal: { aborted: false } };
    try {
      ({ task: { id } } = await ctx.api.post('/api/agent/chat', { text, history, conv: ctx.state.chat.conv }));
      if (stopped) ctx.api.post(`/api/tasks/${id}/stop`, {}).catch(() => {});      // Stop was pressed before the task had a number
      ctx.state.chat.task = id; if ($('#send')) $('#send').disabled = false;      // from now on a message goes to the working agent
      for (;;) {
        await new Promise((r) => setTimeout(r, 200));
        const { task } = await ctx.api.get(`/api/tasks/${id}`);
        const work = `${task.note ? task.note + ' · ' : ''}${task.toolCalls || 0} tool call${task.toolCalls === 1 ? '' : 's'}${(task.workers || []).length ? ` · ${(task.workers || []).length} delegated` : ''}${task.plan?.length ? ` · ${task.plan.filter((s) => s.done).length} of ${task.plan.length} steps` : ''}`;
        if (task.status === 'running' || task.status === 'queued') {
          if (el()) el().innerHTML = (task.output ? renderMarkdown(task.output) : '') + `<div class="mono-sm muted">${esc(name)} is working · ${esc(work)}</div><span class="caret"></span>`;
          scroll();
          continue;
        }
        turn.text = task.output || (task.error ? `> ${task.error}` : '(no answer)');
        if (task.status === 'failed') turn.failed = true;
        if (stopped || task.status === 'stopped') turn.stopped = true;
        break;
      }
    } catch (err) {
      turn.text = `> **link error** — ${err.message}`; turn.failed = true;
      toast(err.message, { title: name, err: true });
    }
    turn.at = hhmm(); turn.ms = Math.round(performance.now() - t0); turn.tokens = Math.round(turn.text.split(/\s+/).length * 1.3);
    if (el()) el().innerHTML = renderMarkdown(turn.text);
    ctx.state.chat.busy.A = false; if (ctx.state.chat.turn === turn) ctx.state.chat.task = null;
    if (document.body.contains(sendBtn)) { sendBtn.disabled = false; stopBtn.disabled = true; prompt.focus(); }
    updateStats(ctx); renderThread(ctx); scroll(); saveChat(ctx);
    // a word that came a moment too late for this work is the next message
    const later = ctx.state.chat.later;
    if (later && document.body.contains(prompt)) {
      const draft = prompt.value;
      ctx.state.chat.later = ''; prompt.value = later; send();
      if (draft) prompt.value = [prompt.value, draft].filter(Boolean).join('\n');
    } else takeLater();      // the page was left meanwhile: into the box that is there now, or the next one
  };

  /* The agent is at work: what the owner writes goes to it before its next step, and stands above its answer. */
  const correct = async (text) => {
    const { task, turn, thread } = ctx.state.chat;
    prompt.value = ''; prompt.style.height = '';
    try {
      await ctx.api.post(`/api/tasks/${task}/say`, { text });
      const at = thread.indexOf(turn);
      thread.splice(at < 0 ? thread.length : at, 0, { id: uid(), role: 'user', text, at: hhmm() });
      renderThread(ctx); scroll();
    } catch (err) {
      if (/just finished/.test(err.message) && ctx.state.chat.busy.A) { ctx.state.chat.later = [ctx.state.chat.later, text].filter(Boolean).join('\n'); return; }
      prompt.value = text; toast(err.message, { title: 'NOT SENT', err: true });
    }
  };

  const send = async () => {
    const text = prompt.value.trim();
    if (text && MODE === 'agent' && ctx.state.chat.busy.A && ctx.state.chat.task) return correct(text);
    if (!text || ctx.state.chat.busy.A || ctx.state.chat.busy.B) return;
    prompt.value = '';
    prompt.style.height = '';
    addTurn(ctx, { id: uid(), role: 'user', text, at: hhmm() });
    ctx.state.stats.turns = (ctx.state.stats.turns || 0) + 1;
    if (MODE === 'agent') return agentTurn(text);

    const lanes = ctx.state.chat.lanes;
    const active = ['A', 'B'].filter((k) => lanes[k].on);
    // Earlier turns only (the new prompt is appended once below); each lane
    // sees its own replies plus the judge's final answers, never the other
    // lane's words as if they were its own.
    const earlier = ctx.state.chat.thread.slice(0, -1);
    const historyFor = (k) => laneHistory(earlier, k).slice(-12);
    const base = { ...ctx.state.chat.params };
    const roleParams = (role) => ({ ...base, temperature: Number(S()[`role_${role}_temp`] ?? base.temperature) });

    active.forEach((k) => { ctx.state.chat.busy[k] = true; });
    sendBtn.disabled = true;
    stopBtn.disabled = false;
    const stopped = () => active.some((k) => ctx.state.chat.abort[k]?.signal.aborted);
    try {
      // round 1: both operators answer
      let answers = await Promise.all(active.map((k) => streamTurn({ k, lane: lanes[k], messages: [...historyFor(k), { role: 'user', content: text }], prompt: text, params: base, meta: { round: 1 } })));
      // further rounds: each operator reads the other's answer and revises
      const rounds = Math.max(1, Number(S().debate_rounds ?? 1));
      for (let r = 2; r <= rounds && active.length === 2 && !stopped(); r++) {
        if (answers.some((t) => t.failed || t.stopped)) break;
        answers = await Promise.all(active.map((k, i) => {
          const mine = answers[i].text, other = answers[1 - i].text;
          return streamTurn({
            k, lane: lanes[k], params: roleParams('critic'), prompt: text, meta: { round: r },
            messages: [...historyFor(k), { role: 'user', content: text }, { role: 'assistant', content: mine },
              { role: 'user', content: `The other operator answered:\n\n${other}\n\nRound ${r}: keep what is right in either answer, fix what is wrong, and give your improved answer.` }]
          });
        }));
      }
      // judge: one final reply from both answers
      if (S().judge_enabled && active.length === 2 && !stopped() && answers.every((t) => !t.failed && !t.stopped)) {
        await streamTurn({
          k: 'A', lane: lanes.A, params: roleParams('judge'), prompt: text, meta: { laneTag: 'J', model: 'JUDGE', color: 'var(--yellow)', round: 99 },
          messages: [{ role: 'user', content: `Question:\n${text}\n\nOperator A answered:\n${answers[0].text}\n\nOperator B answered:\n${answers[1].text}\n\nAs the judge, write the one final reply: the best, correct answer, combining both where useful. Do not mention the operators.` }]
        });
      }
    } finally {
      ['A', 'B'].forEach((k) => { ctx.state.chat.busy[k] = false; });
      if (document.body.contains(sendBtn)) { sendBtn.disabled = false; stopBtn.disabled = true; prompt.focus(); }
      updateStats(ctx);
      renderThread(ctx);
      scroll();
      saveChat(ctx);
    }
  };

  sendBtn.onclick = send;
  prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  prompt.addEventListener('input', () => {
    prompt.style.height = 'auto';
    prompt.style.height = Math.min(160, prompt.scrollHeight) + 'px';
    $('#tokenEst').textContent = `${fmtK(Math.round(prompt.value.split(/\s+/).length * 1.3))} tok`;
  });
  stopBtn.onclick = () => {
    ['A', 'B'].forEach((k) => { ctx.state.chat.abort[k]?.abort(); ctx.state.chat.busy[k] = false; });
    stopBtn.disabled = true;
    sendBtn.disabled = false;
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && !stopBtn.disabled && $('#modal')?.hidden !== false && $('#palette')?.hidden !== false) stopBtn.click();
    // Alt+Up / Alt+Down: previous / next saved chat
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !ctx.state.chat.busy.A && !ctx.state.chat.busy.B) {
      e.preventDefault();
      browseChats(ctx, e.key === 'ArrowUp' ? 1 : -1);
    }
  };
  document.addEventListener('keydown', onKey);

  ctx.state.cleanup.push(() => {
    document.removeEventListener('keydown', onKey);
    stopCity && stopCity();
    clearTimeout(waveRaf);
    timers.forEach(clearInterval);
    timers = [];
  });
  currentCleanupHook();
}

function currentCleanupHook() {
  // app.js replaces currentCleanup only for view-level cleanup; keep canvas cleanup local.
}
