import { $, esc, icon, toast, lineChart, download, fmtInt } from '../lib.js';

/* Usage: today's tokens per source, counted by the server from each
   engine's own usage field, against the bay budgets. */

const LABELS = ['00', '04', '08', '12', '16', '20', '24'];
const isLocal = (s) => /^local|^peer|^seravex|duet host/i.test(s);
const used = (r) => (r.prompt || 0) + (r.completion || 0);

function budgetHTML(u) {
  const tot = used(u);
  const pct = u.budget ? Math.min(100, Math.round((tot / u.budget) * 100)) : 0;
  return `<div class="panel pad">
    <div class="mono-sm" style="color:${esc(u.color)}">${esc(u.source)}</div>
    <div style="display:flex;align-items:baseline;gap:6px;margin:8px 0 2px"><span style="font-family:var(--display);font-size:24px;font-weight:600">${fmtInt(tot)}</span><span class="mono-sm">/ ${u.budget ? fmtInt(u.budget) : '∞'} tok</span></div>
    <div class="bar" style="height:5px;border-radius:4px;background:rgba(255,255,255,.07);overflow:hidden"><i style="display:block;height:100%;width:${pct}%;background:${esc(u.color)}"></i></div>
    <div class="mono-sm" style="margin-top:6px;display:flex;justify-content:space-between"><span>${u.budget ? `${pct}% today` : 'no budget'}</span><span>${fmtInt(u.msgs || 0)} messages · ${isLocal(u.source) ? 'local' : 'api key'}</span></div>
  </div>`;
}

/* 24 hourly buckets → 12 two-hour points, like the original chart. */
const twoHourly = (hours) => Array.from({ length: 12 }, (_, i) => (hours?.[i * 2] || 0) + (hours?.[i * 2 + 1] || 0));

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// USAGE · BUDGETS</div>
      <h1>Today's tokens,<br>counted honestly.</h1>
      <div class="sub">Cloud keys have plans; the local model has a budget. Counters come from each engine's own usage field, and the Duet host and llama.cpp count exactly.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="uExport">${icon('download', 13)} EXPORT</button>
    </div>
  </div>
  <div class="grid-4" style="margin-bottom:14px" id="uCards"><div class="mono-sm">loading…</div></div>
  <div class="split">
    <div>
      <div class="panel glow-cyan">
        <div class="panel-head"><div class="ph-left"><h2>Token flow · 24h</h2></div><div class="ph-right">local time</div></div>
        <div class="panel-body" id="uFlow"></div>
      </div>
      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>By model</h2></div><div class="ph-right">today</div></div>
        <div class="panel-body">
          <table class="table">
            <thead><tr><th>Model</th><th>Messages</th><th>Prompt tok</th><th>Completion</th><th>Budget</th></tr></thead>
            <tbody id="uTable"></tbody>
          </table>
        </div>
      </div>
    </div>
    <div class="side-stack">
      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// TOKEN COUNTER</div>
        <div class="field" style="margin-top:7px"><label>Text</label><textarea class="input" id="tokText" placeholder="paste a prompt…">Build me a small todo CLI in Node, with tests.</textarea></div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:9px">
          <button class="btn cyan sm" id="tokGo">${icon('bolt', 11)} COUNT</button>
          <span class="mono-sm" id="tokOut">—</span>
        </div>
        <div class="divider"></div>
        <div class="mono-sm" style="font-size:7px">SOURCE · the engine's own tokenizer when it has one, estimate otherwise</div>
      </div>
      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// WHERE IT GOES</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">Station bays show the same counters under each desk. A bay with a full bar stops taking background work but still answers you.</div>
        <div class="divider"></div>
        <div class="mono-sm" id="uDays">—</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let last = null;
  const paint = (data) => {
    last = data;
    const rows = [...(data.rows || [])].sort((a, b) => used(b) - used(a));
    const cards = rows.filter((r) => r.budget > 0 || used(r) > 0).slice(0, 4);
    $('#uCards', el).innerHTML = cards.length ? cards.map(budgetHTML).join('') : '<div class="mono-sm">no usage yet today</div>';

    const series = rows.filter((r) => used(r) > 0).slice(0, 4).map((r) => ({ name: r.source, color: r.color || 'var(--violet)', values: twoHourly(r.hours) }));
    const flat = !series.length;
    const chartSeries = flat ? [{ name: 'none', color: 'var(--dim)', values: Array(12).fill(0) }] : series;
    $('#uFlow', el).innerHTML = `
      <div class="legend" style="margin-bottom:8px">${flat ? '<span><i style="background:var(--dim)"></i>no tokens yet today</span>' : series.map((s) => `<span><i style="background:${esc(s.color)}"></i>${esc(s.name)}</span>`).join('')}</div>
      ${lineChart(chartSeries, { h: 190, labels: LABELS })}
      ${flat ? '<div class="mono-sm" style="margin-top:6px;color:var(--dim)">the chart fills as engines answer · chat, Station, schedules and Evolution all count</div>' : ''}`;

    $('#uTable', el).innerHTML = rows.length
      ? rows.map((u) => `<tr><td style="color:var(--ink)">${esc(u.source)}</td><td>${fmtInt(u.msgs || 0)}</td><td>${fmtInt(u.prompt || 0)}</td><td>${fmtInt(u.completion || 0)}</td><td>${u.budget ? `${Math.round((used(u) / u.budget) * 100)}%` : '—'}</td></tr>`).join('')
      : '<tr><td colspan="5" style="color:var(--dim)">no usage yet today</td></tr>';

    const days = data.days || [];
    $('#uDays', el).textContent = days.length ? `LAST ${days.length} DAYS · ${fmtInt(days.reduce((a, d) => a + d.total, 0))} TOK` : 'NO HISTORY YET';
  };

  const load = () => ctx.api.get('/api/usage').then(paint).catch((err) => { $('#uCards', el).innerHTML = `<div class="mono-sm red">${esc(err.message)}</div>`; });
  load();
  const timer = setInterval(load, 15000);
  ctx.state.cleanup.push(() => clearInterval(timer));

  $('#uExport', el).onclick = async () => {
    try {
      const data = await ctx.api.get('/api/usage');
      download('duet-usage.json', JSON.stringify({ at: new Date().toISOString(), ...data }, null, 2));
      toast('usage exported', { title: 'USAGE' });
    } catch (err) {
      if (last) download('duet-usage.json', JSON.stringify({ at: new Date().toISOString(), ...last }, null, 2));
      else toast(err.message, { title: 'USAGE', err: true });
    }
  };
  $('#tokGo', el).onclick = async () => {
    const text = $('#tokText', el).value;
    try {
      const r = await ctx.api.tokens(text);
      $('#tokOut', el).innerHTML = `<b style="color:var(--cyan)">${fmtInt(r.count)}</b> tok · ${esc(r.source)}`;
    } catch (err) {
      toast(err.message, { title: 'COUNT', err: true });
    }
  };
}
