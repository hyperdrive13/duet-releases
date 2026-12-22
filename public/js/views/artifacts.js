import { $, $$, esc, icon, toast, modal, relTime } from '../lib.js';

/* Artifacts: files the crew saved with the artifact tool, Forge builds and
   matrix runs, read from the server. */

let items = [];

const fmtBytes = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}<small>MB</small>` : b >= 1024 ? `${(b / 1024).toFixed(1)}<small>KB</small>` : `${b || 0}<small>B</small>`);
const isApp = (a) => a.kind === 'file' && /\.(html?|js|mjs|ts|py)$/i.test(a.name);

function card(a) {
  return `<button class="art" data-art="${esc(a.id)}" style="text-align:left">
    <div class="preview" style="--ac:${esc(a.color || 'var(--cyan)')}">
      <span class="glyph">${esc(a.glyph || '▢')}</span>
      <span class="code">${esc(String(a.preview || '').slice(0, 160))}</span>
    </div>
    <div class="meta">
      <h3>${esc(a.name)}</h3>
      <small>${esc(a.type)} · ${esc(relTime(a.at))}</small>
      <div class="row"><span class="tag on">${esc(a.detail)}</span></div>
    </div>
  </button>`;
}

function statsHTML(data) {
  const list = data?.items || [];
  const files = list.filter((a) => a.kind === 'file');
  return `
    <div class="stat cyan"><div class="label">Artifacts</div><div class="value">${list.length}</div><div class="sub"><span>this workspace</span><span>${files.length} files</span></div></div>
    <div class="stat magenta"><div class="label">Apps</div><div class="value">${list.filter(isApp).length}</div><div class="sub"><span>html · node · python</span><span>runnable</span></div></div>
    <div class="stat green"><div class="label">Reports</div><div class="value">${list.filter((a) => a.kind === 'build').length}</div><div class="sub"><span>abliteration</span><span>${list.filter((a) => a.kind === 'run').length} matrix runs</span></div></div>
    <div class="stat yellow"><div class="label">Storage</div><div class="value">${fmtBytes(data?.bytes || 0)}</div><div class="sub"><span>local</span><span>no cloud</span></div></div>`;
}

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// ARTIFACTS · THINGS BUILT</div>
      <h1>The crew leaves<br>working objects.</h1>
      <div class="sub">Apps, pages, scripts, reports and sealed settings. Each one keeps its own preview, its origin run and the tool calls that produced it.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="aFolder">${icon('folder', 13)} OPEN FOLDER</button>
      <button class="btn cyan" id="aNew">${icon('plus', 13)} NEW</button>
    </div>
  </div>
  <div class="grid-4" style="margin-bottom:14px" id="aStats">${statsHTML(null)}</div>
  <div class="art-grid" id="aGrid"><div class="mono-sm">loading…</div></div>`;
}

export function mount(el, ctx) {
  const load = async () => {
    let data;
    try { data = await ctx.api.get('/api/artifacts'); } catch (err) {
      $('#aGrid', el).innerHTML = `<div class="mono-sm red">${esc(err.message)}</div>`;
      return;
    }
    items = data.items || [];
    $('#aStats', el).innerHTML = statsHTML(data);
    const grid = $('#aGrid', el);
    if (!items.length) {
      grid.style.display = 'block';
      grid.innerHTML = `<div class="empty"><div class="glyph">${icon('artifacts', 20)}</div>Nothing built yet. Press NEW, or ask any agent to save its work with the artifact tool.</div>`;
      return;
    }
    grid.style.display = '';
    grid.innerHTML = items.map(card).join('');
    $$('[data-art]', grid).forEach((b) => b.onclick = () => openItem(items.find((x) => x.id === b.dataset.art)));
  };

  const openItem = async (a) => {
    if (!a) return;
    let text = a.preview || '';
    if (a.kind === 'file') {
      try { text = (await ctx.api.get(`/api/artifacts/file?name=${encodeURIComponent(a.name)}`)).text; } catch (err) { text = `// ${err.message}`; }
    }
    const html = a.kind === 'file' && /\.html?$/i.test(a.name);
    const origin = a.kind === 'file' ? `ORIGIN · ${esc(a.origin)} · ${a.tools || 0} tool calls` : a.kind === 'build' ? `ORIGIN · forge job ${esc(a.origin)}` : `ORIGIN · matrix run ${esc(a.origin)}`;
    modal(`
      <div class="kicker">// ARTIFACT · ${esc(String(a.type).toUpperCase())}</div>
      <h2 style="margin-top:4px">${esc(a.name)}</h2>
      <p>${esc(a.detail)} · built ${esc(relTime(a.at))}</p>
      <pre class="code-view" id="aCode" style="max-height:320px;white-space:pre-wrap">${esc(text || '// no preview')}</pre>
      <div id="aFrameWrap" hidden style="margin-top:8px"><iframe id="aFrame" sandbox="allow-scripts" style="width:100%;height:360px;border:1px solid var(--line);border-radius:10px;background:#fff"></iframe></div>
      <div class="mono-sm" style="margin-top:10px">${origin}</div>
      <div class="m-actions">
        <button class="btn ghost" data-close>CLOSE</button>
        ${html ? `<button class="btn magenta" id="aPreview">${icon('play', 11)} PREVIEW</button>` : ''}
        ${a.kind !== 'run' ? `<button class="btn cyan" id="aOpen">${icon('arrow', 12)} OPEN</button>` : ''}
      </div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        const pv = $('#aPreview', card);
        if (pv) pv.onclick = () => {
          const wrap = $('#aFrameWrap', card);
          const showing = !wrap.hidden;
          wrap.hidden = showing;
          $('#aCode', card).hidden = !showing;
          if (!showing) $('#aFrame', card).src = `/api/artifacts/raw?name=${encodeURIComponent(a.name)}`;
          pv.innerHTML = showing ? `${icon('play', 11)} PREVIEW` : `${icon('code', 11)} SOURCE`;
        };
        const op = $('#aOpen', card);
        if (op) op.onclick = () => {
          close();
          if (a.kind === 'file') { ctx.state.openFile = a.file; ctx.go('workbench'); }
          else ctx.go('models');
        };
      }
    });
  };

  $('#aFolder', el).onclick = async () => {
    try {
      const r = await ctx.api.post('/api/workspace/open', { which: 'artifacts' });
      toast(`opened · ${r.path}`, { title: 'ARTIFACTS' });
    } catch (err) { toast(err.message, { title: 'ARTIFACTS', err: true }); }
  };

  $('#aNew', el).onclick = async () => {
    let bays = [];
    try { bays = ((await ctx.api.get('/api/station')).bays || []).filter((b) => b.ready); } catch {}
    modal(`
      <div class="kicker">// ARTIFACTS · NEW</div>
      <h2 style="margin-top:4px">Ask the crew to build something</h2>
      <p>The agent builds it with its tools and saves it here. Progress shows in Station.</p>
      <div class="field" style="margin-top:10px"><label>What to build</label><textarea class="input" id="aWhat" placeholder="e.g. a single-file HTML radar chart of my token usage, no dependencies"></textarea></div>
      <div class="field" style="margin-top:8px"><label>Bay</label><select class="select" id="aBay">${bays.length ? bays.map((b) => `<option value="${esc(b.id)}">${esc(b.name)} · ${esc(b.role)}</option>`).join('') : '<option value="local">Local</option>'}</select></div>
      <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="aGo">${icon('bolt', 12)} BUILD</button></div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        $('#aGo', card).onclick = async () => {
          const what = $('#aWhat', card).value.trim();
          if (!what) return;
          try {
            const r = await ctx.api.post('/api/dispatch', { text: `Build this and save it with the artifact tool: ${what}`, bay: $('#aBay', card).value });
            close();
            toast(`dispatched ${r.task.id} · follow it in Station`, { title: 'ARTIFACTS', ms: 4500 });
          } catch (err) { toast(err.message, { title: 'ARTIFACTS', err: true }); }
        };
      }
    });
  };

  load();
}
