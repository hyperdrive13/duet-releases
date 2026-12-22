import { $, $$, esc, icon, toast, modal, every, renderMarkdown, relTime, fmtInt } from '../lib.js';

const GLYPH = { claude: 'CL', gemini: 'GM', chatgpt: 'CG', grok: 'GK', local: 'LC' };
let data = null;

const pct = (used, budget) => (budget ? Math.min(100, Math.round((used / budget) * 100)) : 0);

const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));

function bayHTML(b, working) {
  const on = b.on !== false;
  return `<button class="bay ${working ? 'working' : ''} ${on && b.ready ? '' : 'off'}" data-bay="${esc(b.id)}" style="--bc:${esc(b.color)}" title="${b.ready ? 'click to configure' : on ? 'needs an API key · click to configure' : 'dark · click to configure'}">
    <div class="glyph">${GLYPH[b.id] || esc(b.id.slice(0, 2).toUpperCase())}</div>
    <h3>${esc(b.name)}</h3>
    <div class="role">${esc(b.role)}${b.kind !== 'main' ? ` · ${esc(b.model || 'no model')}` : ''}</div>
    <div class="bar"><i style="width:${pct(b.usedToday, b.budget)}%"></i></div>
    <div class="statline"><span>${b.runs || 0} runs</span><span>${pct(b.usedToday, b.budget)}% day</span></div>
    <div class="gear">${(b.gears || []).map((g) => `<span class="gear-chip on">${esc(g)}</span>`).join('')}<span class="gear-chip">${!on ? 'OFF' : b.ready ? 'LIT' : 'NO KEY'}</span></div>
  </button>`;
}

function podHTML(p) {
  const working = (p.working || 0) > 0;
  const off = p.on === false;
  return `<div class="pod ${working ? 'working' : ''}" data-pod="${esc(p.id)}" style="--pc:${esc(p.color)};cursor:pointer${off ? ';opacity:.45' : ''}">
    <div class="podhead"><span class="poddot" style="opacity:${working ? 1 : 0.35}"></span><b>${esc(p.name)}</b><span class="pill ${working ? 'green' : ''}" style="margin-left:auto">${off ? 'OFF' : working ? 'WORKING' : 'IDLE'}</span></div>
    <small>${esc(p.role)}</small>
    <div class="podfoot"><span>${esc((p.tools || [])[0] || '—')}</span><span>${working ? 'attached' : `${p.runs || 0} runs`}</span></div>
  </div>`;
}

function logRow(r) {
  return `<div><span class="t">${esc(r.t)}</span><span class="${esc(r.cls)}">${esc(r.who)}</span> <span class="${r.cls === 'di' ? 'di' : ''}">${esc(r.msg)}</span></div>`;
}

const STATUS_PILL = { running: 'yellow', done: 'green', failed: 'red', stopped: '' };
function taskRow(t) {
  return `<div class="roster-row" data-task="${esc(t.id)}" style="cursor:pointer"><div style="min-width:0"><div class="pname mono" style="font-size:9.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px">${esc(t.text)}</div><div class="mono-sm" style="font-size:7px">${esc(t.bay)} · ${esc(t.mode)} · ${t.toolCalls || 0} tools · ${esc(relTime(t.createdAt))}</div></div><span class="pill ${STATUS_PILL[t.status] || ''}">${esc(String(t.status).toUpperCase())}</span></div>`;
}

export function render() {
  return `
  <div class="cmd-deck">
    <div class="cd-top">
      <div class="cd-ticker mono" id="cdTicker">ORBITAL RING 07 · LINKING…</div>
      <div class="cd-actions">
        <button class="btn" id="connectBay">${icon('plus', 13)} CONNECT BAY</button>
        <button class="btn" id="recruit">${icon('plus', 13)} RECRUIT POD</button>
        <button class="btn cyan" id="dispatch">${icon('bolt', 13)} DISPATCH SWARM</button>
      </div>
    </div>
    <div class="cd-grid">
      <section class="cd-hero">
        <i class="br tl"></i><i class="br tr"></i><i class="br bl"></i><i class="br br2"></i>
        <div class="cd-hero-head mono" id="cdSector">SECTOR // L2-ORBIT</div>
        <div id="station3d" aria-label="Live 3D station: drag to orbit, scroll to zoom, click a module or drone"></div>
        <div class="cd-hero-foot mono" id="cdVelocity">RING VELOCITY · —</div>
      </section>
      <aside class="cd-dock">
        <div class="cd-h"><h2>Docking bay deck</h2><span class="mono cd-dim" id="cdBayN">— BAYS</span></div>
        <div class="cd-chips" id="cdChips"></div>
        <div id="cdBay"><div class="empty">linking bays…</div></div>
      </aside>
    </div>
    <div class="cd-grid cd-low">
      <section class="cd-comms">
        <div class="cd-h"><h2>Station bridge comms</h2><span class="cd-dim">Live telemetry between docked bays</span><span class="pill green cd-push" id="cdComms"><i class="dot"></i>— ON COMMS</span></div>
        <div class="cd-feed" id="cdFeed"><div class="empty">waiting for the crew…</div></div>
        <form class="cd-cast" id="cdCast"><span class="mono">&gt;_</span><input class="input" id="cdCastText" placeholder="Broadcast a mission directive to the crew…" autocomplete="off"/><button class="btn cyan sm" type="submit">Broadcast</button></form>
      </section>
      <section class="cd-sys">
        <div class="cd-h"><h2>Station systems</h2><span class="mono cd-ok" id="cdSysState">—</span></div>
        <div id="cdSys"></div>
      </section>
    </div>
    <div class="cd-crewrow">
      <section class="cd-crew">
        <div class="cd-h"><h2>Crew dossiers</h2><span class="cd-dim" id="crewN">—</span><button class="btn sm cd-push" id="crewRecruit">${icon('plus', 11)} RECRUIT</button></div>
        <div class="crew-grid" id="crewGrid"><div class="empty">mustering the crew…</div></div>
      </section>
      <section class="cd-commsx">
        <div class="cd-h"><h2>COMMS</h2><span class="cd-dim">talk to one crew member · watch it work</span><span class="pill cd-push" id="commsState">IDLE</span></div>
        <div class="comms-who" id="commsWho"></div>
        <div class="comms-thread" id="commsThread"><div class="empty">pick a crew member and give it work</div></div>
        <div class="comms-workers" id="commsWorkers"></div>
        <div class="comms-appr" id="commsAppr"></div>
        <form class="cd-cast" id="commsForm"><span class="mono">&gt;_</span><input class="input" id="commsText" placeholder="Message the crew member…" autocomplete="off"/><button class="btn ghost sm" type="button" id="commsStop">STOP</button><button class="btn cyan sm" type="submit">SEND</button></form>
      </section>
    </div>
  </div>

  <div class="split">
    <div>
      <div class="panel glow-cyan">
        <div class="panel-head"><div class="ph-left"><h2>Bays</h2><span class="pill cyan" id="bayCount"><i class="dot"></i>—</span></div><div class="ph-right">click to configure · light / dark</div></div>
        <div class="panel-body"><div class="bays" id="bays"><div class="empty">linking bays…</div></div></div>
      </div>

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Sub-agent pods</h2><span class="pill green" id="podCount">—</span></div><div class="ph-right">lower deck</div></div>
        <div class="panel-body"><div class="pods" id="pods"></div></div>
      </div>

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Tasks</h2><span class="pill" id="taskCount">0</span></div><div class="ph-right">click for output</div></div>
        <div class="panel-body" id="taskList" style="max-height:260px;overflow:auto"></div>
      </div>

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Harness log</h2></div><div class="ph-right"><span class="rec"></span> LIVE</div></div>
        <div class="panel-body"><div class="logbox" id="harnessLog"><div class="di">waiting for the crew…</div></div></div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Roster</h2></div><div class="ph-right" id="rosterCount">—</div></div>
        <div class="panel-body" style="padding-top:6px">
          <div id="roster"></div>
          <button class="btn sm ghost" id="rosterAdd" style="margin-top:8px">${icon('plus', 11)} NEW SPECIALIST</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Schedules</h2></div><div class="ph-right"><button class="btn sm ghost" id="schedNew" title="new schedule">${icon('plus', 10)}</button> <button class="btn sm ghost" id="integrations">DELIVERY</button></div></div>
        <div class="panel-body" id="schedules"></div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// CANNED LINE</div>
        <p class="muted" style="font-size:11.5px;margin:5px 0 0">“A crew is not a bigger model. It is a smaller model with somewhere to put its hands.”</p>
        <div class="mono-sm" style="margin-top:8px">STATION · REV 07</div>
      </div>
    </div>
  </div>`;
}

let commsPod = null;
const stars = (n) => '★★★★★'.slice(0, Math.round(n)) + '☆☆☆☆☆'.slice(0, 5 - Math.round(n));
const avg = (a) => (a?.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const STATUS_CLS = { running: 'yellow', done: 'green', unfinished: 'yellow', failed: 'red', stopped: '', interrupted: 'red', resumed: 'cyan' };
function crewCard(p) {
  const working = (p.working || 0) > 0;
  const bay = data.bays.find((b) => b.id === p.bay);
  const proposed = (p.beliefs || []).filter((b) => b.status === 'proposed').length;
  return `<button class="crew-card ${working ? 'working' : ''} ${p.on === false ? 'off' : ''} ${commsPod === p.name ? 'sel' : ''}" data-crew="${esc(p.id)}" style="--pc:${esc(p.color || 'var(--cyan)')}">
    <div class="cc-top"><span class="cc-av">${esc(p.name.slice(0, 2).toUpperCase())}</span><div class="cc-id"><b>${esc(p.name)}</b><small>${esc(String(p.class || 'specialist').toUpperCase())}</small></div><span class="cc-lamp" title="${working ? 'live run' : 'idle'}"></span></div>
    <div class="cc-role">${esc(p.role)}</div>
    <div class="cc-meta mono"><span>${esc(bay ? bay.name : 'follows task')}</span><span>${p.runs || 0} runs</span><span class="cc-stars">${p.ratings?.length ? stars(avg(p.ratings)) : '—'}</span></div>
    <div class="cc-foot">${(p.tools || []).slice(0, 4).map((t) => `<i>${esc(t.replace(/_/g, ' '))}</i>`).join('')}${proposed ? `<em>${proposed} belief${proposed > 1 ? 's' : ''} to review</em>` : ''}</div>
  </button>`;
}
function workerRow(t, w) {
  return `<div class="wk-row"><span class="wk-kind mono">${esc(w.kind.toUpperCase())}</span><b>${esc(w.pod)}</b><span class="wk-p">${esc(w.prompt.slice(0, 90))}</span><span class="pill ${STATUS_CLS[w.status] || ''}">${esc(w.status.toUpperCase())}</span>${w.status === 'running' ? `<button class="btn ghost sm" data-wstop="${esc(t.id)}|${esc(w.id)}">INTERRUPT</button>` : ['interrupted', 'failed', 'stopped', 'unfinished'].includes(w.status) ? `<button class="btn ghost sm" data-wresume="${esc(t.id)}|${esc(w.id)}">RESUME</button>` : ''}</div>`;
}
function paintCrew() {
  const pods = data.pods || [];
  if (!commsPod || !pods.some((p) => p.name === commsPod)) commsPod = (pods.find((p) => p.on !== false) || {}).name || null;
  $('#crewN').textContent = `${pods.length} aboard · ${pods.filter((p) => (p.working || 0) > 0).length} live`;
  $('#crewGrid').innerHTML = pods.map(crewCard).join('') || '<div class="empty">no crew yet · recruit one</div>';
  $('#commsWho').innerHTML = pods.filter((p) => p.on !== false).map((p) => `<button class="cd-chip ${p.name === commsPod ? 'on' : ''}" data-cpick="${esc(p.name)}" style="--bc:${esc(p.color || 'var(--cyan)')}"><i></i>${esc(p.name)}</button>`).join('');
  const t = data.tasks.find((x) => x.pod === commsPod);
  const st = $('#commsState');
  st.textContent = t ? String(t.status).toUpperCase() : 'IDLE';
  st.className = `pill cd-push ${t ? STATUS_CLS[t.status] || '' : ''}`;
  $('#commsStop').disabled = !(t && t.status === 'running');
  $('#commsStop').dataset.task = t?.id || '';
  const lines = data.log.filter((r) => String(r.who).toLowerCase() === String(commsPod).toLowerCase()).slice(0, 4).reverse();
  $('#commsThread').innerHTML = t ? `
    <div class="ct-you"><span class="mono">YOU</span>${esc(t.text)}</div>
    <div class="ct-them"><span class="mono">${esc(String(commsPod).toUpperCase())} · ${t.toolCalls || 0} TOOLS · ${esc(relTime(t.createdAt))}</span>
      <div class="md">${t.output ? renderMarkdown(String(t.output).slice(0, 5000)) : t.status === 'running' ? '<span class="muted">working…</span>' : `<span class="muted">${esc(t.error || 'no output')}</span>`}</div>
      ${lines.length ? `<div class="ct-log mono">${lines.map((r) => `<div>· ${esc(r.msg)}</div>`).join('')}</div>` : ''}
      ${['done', 'unfinished'].includes(t.status) ? `<div class="ct-rate">rate this work <span>${[1, 2, 3, 4, 5].map((n) => `<button data-rate="${esc(t.id)}|${n}" class="${(t.rating || 0) >= n ? 'on' : ''}">★</button>`).join('')}</span></div>` : ''}
    </div>` : '<div class="empty">no work for this crew member yet · send it a message</div>';
  const run = t && t.workers?.length ? t : data.tasks.find((x) => x.workers?.length && x.status === 'running');
  $('#commsWorkers').innerHTML = run?.workers?.length ? `<div class="cd-mk mono">WORKER TREE · ${esc(run.id)}</div>${run.workers.map((w) => workerRow(run, w)).join('')}` : '';
  $('#commsAppr').innerHTML = (data.approvals || []).map((a) => `<div class="appr"><span class="mono">APPROVE?</span><b>${esc(a.actor)}</b> wants <b>${esc(a.tool)}</b><small>${esc(String(a.detail).slice(0, 160))}</small><button class="btn sm" data-appr="${esc(a.id)}|1">ALLOW</button><button class="btn ghost sm" data-appr="${esc(a.id)}|0">DENY</button></div>`).join('');
}

function dossierModal(ctx, p) {
  const tools = data?.tools || [];
  const beliefs = p.beliefs || [];
  modal(`
    <div class="kicker">// DOSSIER · ${esc(p.name.toUpperCase())}</div>
    <h2 style="margin-top:4px">${esc(p.name)} <small class="muted" style="font-size:12px">${p.runs || 0} runs${p.ratings?.length ? ` · ${stars(avg(p.ratings))}` : ''}</small></h2>
    <div class="form-grid" style="margin-top:10px">
      <div class="field"><label>Class</label><input class="input" id="dClass" value="${esc(p.class || '')}" placeholder="engineer, researcher, analyst…"/></div>
      <div class="field"><label>Role</label><input class="input" id="dRole" value="${esc(p.role || '')}"/></div>
      <div class="field"><label>Pinned model (bay)</label><select class="select" id="dBay"><option value="">follows the task's bay</option>${data.bays.map((b) => `<option value="${esc(b.id)}" ${p.bay === b.id ? 'selected' : ''}>${esc(b.name)}${b.ready ? '' : ' · not ready'}</option>`).join('')}</select></div>
      <div class="field"><label>Model id on that bay</label><input class="input" id="dModel" value="${esc(p.model || '')}" placeholder="blank = the bay's default"/></div>
    </div>
    <div class="field" style="margin-top:8px"><label>Personality</label><textarea class="input" id="dPers" placeholder="How it talks and works">${esc(p.personality || '')}</textarea></div>
    <div class="field" style="margin-top:8px"><label>Loadout</label><div class="grid-2">${tools.map((t) => `<label class="check"><input type="checkbox" data-dtool="${esc(t)}" ${(p.tools || []).includes(t) ? 'checked' : ''}/><span><b>${esc(t)}</b></span></label>`).join('')}</div></div>
    <div class="field" style="margin-top:8px"><label>What it believes about you</label>
      <div id="dBeliefs">${beliefs.length ? beliefs.map((b) => `<div class="belief ${esc(b.status)}"><span>${esc(b.text)}</span><em>${esc(b.status)}</em>${b.status !== 'accepted' ? `<button class="btn sm" data-bel="${esc(b.id)}|accepted">ACCEPT</button>` : ''}${b.status !== 'struck' ? `<button class="btn ghost sm" data-bel="${esc(b.id)}|struck">STRIKE</button>` : ''}<button class="btn ghost sm" data-bel="${esc(b.id)}|delete">×</button></div>`).join('') : '<div class="muted" style="font-size:11px">none yet · agents propose beliefs as they learn how you work</div>'}</div>
      <div style="display:flex;gap:6px;margin-top:6px"><input class="input" id="dNewBelief" placeholder="Add one yourself, e.g. prefers working demos over specs"/><button class="btn sm" id="dAddBelief">ADD</button></div>
    </div>
    <div class="m-actions"><button class="btn ghost" data-close>Close</button><button class="btn" id="dComms">OPEN COMMS</button><button class="btn cyan" id="dSave">SAVE DOSSIER</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const post = (patch) => ctx.api.post(`/api/pods/${encodeURIComponent(p.id)}`, patch);
      card.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-bel]');
        if (!b) return;
        const [id, status] = b.dataset.bel.split('|');
        try { const r = await post({ belief: { id, status } }); close(); refresh(ctx).then(() => dossierModal(ctx, r.pod)); } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      });
      $('#dAddBelief', card).onclick = async () => {
        const v = $('#dNewBelief', card).value.trim();
        if (!v) return;
        try { const r = await post({ addBelief: v }); close(); refresh(ctx).then(() => dossierModal(ctx, r.pod)); } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      };
      $('#dComms', card).onclick = () => { commsPod = p.name; close(); paintCrew(); $('#commsText')?.focus(); };
      $('#dSave', card).onclick = async () => {
        try {
          await post({ class: $('#dClass', card).value.trim(), role: $('#dRole', card).value.trim(), bay: $('#dBay', card).value, model: $('#dModel', card).value.trim(), personality: $('#dPers', card).value.trim(), tools: $$('[data-dtool]', card).filter((c) => c.checked).map((c) => c.dataset.dtool) });
          toast('dossier saved', { title: 'CREW' });
          close();
          refresh(ctx);
        } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      };
    }
  });
}

let selBay = null;
const gb = (b) => (b / 1073741824).toFixed(1);
function meter(label, val, frac, cls = '') {
  const f = Math.max(0, Math.min(1, frac || 0));
  return `<div class="cd-meter ${cls}"><div class="cd-mrow"><span>${esc(label)}</span><b class="mono">${esc(val)}</b></div><div class="cd-track"><i style="width:${(f * 100).toFixed(1)}%"></i></div></div>`;
}
function paintDeck() {
  const d = data, sys = d.sys || {}, core = sys.core;
  const ready = d.bays.filter((b) => b.ready).length;
  $('#cdTicker').textContent = `ORBITAL RING 07 · ${d.pods.length} AGENTS DOCKED · ${d.live} LIVE RUNS · ${d.toolRate} TOOL CALLS/MIN`;
  $('#cdSector').innerHTML = `SECTOR // L2-ORBIT <i class="dot ${ready ? 'on' : ''}"></i> BAYS LIT ${ready}/${d.bays.length}`;
  $('#cdVelocity').textContent = `RING VELOCITY · ${d.toolRate}/MIN · ENGINE ${String(sys.engine?.state || 'idle').toUpperCase()}`;
  $('#cdBayN').textContent = `${d.bays.length} CREW BAYS`;
  if (!selBay || !d.bays.some((b) => b.id === selBay)) selBay = (d.bays.find((b) => b.working) || d.bays.find((b) => b.ready) || d.bays[0] || {}).id;
  $('#cdChips').innerHTML = d.bays.map((b, i) => `<button class="cd-chip ${b.id === selBay ? 'on' : ''} ${b.working ? 'working' : ''}" data-sel="${esc(b.id)}" style="--bc:${esc(b.color)}" title="${esc(b.name)}"><i></i>${String(i + 1).padStart(2, '0')}</button>`).join('');
  const b = d.bays.find((x) => x.id === selBay);
  if (b) {
    const i = d.bays.indexOf(b) + 1;
    const state = b.on === false ? 'DARK' : !b.ready ? 'NO KEY' : b.working ? 'WORKING' : 'LIT';
    const mine = d.log.filter((r) => `${r.who} ${r.msg}`.toLowerCase().includes(b.name.toLowerCase()) || String(r.who).toLowerCase().includes(b.id)).slice(0, 4);
    const rows = (mine.length ? mine : d.log.slice(0, 3));
    $('#cdBay').innerHTML = `
      <div class="cd-card" style="--bc:${esc(b.color)}">
        <div class="cd-card-k mono">BAY ${String(i).padStart(2, '0')} · ${esc(String(b.role || '').toUpperCase())}<span class="cd-state ${b.working ? 'hot' : ''}">${state}</span></div>
        <div class="cd-who"><span class="cd-av">${GLYPH[b.id] || esc(b.id.slice(0, 2).toUpperCase())}</span><div><h3>${esc(b.name)}</h3><div class="mono cd-dim">${esc(b.kind === 'main' ? 'Duet engine host' : b.model || 'no model')} · ${esc(b.role || '')}</div></div></div>
      </div>
      <div class="cd-tiles">
        <div><span>RUNS</span><b>${b.runs || 0}</b></div>
        <div><span>BUDGET</span><b>${pct(b.usedToday, b.budget)}%</b></div>
        <div><span>TOKENS</span><b>${fmtK(b.usedToday)}</b></div>
      </div>
      <div class="cd-mission mono"><div class="cd-mk">MISSION // ${b.working ? 'ACTIVE' : 'STANDBY'}</div>${rows.length ? rows.map((r) => `<div>&gt; ${esc(r.msg)}</div>`).join('') : '<div class="cd-dim">no traffic yet</div>'}</div>
      <div class="cd-tags">${(b.gears || []).map((g) => `<span>${esc(g)}</span>`).join('')}</div>
      <div class="cd-btns"><button class="btn cd-go" data-dbay="${esc(b.id)}" ${b.ready ? '' : 'disabled'}>${icon('bolt', 12)} DISPATCH TO BAY</button><button class="btn ghost" data-bay="${esc(b.id)}">Configure</button></div>`;
  }
  const feed = d.log.slice(0, 4); // the harness log is newest first
  $('#cdFeed').innerHTML = feed.length ? feed.map((r) => `<div class="cd-row"><span class="cd-who2 mono ${esc(r.cls)}">${esc(r.who)}</span><span class="cd-msg">${esc(r.msg)}</span><span class="cd-t mono">${esc(r.t)}</span></div>`).join('') : '<div class="empty">waiting for the crew…</div>';
  $('#cdComms').innerHTML = `<i class="dot"></i>${ready} BAYS ON COMMS`;
  const local = d.bays.find((x) => x.id === 'local');
  const parts = [];
  if (core) {
    parts.push(meter('GPU expert pool', `${core.vram_used_gb.toFixed(1)} / ${core.vram_total_gb.toFixed(0)} GB`, core.vram_used_gb / core.vram_total_gb, 'warm'));
    const h = core.hits + core.misses;
    parts.push(meter('Expert cache hits', h ? `${((core.hits / h) * 100).toFixed(1)}%` : '—', h ? core.hits / h : 0));
    parts.push(meter('Experts in VRAM', `${core.expert_slots} / ${core.experts_total}`, core.expert_slots / core.experts_total, 'violet'));
    const sc = core.state_cache;
    if (sc) parts.push(meter('Agent states · RAM / SSD', `${sc.ram_states} · ${sc.ram_gb} GB / ${sc.ssd_states} · ${sc.ssd_gb} GB`, (sc.hits_ram + sc.hits_ssd) / Math.max(1, sc.hits_ram + sc.hits_ssd + sc.misses)));
  } else parts.push(meter('Duet engine', sys.engine?.state === 'loading' ? 'loading…' : 'no model loaded', 0));
  if (sys.ramTotal) parts.push(meter('System RAM', `${gb(sys.ramUsed)} / ${gb(sys.ramTotal)} GB`, sys.ramUsed / sys.ramTotal, 'violet'));
  if (local) parts.push(meter('Local model budget', `${fmtK(local.usedToday)} / ${fmtK(local.budget)}`, local.budget ? local.usedToday / local.budget : 0, 'warm'));
  $('#cdSys').innerHTML = parts.join('') + (sys.engine?.model ? `<div class="cd-mrow cd-model"><span>Loaded model</span><b class="mono" title="${esc(sys.engine.model)}">${esc(sys.engine.model)}</b></div>` : '');
  $('#cdSysState').textContent = sys.engine?.state === 'failed' ? 'ENGINE FAULT' : 'ALL NOMINAL';
}

function paint() {
  if (!data || !document.getElementById('bays')) return;
  paintDeck();
  paintCrew();
  $('#bays').innerHTML = data.bays.map((b) => bayHTML(b, b.working)).join('');
  $('#bayCount').innerHTML = `<i class="dot"></i>${data.bays.filter((b) => b.ready).length}`;
  $('#pods').innerHTML = data.pods.map(podHTML).join('');
  const working = data.pods.filter((p) => (p.working || 0) > 0).length;
  $('#podCount').textContent = `${working} working`;
  $('#roster').innerHTML = data.pods.map((r) => `<div class="roster-row"><div class="who"><span class="ri" style="--rc:${esc(r.color)}">${esc(r.name.slice(0, 2).toUpperCase())}</span><div><div class="pname mono" style="font-size:9.5px">${esc(r.name)}</div><div class="mono-sm" style="font-size:7px">${esc(r.role)}</div></div></div><span class="pill">${r.runs || 0} RUNS</span></div>`).join('');
  $('#rosterCount').textContent = `${data.pods.length} agents`;
  $('#schedules').innerHTML = data.schedules.length ? data.schedules.map((s) => `<div class="roster-row"><div data-sched-edit="${esc(s.id)}" style="cursor:pointer"><div class="pname mono" style="font-size:9.5px">${esc(s.name)}${s.running ? ' · running' : ''}</div><div class="mono-sm" style="font-size:7px">${esc(s.when)} · ${esc(s.to)}${s.lastStatus === 'error' ? ' · last run failed' : ''}</div></div><span class="pill ${s.active ? 'green' : ''}" data-sched="${esc(s.id)}" style="cursor:pointer">${s.active ? 'ARMED' : 'PAUSED'}</span></div>`).join('') : '<div class="empty">no schedules</div>';
  $('#taskCount').textContent = String(data.tasks.length);
  $('#taskList').innerHTML = data.tasks.length ? data.tasks.slice(0, 20).map(taskRow).join('') : '<div class="empty" style="padding:14px">No tasks yet. Dispatch one.</div>';
  paintLog(data.log);
}

function paintLog(rows) {
  const box = document.getElementById('harnessLog');
  if (!box) return;
  box.innerHTML = rows.length ? rows.map(logRow).join('') : '<div class="di">waiting for the crew…</div>';
}

async function refresh(ctx) {
  data = await ctx.api.get('/api/station');
  // Only the local engine and connected cloud bays are part of the station; the rest wait behind + CONNECT.
  data.allBays = data.bays;
  data.bays = data.bays.filter((b) => b.kind === 'main' || b.ready);
  station3d?.update(data);
  paint();
}

/* ------------------------------------------------------------------ modals */
function bayModal(ctx, b) {
  const isMain = b.kind === 'main';
  modal(`
    <div class="kicker">// BAY · ${esc(b.name.toUpperCase())}</div>
    <h2 style="margin-top:4px">${esc(b.name)} <span class="pill ${b.ready ? 'green' : 'yellow'}" style="vertical-align:middle">${b.ready ? 'READY' : b.on ? 'NEEDS KEY' : 'DARK'}</span></h2>
    <p>${isMain ? 'The local bay runs on the engine set in Models → Connection (or the Duet engine host).' : 'Calls go straight from this PC to the provider with your key. The key stays in the local data folder.'}</p>
    ${b.cli ? `<p><b>Connected through ${esc(b.cli.via)}</b> with the subscription you are signed in to. No key needed.</p>` : ''}
    ${b.cli && b.id === 'grok' ? `<p><button class="btn sm ghost" id="bSign">SIGN IN AGAIN</button> <span class="mono-sm" id="bSignOut">only when the login has run out</span></p>` : ''}
    <label class="check" style="margin-top:8px"><input type="checkbox" id="bOn" ${b.on ? 'checked' : ''}/><span><b>Lit</b><small>a dark bay takes no work</small></span></label>
    ${isMain ? '' : `
    <div class="field" style="margin-top:10px"><label>API key ${b.hasKey ? `<span style="color:var(--dim)">(saved ${esc(b.keyHint)} · leave empty to keep)</span>` : ''}</label><input class="input" id="bKey" type="password" autocomplete="off" placeholder="${b.hasKey ? '••••••••' : 'paste the key'}"/></div>
    <div class="form-grid" style="margin-top:8px">
      <div class="field"><label>Model</label><input class="input" id="bModel" list="bModels" value="${esc(b.cli ? b.cli.model : b.model || '')}" spellcheck="false"/><datalist id="bModels"></datalist></div>
      <div class="field"><label>Base URL</label><input class="input" id="bUrl" value="${esc(b.baseUrl || '')}" spellcheck="false"/></div>
    </div>
    <button class="btn sm ghost" id="bFetch" style="margin-top:8px">${icon('refresh', 11)} FETCH MODELS</button> <span class="mono-sm" id="bFetchOut"></span>`}
    <div class="field" style="margin-top:10px"><label>Daily token budget <span style="color:var(--dim)">(background work stops past it; 0 = none)</span></label><input class="input" id="bBudget" type="number" step="10000" value="${b.budget || 0}"/></div>
    <div class="mono-sm" style="margin-top:6px">USED TODAY · ${fmtInt(b.usedToday)} tok · ${b.runs || 0} runs</div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="bSave">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const sign = $('#bSign', card), said = $('#bSignOut', card);
      if (sign) sign.onclick = async () => {
        sign.disabled = true; said.textContent = 'asking for the page…';
        try {
          const { url } = await ctx.api.post('/api/premium/signin', {});
          if (!/^https:\/\//.test(url)) throw new Error('no page came back');
          said.innerHTML = `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open this page and sign in</a> · <span id="bSignDone">waiting</span>`;
          for (let i = 0; i < 180 && said.isConnected; i++) { await new Promise((r) => setTimeout(r, 5000)); const s = await ctx.api.get('/api/premium/signin'); if (!s.waiting) { $('#bSignDone', card).textContent = s.signedIn ? 'signed in' : 'not signed in, try again'; break; } }
        } catch (err) { said.textContent = err.message; }
        sign.disabled = false;
      };
      const fetchBtn = $('#bFetch', card);
      if (fetchBtn) fetchBtn.onclick = async () => {
        const out = $('#bFetchOut', card);
        out.textContent = 'asking…';
        try {
          // save a newly typed key first so the provider can be asked
          const key = $('#bKey', card).value.trim();
          if (key) await ctx.api.post(`/api/bays/${b.id}`, { apiKey: key, baseUrl: $('#bUrl', card).value.trim() });
          const r = await ctx.api.get(`/api/bays/${b.id}/models`);
          $('#bModels', card).innerHTML = r.models.map((m) => `<option value="${esc(m)}">`).join('');
          out.textContent = r.models.length ? `${r.models.length} models · pick in the Model field` : 'no models returned';
        } catch (err) { out.textContent = err.message; }
      };
      $('#bSave', card).onclick = async () => {
        const patch = { on: $('#bOn', card).checked, budget: Number($('#bBudget', card).value) || 0 };
        if (!isMain) {
          const key = $('#bKey', card).value.trim();
          if (key) patch.apiKey = key;
          patch.model = $('#bModel', card).value.trim();
          patch.baseUrl = $('#bUrl', card).value.trim();
        }
        try {
          await ctx.api.post(`/api/bays/${b.id}`, patch);
          close();
          toast(`${b.name} ${patch.on ? 'saved' : 'dark'}`, { title: 'BAY' });
          refresh(ctx);
        } catch (err) { toast(err.message, { title: 'BAY', err: true }); }
      };
    }
  });
}

function dispatchModal(ctx, preset = {}) {
  const bays = data?.bays || [];
  const opts = (sel) => bays.map((b) => `<option value="${esc(b.id)}" ${b.ready ? '' : 'disabled'} ${b.id === sel ? 'selected' : ''}>${esc(b.name)}${b.ready ? '' : ' · not ready'}</option>`).join('');
  const firstReady = (bays.find((b) => b.ready) || {}).id;
  modal(`
    <div class="kicker">// STATION · DISPATCH${preset.pod ? ` · POD ${esc(preset.pod.toUpperCase())}` : ''}</div>
    <h2 style="margin-top:4px">Give the crew a task</h2>
    <p>It runs in the background on real tools. Watch it in the harness log; the result lands in Tasks.</p>
    <div class="field" style="margin-top:10px"><label>Task</label><textarea class="input" id="taskText" placeholder="e.g. profile the matrix export and find slow settings"></textarea></div>
    <div class="form-grid" style="margin-top:10px">
      <div class="field"><label>Owner bay</label><select class="select" id="taskBay">${opts(firstReady)}</select></div>
      <div class="field"><label>Mode</label><select class="select" id="taskMode" ${preset.pod ? 'disabled' : ''}><option value="supervised">supervised</option><option value="architect">architect (premium plans, local works)</option><option value="debate">debate</option><option value="pipeline">pipeline</option></select></div>
      <div class="field" id="bay2Wrap" style="display:none"><label>Second bay (critic)</label><select class="select" id="taskBay2">${opts(bays.find((b) => b.ready && b.id !== firstReady)?.id)}</select></div>
    </div>
    <div class="mono-sm" style="margin-top:8px" id="modeNote">one agent with tools, start to finish</div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="taskGo">${icon('bolt', 12)} DISPATCH</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const NOTES = { supervised: 'one agent with tools, start to finish', architect: 'Claude or Gemini plans, your local agent does the work, the other one reviews it', debate: 'first bay answers, the second critiques, the first revises', pipeline: 'builder → tester → docs pods, each sees the last stage' };
      $('#taskMode', card).onchange = (e) => {
        $('#bay2Wrap', card).style.display = e.target.value === 'debate' ? '' : 'none';
        $('#modeNote', card).textContent = NOTES[e.target.value];
      };
      $('#taskGo', card).onclick = async () => {
        const text = $('#taskText', card).value.trim();
        if (!text) { toast('write the task first', { title: 'STATION', err: true }); return; }
        const body = { text, bay: $('#taskBay', card).value, mode: preset.pod ? 'supervised' : $('#taskMode', card).value, pod: preset.pod || undefined };
        if (body.mode === 'debate') body.bay2 = $('#taskBay2', card).value;
        try {
          const r = await ctx.api.post('/api/dispatch', body);
          close();
          toast(`dispatched · ${r.task.id}`, { title: 'STATION' });
          refresh(ctx);
        } catch (err) { toast(err.message, { title: 'DISPATCH', err: true }); }
      };
      setTimeout(() => $('#taskText', card)?.focus(), 50);
    }
  });
}

function podModal(ctx, p) {
  modal(`
    <div class="kicker">// POD · ${esc(p.name.toUpperCase())}</div>
    <h2 style="margin-top:4px">${esc(p.name)}</h2>
    <p>${esc(p.role)}</p>
    <div class="mono-sm" style="margin-top:8px">TOOLS</div>
    <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:6px">${(p.tools || []).map((t) => `<span class="tag on">${esc(t)}</span>`).join('') || '<span class="tag">none</span>'}</div>
    <div class="mono-sm" style="margin-top:10px">${p.runs || 0} RUNS · ${(p.working || 0) > 0 ? 'WORKING NOW' : 'IDLE'}</div>
    <label class="check" style="margin-top:10px"><input type="checkbox" id="pOn" ${p.on !== false ? 'checked' : ''}/><span><b>On duty</b><small>an off pod cannot be spawned</small></span></label>
    <div class="m-actions"><button class="btn ghost" id="pDel" style="margin-right:auto">REMOVE</button><button class="btn ghost" data-close>Close</button><button class="btn cyan" id="pGo">${icon('bolt', 12)} DISPATCH TO THIS POD</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#pOn', card).onchange = async (e) => {
        try { await ctx.api.post(`/api/pods/${p.id}`, { on: e.target.checked }); refresh(ctx); } catch (err) { toast(err.message, { title: 'POD', err: true }); }
      };
      $('#pDel', card).onclick = async () => {
        try { await ctx.api.del(`/api/pods/${p.id}`); close(); toast(`${p.name} removed`, { title: 'STATION' }); refresh(ctx); } catch (err) { toast(err.message, { title: 'POD', err: true }); }
      };
      $('#pGo', card).onclick = () => { close(); dispatchModal(ctx, { pod: p.name }); };
    }
  });
}

function recruitModal(ctx) {
  const tools = data?.tools || [];
  const defaults = new Set(['read_file', 'write_file', 'list_dir', 'run_command', 'web_search', 'fetch_url']);
  modal(`
    <div class="kicker">// STATION · RECRUIT</div>
    <h2 style="margin-top:4px">A new specialist</h2>
    <p>Name it, give it one job and its tools, and it gets its own pod.</p>
    <div class="field" style="margin-top:10px"><label>Name</label><input class="input" id="podName" placeholder="e.g. archivist" /></div>
    <div class="field" style="margin-top:8px"><label>Role</label><input class="input" id="podRole" placeholder="e.g. indexes old runs and answers from them" /></div>
    <div class="mono-sm" style="margin-top:10px">TOOLS</div>
    <div class="grid-2" style="margin-top:6px">${tools.map((t) => `<label class="check"><input type="checkbox" data-tool="${esc(t)}" ${defaults.has(t) ? 'checked' : ''}/><span><b>${esc(t)}</b></span></label>`).join('')}</div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn magenta" id="podGo">${icon('plus', 12)} RECRUIT</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#podGo', card).onclick = async () => {
        const body = { name: $('#podName', card).value.trim(), role: $('#podRole', card).value.trim(), tools: $$('[data-tool]', card).filter((c) => c.checked).map((c) => c.dataset.tool) };
        try {
          const r = await ctx.api.post('/api/pods', body);
          close();
          toast(`${r.pod.name} joined the crew`, { title: 'STATION' });
          refresh(ctx);
        } catch (err) { toast(err.message, { title: 'RECRUIT', err: true }); }
      };
    }
  });
}

function taskModal(ctx, id) {
  const t = data?.tasks.find((x) => x.id === id);
  if (!t) return;
  modal(`
    <div class="kicker">// TASK · ${esc(t.id)} · ${esc(t.mode.toUpperCase())}</div>
    <h2 style="margin-top:4px">${esc(t.text.slice(0, 120))}</h2>
    <p>${esc(t.bay)} · ${t.toolCalls || 0} tool calls · ${esc(relTime(t.createdAt))}${t.usage ? ` · ${fmtInt((t.usage.prompt_tokens || 0) + (t.usage.completion_tokens || 0))} tok` : ''} · <span class="pill ${STATUS_PILL[t.status] || ''}">${esc(t.status.toUpperCase())}</span></p>
    ${t.error ? `<p style="color:var(--red)">${esc(t.error)}</p>` : ''}
    ${(t.steps || []).map((s) => `<div class="mono-sm" style="margin-top:10px;color:var(--pink)">// ${esc(String(s.who).toUpperCase())}</div><div class="md" style="font-size:12px">${renderMarkdown(String(s.text || '').slice(0, 6000))}</div>`).join('')}
    <div class="mono-sm" style="margin-top:10px;color:var(--cyan)">// RESULT</div>
    <div class="md" style="font-size:12.5px;max-height:340px;overflow:auto">${t.output ? renderMarkdown(t.output) : '<span class="muted">no output yet</span>'}</div>
    <div class="m-actions">${t.status === 'running' ? `<button class="btn magenta" id="tStop">${icon('pause', 12)} STOP</button>` : ''}<button class="btn ghost" data-close>Close</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const stop = $('#tStop', card);
      if (stop) stop.onclick = async () => {
        try { await ctx.api.post(`/api/tasks/${t.id}/stop`); close(); toast('stopping', { title: 'TASK' }); refresh(ctx); } catch (err) { toast(err.message, { title: 'TASK', err: true }); }
      };
    }
  });
}

function scheduleModal(ctx, s = {}) {
  const bays = data?.bays || [];
  const isNew = !s.id;
  modal(`
    <div class="kicker">// SCHEDULE${isNew ? ' · NEW' : ` · ${esc(s.when)}`}</div>
    <h2 style="margin-top:4px">${isNew ? 'A new schedule' : esc(s.name)}</h2>
    ${s.lastRun ? `<p>last run ${esc(relTime(s.lastRun))} · ${esc(s.lastStatus || '')}${s.lastResult ? ` — ${esc(String(s.lastResult).slice(0, 160))}` : ''}</p>` : '<p>Runs a crew task (or an evolution trial) and delivers the result.</p>'}
    <div class="form-grid" style="margin-top:10px">
      <div class="field"><label>Name</label><input class="input" id="sName" value="${esc(s.name || 'New schedule')}"/></div>
      <div class="field"><label>When</label><select class="select" id="sKind">${['daily', 'weekdays', 'every'].map((k) => `<option ${s.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
      <div class="field" id="sTimeWrap"><label>Time</label><input class="input" id="sTime" type="time" value="${esc(s.time || '09:00')}"/></div>
      <div class="field" id="sEveryWrap"><label>Every (minutes)</label><input class="input" id="sEvery" type="number" min="5" value="${s.every || 60}"/></div>
      <div class="field"><label>Action</label><select class="select" id="sAction"><option value="task" ${s.action !== 'evolve' ? 'selected' : ''}>crew task</option><option value="evolve" ${s.action === 'evolve' ? 'selected' : ''}>evolution trial</option></select></div>
      <div class="field"><label>Bay</label><select class="select" id="sBay">${bays.map((b) => `<option value="${esc(b.id)}" ${(s.bay || 'local') === b.id ? 'selected' : ''}>${esc(b.name)}${b.ready ? '' : ' · not ready'}</option>`).join('')}</select></div>
      <div class="field"><label>Deliver to</label><select class="select" id="sTo">${['local', 'telegram', 'discord'].map((k) => `<option ${s.to === k ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
    </div>
    <div class="field" style="margin-top:8px"><label>Task</label><textarea class="input" id="sTask" placeholder="what the crew should do">${esc(s.task || '')}</textarea></div>
    <label class="check" style="margin-top:8px"><input type="checkbox" id="sActive" ${s.active ? 'checked' : ''}/><span><b>Armed</b><small>paused schedules never run</small></span></label>
    <div class="m-actions">${isNew ? '' : `<button class="btn ghost" id="sDel" style="margin-right:auto">DELETE</button><button class="btn ghost" id="sRun">${icon('play', 11)} RUN NOW</button>`}<button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="sSave">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const kind = () => {
        const k = $('#sKind', card).value;
        $('#sTimeWrap', card).style.display = k === 'every' ? 'none' : '';
        $('#sEveryWrap', card).style.display = k === 'every' ? '' : 'none';
      };
      $('#sKind', card).onchange = kind;
      kind();
      $('#sSave', card).onclick = async () => {
        const body = { id: s.id, name: $('#sName', card).value.trim(), kind: $('#sKind', card).value, time: $('#sTime', card).value, every: Number($('#sEvery', card).value), action: $('#sAction', card).value, bay: $('#sBay', card).value, to: $('#sTo', card).value, task: $('#sTask', card).value, active: $('#sActive', card).checked };
        try { await ctx.api.post('/api/schedules', body); close(); toast('schedule saved', { title: 'SCHEDULE' }); refresh(ctx); } catch (err) { toast(err.message, { title: 'SCHEDULE', err: true }); }
      };
      const run = $('#sRun', card);
      if (run) run.onclick = async () => {
        try { await ctx.api.post(`/api/schedules/${s.id}/run`); close(); toast(`${s.name} started · watch the harness log`, { title: 'SCHEDULE' }); refresh(ctx); } catch (err) { toast(err.message, { title: 'SCHEDULE', err: true }); }
      };
      const del = $('#sDel', card);
      if (del) del.onclick = async () => {
        try { await ctx.api.del(`/api/schedules/${s.id}`); close(); toast('schedule deleted', { title: 'SCHEDULE' }); refresh(ctx); } catch (err) { toast(err.message, { title: 'SCHEDULE', err: true }); }
      };
    }
  });
}

function integrationsModal(ctx) {
  const i = data?.integrations || { telegram: {}, discord: {} };
  modal(`
    <div class="kicker">// SCHEDULES · DELIVERY</div>
    <h2 style="margin-top:4px">Where results go</h2>
    <p>Schedules and agents can post to a Telegram bot or a Discord webhook. Keys stay in the local data folder; leave a field empty to keep what is saved.</p>
    <div class="mono-sm" style="margin-top:10px;color:var(--cyan)">TELEGRAM ${i.telegram.configured ? '· SET' : ''}</div>
    <div class="form-grid" style="margin-top:6px">
      <div class="field"><label>Bot token ${i.telegram.tokenHint ? `<span style="color:var(--dim)">(${esc(i.telegram.tokenHint)})</span>` : ''}</label><input class="input" id="tgToken" type="password" autocomplete="off" placeholder="123456:ABC…"/></div>
      <div class="field"><label>Chat id</label><input class="input" id="tgChat" value="${esc(i.telegram.chatId || '')}" placeholder="e.g. 123456789"/></div>
    </div>
    <button class="btn sm ghost" data-test="telegram" style="margin-top:6px">SEND TEST</button>
    <div class="mono-sm" style="margin-top:12px;color:var(--magenta)">DISCORD ${i.discord.configured ? '· SET' : ''}</div>
    <div class="field" style="margin-top:6px"><label>Webhook URL ${i.discord.hint ? `<span style="color:var(--dim)">(${esc(i.discord.hint)})</span>` : ''}</label><input class="input" id="dcHook" type="password" autocomplete="off" placeholder="https://discord.com/api/webhooks/…"/></div>
    <button class="btn sm ghost" data-test="discord" style="margin-top:6px">SEND TEST</button>
    <div class="m-actions"><button class="btn ghost" data-close>Close</button><button class="btn cyan" id="intSave">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const save = async () => {
        const patch = { telegram: { chatId: $('#tgChat', card).value.trim() } };
        const tok = $('#tgToken', card).value.trim();
        if (tok) patch.telegram.token = tok;
        const hook = $('#dcHook', card).value.trim();
        if (hook) patch.discord = { webhook: hook };
        data.integrations = await ctx.api.post('/api/integrations', patch);
      };
      $('#intSave', card).onclick = async () => {
        try { await save(); close(); toast('delivery saved', { title: 'SCHEDULES' }); } catch (err) { toast(err.message, { title: 'DELIVERY', err: true }); }
      };
      $$('[data-test]', card).forEach((b) => b.onclick = async () => {
        try {
          await save();
          await ctx.api.post('/api/integrations/test', { target: b.dataset.test });
          toast(`test sent to ${b.dataset.test}`, { title: 'DELIVERY' });
        } catch (err) { toast(err.message, { title: 'DELIVERY', err: true }); }
      });
    }
  });
}

/* ------------------------------------------------------------------- mount */
let station3d = null;
export function mount(el, ctx) {
  data = null;
  import('../station3d.js').then(({ mountStation3D }) => {
    const box = document.getElementById('station3d');
    if (!box) return;
    station3d = mountStation3D(box, {
      onBay: (id) => { const b = data?.bays.find((x) => x.id === id); if (b) bayModal(ctx, b); },
      onPod: (id) => { const p = data?.pods.find((x) => x.id === id); if (p) dossierModal(ctx, p); },
    });
    if (data) station3d.update(data);
  }).catch((e) => console.warn('station3d', e));
  ctx.state.cleanup.push(() => { station3d?.dispose(); station3d = null; });
  const stopPoll = every(2000, () => refresh(ctx));
  ctx.state.cleanup.push(stopPoll);

  el.addEventListener('click', async (e) => {
    const crew = e.target.closest('[data-crew]');
    if (crew && data) { const p = data.pods.find((x) => x.id === crew.dataset.crew); if (p) dossierModal(ctx, p); return; }
    const cp = e.target.closest('[data-cpick]');
    if (cp) { commsPod = cp.dataset.cpick; if (data) paintCrew(); return; }
    const act = e.target.closest('[data-wstop],[data-wresume],[data-rate],[data-appr]');
    if (act) {
      try {
        if (act.dataset.wstop) { const [t, w] = act.dataset.wstop.split('|'); await ctx.api.post(`/api/tasks/${t}/workers/${w}/stop`, {}); toast('worker interrupted', { title: 'CREW' }); }
        if (act.dataset.wresume) { const [t, w] = act.dataset.wresume.split('|'); await ctx.api.post(`/api/tasks/${t}/workers/${w}/resume`, {}); toast('worker resumed on the same prompt', { title: 'CREW' }); }
        if (act.dataset.rate) { const [t, n] = act.dataset.rate.split('|'); await ctx.api.post(`/api/tasks/${t}/rate`, { stars: Number(n) }); }
        if (act.dataset.appr) { const [a, ok] = act.dataset.appr.split('|'); await ctx.api.post(`/api/approvals/${a}`, { ok: ok === '1' }); }
        refresh(ctx);
      } catch (err) { toast(err.message, { title: 'CREW', err: true }); }
      return;
    }
    const sel = e.target.closest('[data-sel]');
    if (sel) { selBay = sel.dataset.sel; if (data) paintDeck(); return; }
    const db = e.target.closest('[data-dbay]');
    if (db) { dispatchModal(ctx); const s = document.getElementById('taskBay'); if (s) s.value = db.dataset.dbay; return; }
    const bay = e.target.closest('[data-bay]');
    if (bay && data) { const b = data.bays.find((x) => x.id === bay.dataset.bay); if (b) bayModal(ctx, b); return; }
    const pod = e.target.closest('[data-pod]');
    if (pod && data) { const p = data.pods.find((x) => x.id === pod.dataset.pod); if (p) podModal(ctx, p); return; }
    const task = e.target.closest('[data-task]');
    if (task) { taskModal(ctx, task.dataset.task); return; }
    const pill = e.target.closest('[data-sched]');
    if (pill && data) {
      const s = data.schedules.find((x) => x.id === pill.dataset.sched);
      if (!s) return;
      try {
        await ctx.api.post('/api/schedules', { id: s.id, active: !s.active });
        toast(`schedule ${s.active ? 'paused' : 'armed'}`, { title: 'SCHEDULE' });
        refresh(ctx);
      } catch (err) { toast(err.message, { title: 'SCHEDULE', err: true }); }
      return;
    }
    const edit = e.target.closest('[data-sched-edit]');
    if (edit && data) { const s = data.schedules.find((x) => x.id === edit.dataset.schedEdit); if (s) scheduleModal(ctx, s); }
  });

  $('#dispatch').onclick = () => dispatchModal(ctx);
  $('#crewRecruit').onclick = () => recruitModal(ctx);
  $('#connectBay').onclick = () => {
    const off = (data?.allBays || []).filter((b) => !(b.kind === 'main' || b.ready));
    if (!off.length) { toast('every bay is connected', { title: 'BAYS' }); return; }
    modal(`<div class="kicker">// STATION · CONNECT A BAY</div><h2 style="margin-top:4px">Add a cloud model to the station</h2>
      <p>Bays show up on the station once they have a working key. Your local model is always aboard.</p>
      <div style="display:grid;gap:6px;margin-top:10px">${off.map((b) => `<button class="btn" data-cb="${esc(b.id)}" style="justify-content:flex-start">${esc(b.name)} <span class="muted" style="margin-left:8px">${esc(b.role)}</span></button>`).join('')}</div>
      <div class="m-actions"><button class="btn ghost" data-close>Close</button></div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        card.addEventListener('click', (e) => { const x = e.target.closest('[data-cb]'); if (!x) return; const b = off.find((y) => y.id === x.dataset.cb); close(); if (b) bayModal(ctx, b); });
      }
    });
  };
  $('#commsForm').onsubmit = async (e) => {
    e.preventDefault();
    const text = $('#commsText').value.trim();
    if (!text || !commsPod) return;
    try { await ctx.api.post('/api/comms', { pod: commsPod, text }); $('#commsText').value = ''; refresh(ctx); }
    catch (err) { toast(err.message, { title: 'COMMS', err: true }); }
  };
  $('#commsStop').onclick = async () => {
    const id = $('#commsStop').dataset.task;
    if (id) { await ctx.api.post(`/api/tasks/${id}/stop`, {}).catch(() => {}); refresh(ctx); }
  };
  $('#cdCast').onsubmit = (e) => {
    e.preventDefault();
    const t = $('#cdCastText').value.trim();
    dispatchModal(ctx);
    const box = document.getElementById('taskText');
    if (box) { box.value = t; box.focus(); }
    $('#cdCastText').value = '';
  };
  $('#recruit').onclick = () => recruitModal(ctx);
  $('#rosterAdd').onclick = () => recruitModal(ctx);
  $('#schedNew').onclick = () => scheduleModal(ctx, {});
  $('#integrations').onclick = () => integrationsModal(ctx);
}
