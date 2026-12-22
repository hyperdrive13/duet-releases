import { $, $$, esc, icon, toast, modal, every } from '../lib.js';
import { GALAXY_TOOLS } from '../seed.js';
import { initGalaxy } from '../canvas.js';

let stopGalaxy = null;
const CATS = [['files', 'var(--cyan)'], ['system', 'var(--green)'], ['web', 'var(--magenta)'], ['memory', 'var(--pink)'], ['agents', 'var(--yellow)'], ['self', 'var(--violet)']];
const CAT_OF = { read_file: 'files', write_file: 'files', edit_file: 'files', list_dir: 'files', search_files: 'files', run_command: 'system', web_search: 'web', fetch_url: 'web', search_memory: 'memory', save_memory: 'memory', spawn_agent: 'agents', artifact: 'self', send_message: 'comms' };
const COLOR_OF = { files: 'var(--cyan)', system: 'var(--green)', web: 'var(--magenta)', memory: 'var(--pink)', agents: 'var(--yellow)', self: 'var(--green)', comms: 'var(--cyan)' };
const FADED = 'rgba(255,255,255,.16)';

/* Real tools on the seed orbit positions; seed-only ids stay as faded
   "unplugged" nodes, as the legend describes. */
function nodes(tools) {
  const real = new Map(tools.map((t) => [t.id, t]));
  const used = new Set();
  const out = GALAXY_TOOLS.map((g) => {
    const t = real.get(g.id);
    if (!t) return { ...g, color: FADED, cat: `${g.cat} · unplugged` };
    used.add(g.id);
    return { ...g, color: t.plugged ? g.color : FADED, cat: label(t, g.cat) };
  });
  // real tools with no seed position get one on the outer arm
  let k = 0;
  for (const t of tools) {
    if (used.has(t.id)) continue;
    const cat = CAT_OF[t.id] || 'core';
    out.push({ id: t.id, cat: label(t, cat), r: 0.84 - (k % 3) * 0.06, a: (k * 47 + 13) % 360, color: t.plugged ? (COLOR_OF[cat] || 'var(--violet)') : FADED });
    k++;
  }
  return out;
}
const label = (t, cat) => `${cat} · ${t.plugged ? `${t.count} call${t.count === 1 ? '' : 's'}${t.last ? ` · last ${new Date(t.last).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}` : 'unplugged'}`;

function identityHTML(d) {
  const i = d?.identity;
  const initials = (i?.name || 'LOCAL-07').replace(/[^A-Z0-9]/gi, '').slice(0, 2).toUpperCase();
  return `
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
      <span class="avatar" style="width:42px;height:42px">${esc(initials)}</span>
      <div><div style="font-family:var(--display);font-size:16px">${esc(i?.name || '—')}</div><div class="mono-sm" style="font-size:7px">chosen name · survives engine changes</div></div>
    </div>
    <div class="muted" style="font-size:11.5px">Measured from its own work, kept outside any model, so it survives restarts and model changes. Active ${i?.days ?? 0} of 30 meaningful days.</div>
    <div class="divider"></div>
    <div class="mono-sm">RECORD</div>
    <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:6px">
      <span class="tag on">${i?.tasks ?? 0} tasks</span><span class="tag on">${i?.done ?? 0} done</span><span class="tag">${i?.memories ?? 0} memories</span><span class="tag">${i?.rules ?? 0} rules</span>
    </div>
    <div class="divider"></div>
    <div class="mono-sm">OWNERS · ${esc(i?.owners || 'EQUAL · NO PIN')}</div>`;
}

function objectivesHTML(d) {
  const items = d?.objectives || [];
  if (!items.length) return '<div class="empty" style="padding:10px">No objectives. Add one.</div>';
  return items.map((o, i) => `<div class="budget-row"${i === items.length - 1 ? ' style="margin-bottom:2px"' : ''}><div class="top"><span>${esc(o.text)}</span><b>${o.pct}%</b></div><div class="bar"><i style="width:${o.pct}%;--bc:${esc(o.color)}"></i></div></div>`).join('');
}

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// GALAXY · TOOL ORBIT</div>
      <h1>The model, seeing<br>its own hands.</h1>
      <div class="sub">At the heart, memory: the Möbius fold of this chat plus the double helix of episodes. Around it, the tool galaxy — the core orbit it always has, and the spiral arms it reaches through.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="gIdentity">${icon('security', 13)} IDENTITY</button>
      <button class="btn cyan" id="gObjective">${icon('evolution', 13)} OBJECTIVES</button>
    </div>
  </div>

  <div class="galaxy-grid">
    <div class="panel" style="padding:0;overflow:hidden">
      <div class="galaxy-canvas" id="galaxyWrap">
        <canvas id="galaxyCanvas"></canvas>
        <div class="gl-tip" id="glTip"></div>
        <div class="gl-legend">${CATS.map(([c, col]) => `<span><i style="background:${col}"></i>${c}</span>`).join('')}</div>
        <div style="position:absolute;right:14px;top:14px" class="mono-sm" id="gCount">— TOOLS · LIVE</div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel glow-magenta">
        <div class="panel-head"><div class="ph-left"><h2>Identity</h2></div><div class="ph-right">survives engines</div></div>
        <div class="panel-body" id="gIdent">${identityHTML(null)}</div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Objectives</h2></div><div class="ph-right" id="gObjCount">—</div></div>
        <div class="panel-body" id="gObj"></div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// READ THE ORBIT</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">Inner ring: the core orbit it always has. Outer arms: tools it reaches through. A faded node is unplugged (switched off in Security), not missing. Hover a node for its real call count.</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let data = null;
  let sig = '';
  const canvas = $('#galaxyCanvas', el);

  const paint = () => {
    if (!data || !document.getElementById('gIdent')) return;
    $('#gIdent').innerHTML = identityHTML(data);
    $('#gObj').innerHTML = objectivesHTML(data);
    $('#gObjCount').textContent = `${data.objectives.length} active`;
    const plugged = data.tools.filter((t) => t.plugged).length;
    $('#gCount').textContent = `${plugged}/${data.tools.length} TOOLS · LIVE`;
    // restart the canvas only when the nodes changed
    const ns = nodes(data.tools);
    const next = JSON.stringify(ns.map((n) => [n.id, n.color, n.cat]));
    if (next !== sig && canvas) {
      sig = next;
      stopGalaxy?.();
      stopGalaxy = initGalaxy(canvas, ns, $('#glTip', el));
    }
  };

  const refresh = async () => { data = await ctx.api.get('/api/galaxy'); paint(); };
  ctx.state.cleanup.push(every(5000, refresh));
  ctx.state.cleanup.push(() => { stopGalaxy?.(); stopGalaxy = null; });

  $('#gIdentity').onclick = () => modal(`
    <div class="kicker">// GALAXY · IDENTITY</div>
    <h2 style="margin-top:4px">Its chosen name</h2>
    <p>The name belongs to Duet, not to the model, so it stays when you change or reload the engine.</p>
    <div class="field" style="margin-top:10px"><label>Name</label><input class="input" id="idName" maxlength="24" value="${esc(data?.identity?.name || 'LOCAL-07')}"/></div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="idSave">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#idSave', card).onclick = async () => {
        try { await ctx.api.post('/api/identity', { name: $('#idName', card).value.trim() }); close(); toast('identity saved', { title: 'GALAXY' }); refresh(); } catch (err) { toast(err.message, { title: 'IDENTITY', err: true }); }
      };
    }
  });

  $('#gObjective').onclick = () => {
    const items = (data?.objectives || []).map((o) => ({ ...o }));
    const rowsHTML = () => items.map((o, i) => `<div style="display:flex;gap:8px;align-items:center;margin-top:6px" data-row="${i}">
      <input class="input" data-text value="${esc(o.text)}" placeholder="objective" style="flex:1"/>
      <input class="input" data-pct type="number" min="0" max="100" value="${o.pct}" style="width:70px"/>
      <button class="btn sm ghost" data-rm="${i}">${icon('x', 11)}</button></div>`).join('');
    modal(`
      <div class="kicker">// GALAXY · OBJECTIVES</div>
      <h2 style="margin-top:4px">What it is working towards</h2>
      <p>Set progress by hand; up to twelve.</p>
      <div id="objRows">${rowsHTML()}</div>
      <button class="btn sm ghost" id="objAdd" style="margin-top:8px">${icon('plus', 11)} ADD</button>
      <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="objSave">${icon('check', 12)} SAVE</button></div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        const read = () => $$('[data-row]', card).forEach((r) => { const o = items[+r.dataset.row]; o.text = $('[data-text]', r).value; o.pct = Number($('[data-pct]', r).value) || 0; });
        const redraw = () => { $('#objRows', card).innerHTML = rowsHTML(); };
        $('#objRows', card).onclick = (e) => { const b = e.target.closest('[data-rm]'); if (!b) return; read(); items.splice(+b.dataset.rm, 1); redraw(); };
        $('#objAdd', card).onclick = () => { read(); items.push({ text: '', pct: 0 }); redraw(); };
        $('#objSave', card).onclick = async () => {
          read();
          try { await ctx.api.post('/api/objectives', { items }); close(); toast('objectives saved', { title: 'GALAXY' }); refresh(); } catch (err) { toast(err.message, { title: 'OBJECTIVES', err: true }); }
        };
      }
    });
  };
}
