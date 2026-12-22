import { $, $$, esc, icon, toast, modal, lineChart, every } from '../lib.js';

const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');

function rowHTML(e) {
  return `<div class="setting-row" data-exp="${esc(e.id)}" style="cursor:pointer" title="click to ${e.status === 'kept' ? 'revert' : 'keep'} this change">
    <div class="sname"><b>${esc(e.name)}</b><small>${esc(e.detail)} · ${esc(hhmm(e.at))}${e.manual ? ' · by hand' : ''}</small></div>
    <div style="display:flex;align-items:center;gap:10px">
      <span class="mono-sm" style="font-size:8px">${e.before == null ? '—' : `${e.before} → <b style="color:${e.after >= e.before ? 'var(--green)' : 'var(--red)'}">${e.after}</b>`}</span>
      <span class="pill ${e.status === 'kept' ? 'green' : e.status === 'reverted' ? 'yellow' : ''}">${esc(e.status.toUpperCase())}</span>
    </div>
  </div>`;
}

function statsHTML(d) {
  const exps = d?.experiments || [];
  const scores = d?.scores || [];
  const latest = scores.length ? scores[scores.length - 1] : null;
  const prev = scores.length > 1 ? scores[scores.length - 2] : null;
  const trials = exps.filter((e) => e.before != null);
  const kept = trials.filter((e) => e.status === 'kept').length;
  const last = exps[0];
  const delta = last && last.before != null ? last.after - last.before : null;
  return `
    <div class="stat cyan"><div class="label">Answer score</div><div class="value">${latest ?? '—'}<small>/100</small></div><div class="sub"><span>${latest !== null && prev !== null ? `${latest >= prev ? '▲' : '▼'} ${Math.abs(latest - prev)} last trial` : latest !== null ? 'first trial' : 'no trials yet'}</span><span>${d?.window ?? '—'}-answer window</span></div></div>
    <div class="stat green"><div class="label">Kept changes</div><div class="value">${kept}<small>of ${trials.length}</small></div><div class="sub"><span>reverted ${trials.length - kept}</span><span>safe</span></div></div>
    <div class="stat yellow"><div class="label">Self rules</div><div class="value">${d?.rules?.length ?? '—'}</div><div class="sub"><span>followed by every model</span><span>editable</span></div></div>
    <div class="stat violet"><div class="label">Last trial</div><div class="value">${delta === null ? '—' : `${delta >= 0 ? '+' : ''}${delta}`}<small>pts</small></div><div class="sub"><span>${esc(last?.name || 'none yet')}</span><span>${esc(last?.status || '')}</span></div></div>`;
}

function chartHTML(d) {
  const scores = d?.scores || [];
  if (scores.length < 2) return `<div class="empty" style="padding:40px 10px">${scores.length ? `One trial so far (score ${scores[0]}). The curve starts at two.` : 'No trials yet. Run an experiment to start the curve.'}</div>`;
  const base = scores[0];
  const labels = scores.map((_, i) => `T${i + 1}`).filter((_, i, a) => a.length <= 8 || i % Math.ceil(a.length / 6) === 0);
  return lineChart([{ name: 'score', color: 'var(--cyan)', values: scores }, { name: 'base', color: 'var(--dim)', values: scores.map(() => base) }], { h: 190, labels });
}

function rulesHTML(d) {
  const rules = d?.rules || [];
  if (!rules.length) return '<div class="empty" style="padding:10px">No rules yet.</div>';
  return rules.map((r, i) => `<div style="display:flex;gap:9px;padding:8px 0;border-bottom:1px solid var(--line)"><span class="mono-sm" style="color:var(--pink)">${String(i + 1).padStart(2, '0')}</span><span style="font-size:12px;color:var(--muted)">${esc(r)}</span></div>`).join('');
}

/* The sealed exam, for the owner's eyes: the models cannot open this page or its data. */
const pct = (x) => `${Math.round(100 * x)}%`;
function examHTML(d) {
  if (!d) return '<div class="empty" style="padding:14px">loading</div>';
  const lv = d.levels?.[d.model] || Object.values(d.levels || {})[0] || {};
  const areas = d.areas.map((a) => { const r = d.rounds.find((x) => x.area === a.id); return `<div class="setting-row"><div class="sname"><b>${esc(a.id)}</b><small>${esc(a.about)}${a.method ? ' · has a proven method' : ''}</small></div><div style="display:flex;align-items:center;gap:10px"><span class="mono-sm">${r ? `${pct((r.kept ? r.after : r.before) / r.n)} of ${r.n}` : 'not tested yet'}</span><span class="pill ${(lv[a.id] || 1) > 3 ? 'green' : 'yellow'}">LEVEL ${lv[a.id] || 1}</span></div></div>`; }).join('');
  const rounds = d.rounds.slice(0, 8).map((r) => `<div class="setting-row"><div class="sname"><b>${esc(r.area)} · level ${r.level}</b><small>${esc(new Date(r.at).toLocaleString())} · ${esc(r.model)}</small></div><div style="display:flex;align-items:center;gap:10px"><span class="mono-sm">${r.after == null ? `${r.before}/${r.n}` : `${r.before} → ${r.after} of ${r.n}`}</span><span class="pill ${r.kept ? 'green' : ''}">${r.kept ? 'METHOD KEPT' : r.after == null ? 'ALL RIGHT' : 'NOT KEPT'}</span></div></div>`).join('') || '<div class="empty" style="padding:10px">No rounds yet. They run while nobody uses the models.</div>';
  const b = d.bench, bench = b ? `<h3 style="margin:14px 0 6px">Against other models</h3><div style="overflow-x:auto"><table class="mono-sm" style="width:100%;border-collapse:collapse"><tr><th style="text-align:left;padding:4px">Model</th>${Object.keys(b.suites).map((x) => `<th style="padding:4px">${esc(x)}</th>`).join('')}<th style="padding:4px">average</th></tr>${Object.entries(b.full).sort((x, y) => y[1].mean - x[1].mean).map(([n, m]) => `<tr><td style="padding:4px">${esc(n)}</td>${Object.keys(b.suites).map((x) => `<td style="text-align:center;padding:4px">${m.suites[x]?.of ? pct(m.suites[x].right / m.suites[x].of) : '·'}</td>`).join('')}<td style="text-align:center;padding:4px"><b>${pct(m.mean)}</b></td></tr>`).join('')}</table></div>` : '';
  return `${areas}${bench}<h3 style="margin:14px 0 6px">Last rounds (${d.kept} of ${d.total} methods kept)</h3>${rounds}`;
}

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// EVOLUTION · SELF-TUNING</div>
      <h1>Every change is a trial.<br>Every trial can be undone.</h1>
      <div class="sub">The model scores its own answers, writes rules for itself and tunes its settings. If the next window is not better by the minimum gain, the change is reverted automatically. Rules and trials belong to Duet, so they carry over when you change models.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="evRules">${icon('file', 13)} RULES</button>
      <button class="btn magenta" id="evRun">${icon('bolt', 13)} RUN EXPERIMENT</button>
    </div>
  </div>

  <div class="grid-4" style="margin-bottom:14px" id="evStats">${statsHTML(null)}</div>

  <div class="panel" style="margin-bottom:14px">
    <div class="panel-head"><div class="ph-left"><h2>Sealed exam</h2></div><div class="ph-right"><button class="btn" id="exRun">${icon('bolt', 13)} TRAIN NOW</button></div></div>
    <div class="panel-body"><div class="mono-sm" style="margin-bottom:8px">Questions, answers and grades are encrypted (AES-256). Only you see them here; the models only learn whether a method was kept.</div><div id="exBody">${examHTML(null)}</div></div>
  </div>

  <div class="split">
    <div>
      <div class="panel glow-cyan">
        <div class="panel-head"><div class="ph-left"><h2>Score over trials</h2></div><div class="ph-right" id="evWin">window — · local</div></div>
        <div class="panel-body">
          <div class="legend" style="margin-bottom:8px"><span><i style="background:var(--cyan)"></i>answer score</span><span><i style="background:var(--dim)"></i>first trial</span></div>
          <div id="evChart"><div class="empty" style="padding:40px 10px">loading…</div></div>
        </div>
      </div>

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Experiments</h2><span class="pill" id="expCount">0</span></div><div class="ph-right">click to keep / revert</div></div>
        <div class="panel-body" id="expList"></div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Rules it wrote</h2></div><div class="ph-right">editable</div></div>
        <div class="panel-body">
          <div id="ruleList"></div>
          <button class="btn sm ghost" id="addRule" style="margin-top:9px">${icon('plus', 11)} ADD RULE</button>
        </div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// HOW IT JUDGES</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">A trial asks the same prompts twice, before and after one change. The model grades each answer for correctness, shape and honesty, and the change is kept only if the average rises by the minimum gain.</div>
        <div class="mono-sm" style="margin-top:10px" id="evGain">MIN GAIN · —</div>
        <div class="mono-sm" id="evWindow">EVAL WINDOW · —</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let data = null;
  const paint = () => {
    if (!data || !document.getElementById('evStats')) return;
    $('#evStats').innerHTML = statsHTML(data);
    $('#evChart').innerHTML = chartHTML(data);
    $('#expList').innerHTML = data.experiments.length ? data.experiments.map(rowHTML).join('') : '<div class="empty" style="padding:14px">No experiments yet.</div>';
    $('#expCount').textContent = String(data.experiments.length);
    $('#ruleList').innerHTML = rulesHTML(data);
    $('#evWin').textContent = `window ${data.window} · ${data.source === 'main' ? 'local' : data.source}`;
    $('#evGain').textContent = `MIN GAIN · ${(data.minGain / 100).toFixed(2)} (${data.minGain} pts)`;
    $('#evWindow').textContent = `EVAL WINDOW · ${data.window}`;
    const btn = $('#evRun');
    btn.disabled = data.running;
    btn.innerHTML = data.running ? `${icon('refresh', 12)} RUNNING…` : `${icon('bolt', 13)} RUN EXPERIMENT`;
  };
  const refresh = async () => { data = await ctx.api.get('/api/evolution'); paint(); };
  ctx.state.cleanup.push(every(3000, refresh));
  const exam = async () => { try { const d = await ctx.api.get('/api/exam'); const b = document.getElementById('exBody'); if (!b) return; b.innerHTML = examHTML(d); const x = $('#exRun'); x.disabled = d.running; x.innerHTML = d.running ? `${icon('refresh', 12)} TRAINING` : `${icon('bolt', 13)} TRAIN NOW`; } catch (err) { const b = document.getElementById('exBody'); if (b) b.textContent = err.message; } };
  ctx.state.cleanup.push(every(15000, exam));
  $('#exRun').onclick = async () => { try { await ctx.api.post('/api/exam/run', {}); toast('It practises its weakest area, then takes a new exam. Chats still go first.', { title: 'TRAINING' }); exam(); } catch (err) { toast(err.message, { title: 'TRAINING', err: true }); } };

  $('#expList').onclick = async (e) => {
    const row = e.target.closest('[data-exp]');
    if (!row) return;
    try {
      const r = await ctx.api.post(`/api/evolution/${row.dataset.exp}/toggle`);
      toast(`${r.experiment.name} · ${r.experiment.status}`, { title: 'TRIAL' });
      refresh();
    } catch (err) { toast(err.message, { title: 'TRIAL', err: true }); }
  };

  $('#evRun').onclick = async () => {
    const before = data?.experiments?.[0]?.id;
    try {
      await ctx.api.post('/api/evolution/run');
      toast('trial started · scoring before and after', { title: 'EVOLUTION' });
    } catch (err) { toast(err.message, { title: 'EVOLUTION', err: true }); return; }
    await refresh();
    // watch for the result
    const watch = every(2000, async () => {
      const d = await ctx.api.get('/api/evolution');
      if (d.running) return;
      watch();
      data = d;
      paint();
      const e = d.experiments[0];
      if (e && e.id !== before) toast(`${e.name} · ${e.before} → ${e.after} · ${e.status}`, { title: 'EVOLUTION' });
      else toast('the trial stopped without a result · check the engine link', { title: 'EVOLUTION', err: true });
    });
    ctx.state.cleanup.push(watch);
  };

  $('#addRule').onclick = () => modal(`
    <div class="kicker">// EVOLUTION · RULE</div>
    <h2 style="margin-top:4px">One rule for every answer</h2>
    <p>Short and testable. Every model that runs through Duet follows it.</p>
    <div class="field" style="margin-top:10px"><label>Rule</label><textarea class="input" id="ruleText" placeholder="e.g. Quote the exact error message before explaining it."></textarea></div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="ruleGo">${icon('check', 12)} ADD</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#ruleGo', card).onclick = async () => {
        const text = $('#ruleText', card).value.trim();
        if (!text) return;
        try { await ctx.api.post('/api/evolution/rules', { add: text }); close(); toast('rule added', { title: 'RULES' }); refresh(); } catch (err) { toast(err.message, { title: 'RULES', err: true }); }
      };
    }
  });

  $('#evRules').onclick = () => modal(`
    <div class="kicker">// EVOLUTION · RULES</div>
    <h2 style="margin-top:4px">Edit the rules</h2>
    <p>One rule per line. Empty lines are dropped.</p>
    <textarea class="input" id="rulesAll" style="min-height:220px;font-size:12px">${esc((data?.rules || []).join('\n'))}</textarea>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="rulesSave">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#rulesSave', card).onclick = async () => {
        const rules = $('#rulesAll', card).value.split('\n').map((s) => s.trim()).filter(Boolean);
        try { await ctx.api.post('/api/evolution/rules', { rules }); close(); toast(`${rules.length} rules saved`, { title: 'RULES' }); refresh(); } catch (err) { toast(err.message, { title: 'RULES', err: true }); }
      };
    }
  });
}
