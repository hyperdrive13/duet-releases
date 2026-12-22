/* SERAVEX: the head agent. Give it a mission or start an improvement cycle; watch its crew work and its journal. */
import { $, $$, esc, icon, toast, renderMarkdown } from '../lib.js';

let timer = null;

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// HEAD AGENT</div>
      <h1 id="sxName">SERAVEX</h1>
      <div class="sub">Leads the crew: plans, delegates to builder, tester, researcher and docs (and recruits specialists), measures the engine and improves Duet and its own code. Every change is measured; what doesn't help is rolled back.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="sxBench">${icon('usage', 13)} MEASURE NOW</button>
      <button class="btn magenta" id="sxCycle">${icon('play', 13)} RUN IMPROVEMENT CYCLE</button>
    </div>
  </div>

  <div class="sx-grid">
    <div class="panel">
      <div class="panel-head"><div class="ph-left"><h2>Mission</h2><span class="pill" id="sxState">idle</span></div></div>
      <div class="panel-body">
        <textarea class="input" id="sxText" rows="3" style="width:100%;resize:vertical" placeholder="Tell SERAVEX what to do, e.g. 'Find out why prompt reading is slow on the 27B and fix it' or 'Load the 4B model on the node and use it for agents'"></textarea>
        <div style="display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap">
          <button class="btn cyan" id="sxAsk">${icon('send', 12)} SEND MISSION</button>
          <input class="input" id="sxGoal" placeholder="improvement goal (optional), e.g. faster prompt reading" style="flex:1;min-width:220px" />
          <button class="btn ghost" id="sxStop" disabled>${icon('pause', 12)} STOP</button>
        </div>
        <div id="sxLive" class="sx-live"><div class="muted">No mission running.</div></div>
      </div>
    </div>
    <div class="side-stack">
      <div class="panel hz-panel" id="hzPanel">
        <div class="panel-head"><div class="ph-left"><h2>Hazard mode</h2><span class="pill" id="hzState">off</span></div></div>
        <div class="panel-body">
          <div class="mono-sm" style="line-height:1.5">Full autonomy for the agent and its crew on this PC and every paired node: no approval prompts, hourly cycles that load models on idle nodes, hand tasks to their agents, apply hardware tuning and keep whatever measures faster. Wiping disks, recursive deletes, pushes and shutdowns still ask. Emergency stop and the audit log keep working. Off puts every changed setting back.</div>
          <div style="display:flex;gap:8px;margin-top:10px;align-items:center">
            <input class="input" id="hzPin" type="password" inputmode="numeric" placeholder="owner PIN" style="width:110px" hidden />
            <button class="btn magenta" id="hzBtn">ARM HAZARD</button>
          </div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Best measured</h2></div></div>
        <div class="panel-body" id="sxBest"><div class="muted">Nothing measured yet: run a cycle.</div></div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Journal</h2></div></div>
        <div class="panel-body sx-journal" id="sxJournal"><div class="muted">Empty.</div></div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let current = null;
  const paintJournal = (s) => {
    if (s.name && $('#sxName')) $('#sxName').textContent = s.name;
    const best = Object.entries(s.best || {});
    $('#sxBest').innerHTML = best.length ? best.map(([k, v]) => `<div class="sx-best"><b>${esc(String(v.value))}</b> <span>${esc(k.replace('_tps', ' tok/s').replace('_', ' '))}</span><small>${esc(v.at.slice(0, 16).replace('T', ' '))}</small></div>`).join('') : '<div class="muted">Nothing measured yet: run a cycle.</div>';
    $('#sxJournal').innerHTML = (s.journal || []).length ? s.journal.map((e) => `<div class="sx-entry"><span class="pill ${e.outcome === 'kept' ? 'cyan' : e.outcome ? 'red' : ''}">${esc(e.kind || 'note')}</span> ${esc(e.note || '')}${e.outcome ? ` <b>${esc(e.outcome)}</b>` : ''}<small>${esc((e.at || '').slice(0, 16).replace('T', ' '))}</small></div>`).join('') : '<div class="muted">Empty.</div>';
  };
  const paintTask = (t) => {
    const live = $('#sxLive');
    if (!live || !t) return;
    $('#sxState').textContent = t.status;
    $('#sxStop').disabled = t.status !== 'running';
    const workers = (t.workers || []).map((w) => `<div class="sx-worker"><span class="pill ${w.status === 'done' ? 'cyan' : w.status === 'running' ? 'magenta' : ''}">${esc(w.pod)} · ${esc(w.status)}</span> ${esc(w.prompt.slice(0, 160))}</div>`).join('');
    live.innerHTML = `<div class="mono-sm">${t.toolCalls || 0} tool calls · ${(t.workers || []).length} delegated</div>${workers}
      <div class="md sx-out">${t.output ? renderMarkdown(t.output) : '<span class="muted">working…</span>'}</div>${t.error ? `<div style="color:var(--red)">${esc(t.error)}</div>` : ''}`;
  };
  const refresh = async () => {
    if (!document.body.contains(el) || !$('#sxLive')) return clearInterval(timer);
    try { paintJournal(await ctx.api.get('/api/seravex')); } catch {}
    if (current) {
      try { const { task } = await ctx.api.get(`/api/tasks/${current}`); paintTask(task); if (task.status !== 'running') current = task.status === 'running' ? current : current; } catch {}
    }
  };
  const start = async (path, body) => {
    try {
      const { task } = await ctx.api.post(path, body);
      current = task.id;
      try { localStorage.setItem('duet.seravexTask', current); } catch {}
      paintTask(task);
      toast('SERAVEX is on it', { title: 'HEAD AGENT' });
    } catch (err) { toast(err.message, { title: 'SERAVEX', err: true }); }
  };
  // Hazard mode switch: two clicks to turn on (the second within 5 s), PIN when one is set
  let hz = null, armed = 0;
  const paintHz = (g) => {
    hz = g;
    const on = Boolean(g.hazard);
    document.body.classList.toggle('hazard', on);
    $('#hzState').textContent = on ? 'UNLEASHED' : 'off';
    $('#hzState').className = 'pill ' + (on ? 'red' : '');
    $('#hzPanel').classList.toggle('on', on);
    $('#hzPin').hidden = on || !g.hasPin;
    $('#hzBtn').textContent = on ? 'TURN HAZARD OFF' : 'ARM HAZARD';
  };
  ctx.api.get('/api/governance').then(paintHz).catch(() => {});
  $('#hzBtn').onclick = async () => {
    if (!hz) return;
    if (!hz.hazard && Date.now() - armed > 5000) { armed = Date.now(); $('#hzBtn').textContent = 'CLICK AGAIN TO UNLEASH'; return; }
    try {
      const g = await ctx.api.post('/api/hazard', { on: !hz.hazard, pin: $('#hzPin').value });
      paintHz(g); armed = 0;
      toast(g.hazard ? `${$('#sxName').textContent} is fully autonomous across the network` : 'Hazard mode off · settings restored', { title: 'HAZARD' });
    } catch (err) { toast(err.message, { title: 'HAZARD', err: true }); paintHz(hz); }
  };

  $('#sxAsk').onclick = () => { const text = $('#sxText').value.trim(); if (!text) return $('#sxText').focus(); start('/api/seravex/ask', { text }); };
  $('#sxBench').onclick = async () => {
    const b = $('#sxBench'); b.disabled = true; b.textContent = 'MEASURING…';
    try {
      const r = await ctx.api.post('/api/seravex/bench', {});
      toast(`prompt ${r.prompt_tps} tok/s · reply ${r.decode_tps} tok/s`, { title: 'MEASURED', ms: 6000 });
      refresh();
    } catch (err) { toast(err.message, { title: 'MEASURE', err: true }); }
    b.disabled = false; b.innerHTML = `${icon('usage', 13)} MEASURE NOW`;
  };
  $('#sxCycle').onclick = () => start('/api/seravex/cycle', { goal: $('#sxGoal').value.trim() });
  $('#sxStop').onclick = async () => { if (current) { await ctx.api.post(`/api/tasks/${current}/stop`, {}).catch(() => {}); toast('stopping SERAVEX'); } };
  $('#sxText').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#sxAsk').click(); };
  try { current = localStorage.getItem('duet.seravexTask') || null; } catch {}
  clearInterval(timer);
  timer = setInterval(refresh, 2500);
  ctx.state.cleanup.push(() => clearInterval(timer));
  refresh();
}
