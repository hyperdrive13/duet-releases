import { $, $$, esc, icon, toast, modal, download } from '../lib.js';
import { MATRIX, DEFAULT_SETTINGS } from '../seed.js';

/* The Matrix: every setting of Duet's thought process. The server keeps the
   values (GET/POST /api/mind) and applies them to every model that runs
   through Duet; localStorage mirrors them for instant paint. */

// seed.js still lists 'openai' for the engine setting; Duet's own name is 'duet-host'
const optionValue = (o) => (o === 'openai' ? 'duet-host' : o);
const normalise = (s) => ({ ...s, engine: optionValue(s.engine) });

function control(item, val) {
  if (item.type === 'bool') {
    return `<label class="check" style="justify-content:flex-end"><input type="checkbox" data-key="${esc(item.key)}" data-type="bool" ${val ? 'checked' : ''} /><span></span></label>`;
  }
  if (item.type === 'select') {
    return `<select class="select" data-key="${esc(item.key)}" data-type="select">${item.options.map(optionValue).map((o) => `<option value="${esc(o)}" ${String(optionValue(val)) === String(o) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  }
  if (item.type === 'range') {
    return `<span class="mx-range"><input type="range" min="${item.min ?? 0}" max="${item.max ?? 100}" step="${item.step || 1}" data-key="${esc(item.key)}" data-type="num" value="${esc(val)}" oninput="this.nextElementSibling.textContent=this.value+'${esc(item.unit || '')}'"/><b class="mono">${esc(val)}${esc(item.unit || '')}</b></span>`;
  }
  if (item.type === 'text') {
    return `<input class="input" type="text" data-key="${esc(item.key)}" data-type="text" value="${esc(val ?? '')}" spellcheck="false" />`;
  }
  return `<input class="input" type="number" step="${item.step || 1}" data-key="${esc(item.key)}" data-type="num" value="${esc(val)}" />`;
}

function groupHTML(g, settings) {
  return `<div class="panel setting-group" data-group="${g.id}">
    <div class="panel-head"><div class="ph-left"><h2>${esc(g.name)}</h2></div><div class="ph-right">${g.items.length} keys</div></div>
    <div class="panel-body" style="padding-top:4px">
      ${g.items.map((i) => `<div class="setting-row" data-row="${esc((i.label + ' ' + i.key + ' ' + i.desc).toLowerCase())}">
        <div class="sname"><b>${esc(i.label)}</b><small>${esc(i.key)} · ${esc(i.desc)}</small></div>
        <div class="sval">${control(i, settings[i.key] ?? DEFAULT_SETTINGS[i.key])}</div>
      </div>`).join('')}
    </div>
  </div>`;
}

export function render(ctx) {
  const settings = normalise({ ...DEFAULT_SETTINGS, ...(ctx.state.settings || {}) });
  ctx.state.settings = settings;
  const total = MATRIX.reduce((a, g) => a + g.items.length, 0);
  const theme = (document.documentElement.dataset.theme || 'b').toUpperCase();
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// MATRIX · EVERY SETTING</div>
      <h1>One console.<br>No hidden switches.</h1>
      <div class="sub">Sampling, roles, server flags, crew gears, memory, evolution and limits — all in one grid. Every model that runs through Duet follows it. Import a set, export it, or tune a single key and watch the duet change.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="mxImport">${icon('download', 13)} IMPORT</button>
      <button class="btn" id="mxExport">${icon('file', 13)} EXPORT</button>
      <button class="btn cyan" id="mxSave">${icon('check', 13)} SAVE</button>
    </div>
  </div>

  <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px;flex-wrap:wrap">
    <div class="searchbar">${icon('search', 13)}<input class="input" id="mxSearch" placeholder="Filter settings by name or key…" /></div>
    <span class="pill cyan">${total} KEYS</span>
    <span class="pill">${MATRIX.length} GROUPS</span>
    <span class="pill yellow">THEME ${esc(theme)}</span>
    <span class="mono-sm" id="mxDirty" style="margin-left:auto">loading from the grid…</span>
  </div>

  <div class="settings-grid" id="mxGrid">${MATRIX.map((g) => groupHTML(g, settings)).join('')}</div>`;
}

export function mount(el, ctx) {
  let settings = ctx.state.settings;
  let dirty = false;
  const setNote = (text, color = '') => { const d = $('#mxDirty'); if (d) { d.textContent = text; d.style.color = color; } };
  const markDirty = () => { dirty = true; setNote('unsaved changes', 'var(--yellow)'); };

  const paintValues = () => {
    $$('[data-key]', el).forEach((input) => {
      const v = settings[input.dataset.key];
      if (input.dataset.type === 'bool') input.checked = Boolean(v);
      else input.value = input.dataset.type === 'select' ? optionValue(v) : v;
    });
  };
  const adopt = (server) => {
    settings = normalise({ ...DEFAULT_SETTINGS, ...server });
    ctx.state.settings = settings;
    localStorage.setItem('duet.settings', JSON.stringify(settings));
    const params = { temperature: Number(settings.temperature), top_p: Number(settings.top_p), max_tokens: Number(settings.max_tokens) };
    ctx.state.chat.params = { ...ctx.state.chat.params, ...Object.fromEntries(Object.entries(params).filter(([, v]) => Number.isFinite(v))) };
  };

  // the server is the source of truth
  ctx.api.get('/api/mind').then((r) => {
    if (dirty) return; // do not clobber edits made while loading
    adopt(r.settings || {});
    paintValues();
    setNote('saved · grid');
  }).catch(() => setNote('grid unreachable · showing local copy', 'var(--yellow)'));

  const save = async (patch = settings) => {
    try {
      const r = await ctx.api.post('/api/mind', { settings: patch });
      adopt(r.settings || patch);
      paintValues();
      dirty = false;
      setNote('saved · grid');
      toast('every model now follows these settings', { title: 'MATRIX' });
      return true;
    } catch (err) {
      setNote('save failed', 'var(--red)');
      toast(err.message, { title: 'MATRIX', err: true });
      return false;
    }
  };

  $('#mxGrid').addEventListener('change', (e) => {
    const input = e.target.closest('[data-key]');
    if (!input) return;
    const key = input.dataset.key;
    const type = input.dataset.type;
    settings[key] = type === 'bool' ? input.checked : type === 'num' ? Number(input.value) : input.value;
    if (key === 'deck3d') localStorage.setItem('duet.deck3d', input.checked ? 'on' : 'off');
    if (key === 'theme') {
      document.documentElement.dataset.theme = input.value;
      localStorage.setItem('duet.theme', input.value);
    }
    markDirty();
  });

  $('#mxSave').onclick = () => save();
  $('#mxExport').onclick = () => {
    download('duet-matrix-settings.json', JSON.stringify(settings, null, 2));
    toast('settings exported', { title: 'MATRIX' });
  };
  $('#mxImport').onclick = () => modal(`
    <div class="kicker">// MATRIX · IMPORT</div>
    <h2 style="margin-top:4px">Paste a settings set</h2>
    <p>Unknown keys are ignored; known keys are overwritten and saved to the grid.</p>
    <textarea class="input" id="mxJson" style="min-height:200px;font-family:var(--mono);font-size:11px" placeholder='{"temperature": 0.4, "debate_rounds": 3}'></textarea>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="mxApply">${icon('check', 12)} APPLY</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#mxApply', card).onclick = async () => {
        let json;
        try {
          json = JSON.parse($('#mxJson', card).value);
          if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('not an object');
        } catch { toast('invalid JSON', { title: 'MATRIX', err: true }); return; }
        const patch = Object.fromEntries(Object.entries(json).filter(([k]) => k in DEFAULT_SETTINGS));
        if (!Object.keys(patch).length) { toast('no known keys in that set', { title: 'MATRIX', err: true }); return; }
        if (await save(normalise({ ...settings, ...patch }))) {
          if (typeof settings.theme === 'string' && ['a', 'b', 'c', 'sw', 'csw', 'otw', 'aurora', 'super', 'orbit'].includes(settings.theme)) {
            document.documentElement.dataset.theme = settings.theme;
            localStorage.setItem('duet.theme', settings.theme);
          }
          close();
          ctx.go('matrix');
          toast(`${Object.keys(patch).length} settings applied`, { title: 'MATRIX' });
        }
      };
    }
  });

  $('#mxSearch').oninput = (e) => {
    const q = e.target.value.toLowerCase().trim();
    $$('.setting-group', el).forEach((g) => {
      let any = false;
      $$('.setting-row', g).forEach((r) => {
        const hit = !q || r.dataset.row.includes(q);
        r.style.display = hit ? '' : 'none';
        if (hit) any = true;
      });
      g.style.display = any ? '' : 'none';
    });
  };

  const themeSel = $('[data-key="theme"]', el);
  if (themeSel && themeSel.value !== document.documentElement.dataset.theme) themeSel.value = document.documentElement.dataset.theme;
}
