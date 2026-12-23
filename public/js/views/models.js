import { $, $$, esc, icon, toast, copy, every } from '../lib.js';
import { CATALOG, ENDPOINTS } from '../seed.js';

/* Models: the main engine (simulated grid, the Duet engine host, or an outside
   engine through the engine adapter), the engine host's loaded model, every
   model Duet can reach, and which model each chat lane uses.
   Nothing here loads a model on its own: loading is always the owner's click. */

const MEMORY_NOTE = 'Switching or unloading a model never touches memory, rules or evolution — they belong to Duet, not the model.';
const fmtPct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
const portOf = (url) => { try { return new URL(url).port || '—'; } catch { return '—'; } };

function laneSources() {
  try { return JSON.parse(localStorage.getItem('duet.laneSources') || '{}'); } catch { return {}; }
}
function setLane(ctx, k, { model, label, source }) {
  const lane = ctx.state.chat.lanes[k];
  lane.model = model;
  lane.label = label || model;
  lane.source = source || 'main';
  const all = laneSources();
  all[k] = { model, label: lane.label, source: lane.source };
  localStorage.setItem('duet.laneSources', JSON.stringify(all));
  ctx.state.config = ctx.state.config || {};
  ctx.state.config.lanes = { ...(ctx.state.config.lanes || {}), [k]: { model, label: lane.label } };
  ctx.saveConfig({ lanes: { [k]: { model, label: lane.label } } });
}

function engineCard(e, active) {
  return `<button class="engine ${active ? 'on' : ''}" data-endpoint="${esc(e.id)}">
    <div class="etop"><h3>${esc(e.name)}</h3><span class="chk"></span></div>
    <small>${esc(e.note)}</small>
    <div class="mono-sm" style="margin-top:8px;font-size:7px">${esc(portOf(e.url))} · ${e.id === 'seravex' ? 'DMX/1' : 'ENGINE ADAPTER'}</div>
  </button>`;
}

function builtPanel(ctx) {
  const builds = ctx.state.builtModels || [];
  if (!builds.length) return '';
  return `<div class="panel glow-magenta" style="margin-bottom:14px">
    <div class="panel-head"><div class="ph-left"><h2>Self-built models</h2><span class="pill magenta">${builds.length}</span></div><div class="ph-right">forge output</div></div>
    <div class="panel-body" style="padding-top:6px">
      ${builds.map((b) => `<div class="modelrow">
        <span class="mi" style="--mc:var(--magenta)">${icon('forge', 15)}</span>
        <span class="mname"><b>${esc(b.label)}</b><small>${esc(b.base)} · layer ${esc(b.selected_layer ?? '—')} · ${b.simulated ? 'SIMULATED' : 'WEIGHTS WRITTEN'}</small></span>
        <span class="msize">${fmtPct(b.refusal_before)} → ${fmtPct(b.refusal_after)}<br>refusals</span>
        <span class="pill ${b.simulated ? 'yellow' : 'green'}">${b.simulated ? 'SIM' : 'BUILT'}</span>
        <span style="display:flex;gap:4px">
          <button class="btn sm" data-built="${esc(b.id)}">${icon('copy', 11)} PATH</button>
          ${b.simulated ? '' : `<button class="btn sm cyan" data-built-load="${esc(b.id)}">${icon('play', 11)} LOAD</button>`}
        </span>
      </div>`).join('')}
    </div>
  </div>`;
}

/* Compute nodes: other PCs running Duet Matrix Grid, paired over the network. Each shows every
   address it is reached at (one per network port) with the measured round trip, and its status. */
function mountNodes(ctx) {
  const body = $('#nodesBody');
  if (!body) return;
  const sel = $('#offloadMode');
  sel.value = ctx.state.settings?.node_offload || 'busy';
  sel.onchange = async () => {
    ctx.state.settings = { ...ctx.state.settings, node_offload: sel.value };
    await ctx.api.post('/api/mind', { settings: { node_offload: sel.value } }).catch(() => {});
    toast(`load sharing: ${sel.options[sel.selectedIndex].text}`, { title: 'NODES' });
  };
  $('#pairNode').onclick = () => ctx.go('settings');
  const paint = async () => {
    if (!document.body.contains(body)) return clearInterval(timer);
    let r;
    try { r = await ctx.api.get('/api/nodes'); } catch { return; }
    const nodes = r.nodes || [];
    $('#nodesPill').textContent = nodes.length ? `${nodes.filter((n) => n.online).length}/${nodes.length} online · next job: ${r.autoNext === 'main' ? 'this PC' : 'node'}` : 'none paired';
    body.innerHTML = nodes.length ? nodes.map((n) => `
      <div class="node-row">
        <div><b>${esc(n.name)}</b> <span class="pill ${n.online ? 'cyan' : ''}">${n.online ? 'online' : 'offline'}</span>
          <div class="mono-sm">${n.status ? `${esc(n.status.model || 'no model')} · ${n.status.ready ? 'ready' : 'idle'} · ${n.status.busy || 0} running · ${n.status.tps || 0} tok/s${n.status.vram_total_gb ? ` · VRAM ${n.status.vram_used_gb}/${Math.round(n.status.vram_total_gb)} GB` : ''}` : 'no status yet'}</div>
          ${n.status?.compute ? `<div class="mono-sm muted">${n.status.compute.cpu.threads} CPU threads · ${n.status.compute.ram_gb} GB RAM (${n.status.compute.ram_free_gb} free) · ${n.status.compute.disk_free_gb ?? '?'} GB disk free · runs models up to ~${n.status.compute.fits_model_gb} GB${n.status.cpu_tier ? ` · CPU expert tier on (${n.status.cpu_tier.threads} threads)` : ''}${n.status.experts_in_vram ? ` · experts in VRAM ${n.status.experts_in_vram}` : ''}</div>` : ''}</div>
        <div class="node-paths">${n.paths.map((p) => `<span class="pill ${p.up ? 'cyan' : p.up === false ? 'red' : ''}" title="network path">${esc(p.host)} · ${p.up ? p.rtt + ' ms' : p.up === false ? 'down' : '…'}</span>`).join('')}
          <input class="input" data-addr="${esc(n.id)}" placeholder="add 2nd port IP" style="width:140px;padding:4px 8px" /></div>
      </div>`).join('') : `<div class="muted">No node yet. On the other PC: install Duet Matrix Grid, load a model, turn on Settings → Phone bridge, then pair it here with its code (Settings → Phone bridge → Duets on the network). A two-port network card is used on both ports: add the second port's IP on the node's row.</div>`;
    $$('[data-addr]', body).forEach((inp) => inp.onkeydown = async (e) => {
      if (e.key !== 'Enter' || !inp.value.trim()) return;
      try { await ctx.api.post(`/api/nodes/${encodeURIComponent(inp.dataset.addr)}/address`, { host: inp.value.trim() }); toast('address added', { title: 'NODES' }); paint(); } catch (err) { toast(err.message, { title: 'NODES', err: true }); }
    });
  };
  const timer = setInterval(paint, 4000);
  ctx.state.cleanup.push(() => clearInterval(timer));
  paint();
}

function hostPanel() {
  return `<div class="panel glow-magenta" style="margin-top:12px" id="hostPanel">
    <div class="panel-head"><div class="ph-left"><h2>Duet engine host</h2><span class="pill" id="hostPill">…</span></div><div class="ph-right">DMX/1 · 127.0.0.1:8091</div></div>
    <div class="panel-body">
      <div class="muted" style="font-size:11.5px">Runs a model file inside Duet: a SERAVEX checkpoint, a safetensors folder (Forge builds included) or a GGUF file, single or split, on Duet Core, Duet's own engine (experts stream from disk when they do not fit the card). Load only when you choose to.</div>
      <div class="form-grid" style="margin-top:10px">
        <div class="field wide"><label>Model file, folder or HF id</label><input class="input" id="hostModel" list="hostModels" spellcheck="false" placeholder="D:\\models\\qwen3-8b  ·  D:\\models\\model.Q4_K_M.gguf" /><datalist id="hostModels"></datalist></div>
        <div class="field"><label>Kind</label>
          <select class="select" id="hostKind"><option value="auto">auto</option><option value="seravex">seravex</option><option value="hf">safetensors (hf)</option><option value="duet">gguf · Duet Core</option></select>
        </div>
      </div>
      <div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">
        <button class="btn sm cyan" id="hostLoad">${icon('play', 11)} LOAD</button>
        <button class="btn sm ghost" id="hostUnload">${icon('pause', 11)} UNLOAD</button>
        <button class="btn sm magenta" id="hostMain" hidden>${icon('check', 11)} USE AS MAIN ENGINE</button>
      </div>
      <div class="mono-sm" id="hostState" style="margin-top:9px;font-size:8px">checking…</div>
      <div class="mono-sm" id="hostRecent" style="margin-top:6px;font-size:7px"></div>
      <div class="mono-sm" style="margin-top:8px;font-size:7px;color:var(--green)">${esc(MEMORY_NOTE)}</div>
    </div>
  </div>`;
}

export function render(ctx) {
  const c = ctx.state.config || {};
  const provider = c.provider === 'openai' ? 'engine' : (c.provider || 'sim');
  const lanes = ctx.state.chat.lanes;
  const laneName = (k) => esc(lanes[k].label || CATALOG.find((m) => m.id === lanes[k].model)?.label || lanes[k].model);
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// MODELS · ENGINES & WEIGHTS</div>
      <h1>Models</h1>
      <div class="sub">Pick a model file and run it on Duet Core, Duet's own engine. Outside engines and connection details are further down.</div>
    </div>
    <div class="head-actions">
      <button class="btn magenta" id="quickLoad">${icon('play', 13)} LOAD A MODEL</button>
      <button class="btn" id="probe">${icon('refresh', 13)} TEST LINK</button>
      <button class="btn cyan" id="saveConn">${icon('check', 13)} SAVE CONNECTION</button>
    </div>
  </div>

  <div class="engine-grid" style="margin-bottom:14px">
    ${ENDPOINTS.map((e) => engineCard(e, provider === 'engine' && (c.baseUrl || '') === e.url)).join('')}
  </div>

  <div class="panel" style="margin-bottom:14px" id="nodesPanel">
    <div class="panel-head"><div class="ph-left"><h2>Compute nodes</h2><span class="pill" id="nodesPill">…</span></div>
      <div class="ph-right" style="display:flex;gap:8px;align-items:center">
        <label class="mono-sm" for="offloadMode">share load</label>
        <select class="select" id="offloadMode" style="width:auto">
          <option value="busy">when this PC is busy</option><option value="prefer">always prefer the node</option><option value="off">off</option>
        </select>
        <button class="btn sm ghost" id="pairNode">${icon('plus', 11)} PAIR A NODE</button>
      </div></div>
    <div class="panel-body" id="nodesBody"><div class="muted">Checking…</div></div>
  </div>

  ${builtPanel(ctx)}

  <div class="split">
    <div>
      <div class="panel glow-cyan">
        <div class="panel-head"><div class="ph-left"><h2>Connection</h2><span class="pill ${provider === 'sim' ? 'yellow' : 'cyan'}" id="connPill"><i class="dot"></i>${provider === 'sim' ? 'SIMULATED' : provider === 'host' ? 'DUET HOST' : 'LIVE'}</span></div><div class="ph-right">settings → matrix → server</div></div>
        <div class="panel-body">
          <div class="form-grid">
            <div class="field"><label>Protocol</label>
              <select class="select" id="provider">
                <option value="sim" ${provider === 'sim' ? 'selected' : ''}>Simulated grid (no engine)</option>
                <option value="host" ${provider === 'host' ? 'selected' : ''}>Duet engine host (DMX/1)</option>
                <option value="engine" ${provider === 'engine' ? 'selected' : ''}>Outside engine (adapter)</option>
              </select>
            </div>
            <div class="field"><label>Engine address</label><input class="input" id="baseUrl" value="${esc(c.baseUrl || 'http://127.0.0.1:8080/v1')}" spellcheck="false" /></div>
            <div class="field wide"><label>Engine key <span style="color:var(--dim)">(optional · stays local)</span></label><input class="input" id="apiKey" type="password" value="${esc(c.apiKey || '')}" placeholder="none" /></div>
          </div>
          <div class="divider"></div>
          <div class="grid-2">
            <div class="field"><label>Lane A · operator</label><select class="select" data-lane-model="A"><option>${laneName('A')}</option></select></div>
            <div class="field"><label>Lane B · operator</label><select class="select" data-lane-model="B"><option>${laneName('B')}</option></select></div>
          </div>
          <div class="mono-sm" style="margin-top:12px;display:flex;gap:14px;flex-wrap:wrap">
            <span>TOKEN COUNTS · ${provider === 'sim' ? 'ESTIMATED' : provider === 'host' ? 'DMX/1 MEASURE' : '/tokenize'}</span>
            <span>STREAM · ${provider === 'host' ? 'DMX/1 FLOW' : provider === 'sim' ? 'SIMULATED' : 'ENGINE ADAPTER'}</span>
            <span>CONTEXT · ${Math.round((Number(ctx.state.settings?.ctx_size) || 32768) / 1024)}k</span>
          </div>
          <div style="margin-top:12px;padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:rgba(239,233,74,.04)">
            <div class="mono-sm" style="color:var(--yellow)">POLYSTRATA NOTE</div>
            <div class="muted" style="font-size:11.5px;margin-top:3px">PolyStrata lists the model it has loaded and holds one GGUF at a time. Switching a model happens through its own presets; Duet points the lanes at whatever it serves.</div>
          </div>
        </div>
      </div>

      ${hostPanel()}

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Installed weights</h2><span class="pill" id="weightsCount">…</span></div><div class="ph-right"><button class="btn sm ghost" id="scan">${icon('refresh', 11)} SCAN</button></div></div>
        <div class="panel-body" id="catalog"><div class="mono-sm" style="font-size:8px">scanning engines and model folders…</div></div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// LINK STATE</div>
        <div style="display:flex;align-items:center;gap:10px;margin:8px 0 4px">
          <span class="rec" id="lsDot" style="background:var(--yellow);box-shadow:0 0 10px currentColor"></span>
          <span style="font-family:var(--display);font-size:18px" id="lsState">${provider === 'sim' ? 'SIMULATED' : 'CHECKING'}</span>
        </div>
        <div class="mono-sm" id="lsWhere">${esc(provider === 'host' ? 'Duet engine host · 127.0.0.1:8091' : provider === 'sim' ? 'no engine' : c.baseUrl || '')}</div>
        <div class="mono-sm" style="margin-top:4px" id="lsRtt">RTT — ms · n/a</div>
        <div class="divider"></div>
        <div class="mono-sm" id="lsLaneA">LANE A · ${laneName('A')}</div>
        <div class="mono-sm" id="lsLaneB">LANE B · ${laneName('B')}</div>
        <div class="divider"></div>
        <button class="btn magenta sm" id="openForge">${icon('forge', 12)} ABLITERATE A MODEL</button>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>SERAVEX core</h2><span class="pill" id="sxPill">…</span></div><div class="ph-right">:8090</div></div>
        <div class="panel-body">
          <div class="muted" style="font-size:11.5px">The bundled 1.67M seed checkpoint, trained from random initialisation in this repo. Starts its own DMX/1 server on loopback.</div>
          <div class="mono-sm" style="font-size:7px;margin-top:8px" id="sxState">checking…</div>
          <div style="display:flex;gap:6px;margin-top:9px;flex-wrap:wrap">
            <button class="btn sm cyan" id="sxStart">${icon('play', 11)} START CORE</button>
            <button class="btn sm ghost" id="sxStop">${icon('pause', 11)} STOP</button>
            <button class="btn sm magenta" id="sxLane" hidden>${icon('arrow', 11)} LANE B</button>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Switch presets</h2></div><div class="ph-right">fast</div></div>
        <div class="panel-body" id="presets"><div class="mono-sm" style="font-size:8px">reading engines…</div></div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// WHY THIS WIRE</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">Inside Duet everything speaks DMX/1, so the matrix, the station and the forge drive any engine the same way. Change the engine, not the app — your memory stays put.</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let sources = [];
  const allLaneSources = laneSources();
  for (const k of ['A', 'B']) if (allLaneSources[k]?.source && ctx.state.chat.lanes[k].model === allLaneSources[k].model) ctx.state.chat.lanes[k].source = allLaneSources[k].source;

  /* ---------------------------------------------------- connection */
  const save = () => {
    const provider = $('#provider').value;
    const baseUrl = $('#baseUrl').value.trim() || 'http://127.0.0.1:8080/v1';
    const apiKey = $('#apiKey').value;
    ctx.state.config = { ...(ctx.state.config || {}), provider, baseUrl, apiKey };
    return ctx.saveConfig({ provider, baseUrl, apiKey });
  };
  $$('[data-endpoint]', el).forEach((b) => b.onclick = () => {
    const e = ENDPOINTS.find((x) => x.id === b.dataset.endpoint);
    if (e.id === 'seravex') {
      $('#sxPill')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('SERAVEX speaks DMX/1 · start the core, then put it on a lane', { title: 'ENGINE' });
      return;
    }
    $('#baseUrl').value = e.url;
    $('#provider').value = 'engine';
    $$('[data-endpoint]', el).forEach((x) => x.classList.toggle('on', x === b));
    toast(`${e.name} selected · save to link`, { title: 'ENGINE' });
  });
  $('#saveConn').onclick = save;
  $('#quickLoad').onclick = () => ctx.quickLoad?.();
  mountNodes(ctx);
  $('#probe').onclick = async () => {
    await save();
    const h = await ctx.api.health().catch(() => ({ ok: false }));
    toast(h.ok ? `answered in ${h.ms ?? 0}ms` : (h.state === 'idle' ? 'the engine host has no model loaded' : 'no answer from that engine'), { title: 'LINK', err: !h.ok });
    ctx.refreshHealth();
    paintLink();
  };

  const paintLink = async () => {
    const h = await ctx.api.health().catch(() => ({ ok: false }));
    const prov = ctx.state.config?.provider || 'sim';
    const st = $('#lsState');
    if (!st) return;
    st.textContent = prov === 'sim' ? 'SIMULATED' : h.ok ? 'LINKED' : 'NO ANSWER';
    $('#lsDot').style.background = h.ok ? 'var(--green)' : 'var(--yellow)';
    $('#lsWhere').textContent = prov === 'host' ? `Duet engine host · ${h.engine || 'no model loaded'}` : prov === 'sim' ? 'no engine' : (ctx.state.config?.baseUrl || '');
    $('#lsRtt').textContent = `RTT ${h.ms ?? '—'} ms · ${h.status ?? h.state ?? 'n/a'}`;
  };
  paintLink();

  /* ------------------------------------------------- engine host */
  const datalist = { discovered: [], recent: [], builds: (ctx.state.builtModels || []).filter((b) => !b.simulated).map((b) => ({ path: b.path, label: `${b.label} · forge build` })) };
  const fillDatalist = () => {
    const opts = [...datalist.recent.map((r) => ({ path: r.model, label: `recent · ${r.engine || r.kind}` })), ...datalist.builds, ...datalist.discovered.map((d) => ({ path: d.path, label: `${d.label} · ${d.sizeGb} GB` }))];
    const seen = new Set();
    const dl = $('#hostModels');
    if (dl) dl.innerHTML = opts.filter((o) => !seen.has(o.path) && seen.add(o.path)).map((o) => `<option value="${esc(o.path)}">${esc(o.label)}</option>`).join('');
  };
  let hostState = 'idle';
  let hostPoll = null;
  const paintHost = (h) => {
    const pill = $('#hostPill');
    if (!pill) return;
    hostState = h.state;
    pill.textContent = { idle: 'EMPTY', loading: 'LOADING', ready: 'READY', failed: 'FAILED' }[h.state] || h.state.toUpperCase();
    pill.className = `pill ${h.state === 'ready' ? 'green' : h.state === 'loading' ? 'yellow' : h.state === 'failed' ? 'red' : ''}`;
    $('#hostState').innerHTML = h.state === 'ready'
      ? `<span style="color:var(--green)">${esc(h.engine)}</span> · ${esc(h.kind)} · ${esc(h.model)}`
      : h.state === 'loading' ? `loading ${esc(h.model)} · ${esc(h.kind)}…`
        : h.state === 'failed' ? `<span style="color:var(--red)">${esc(h.why || 'load failed')}</span>`
          : 'no model loaded · pick one and press LOAD';
    $('#hostMain').hidden = !(h.state === 'ready' && ctx.state.config?.provider !== 'host');
    datalist.recent = h.recent || [];
    $('#hostRecent').textContent = datalist.recent.length ? `RECENT · ${datalist.recent.slice(0, 4).map((r) => r.engine || r.model.split(/[\\/]/).pop()).join(' · ')}` : '';
    fillDatalist();
  };
  const pollHost = async () => {
    const h = await ctx.api.get('/api/engine');
    paintHost(h);
    if (h.state === 'loading' && !hostPoll) hostPoll = every(1500, async () => {
      const x = await ctx.api.get('/api/engine');
      paintHost(x);
      if (x.state !== 'loading') {
        hostPoll?.(); hostPoll = null;
        if (x.state === 'ready') toast(`${x.engine} is loaded · memory unchanged`, { title: 'ENGINE HOST' });
        else if (x.state === 'failed') toast(x.why || 'load failed', { title: 'ENGINE HOST', err: true, ms: 6000 });
        loadSources();
      }
    });
  };
  pollHost().catch(() => {});
  ctx.state.cleanup.push(() => { hostPoll?.(); hostPoll = null; });

  $('#hostLoad').onclick = async () => {
    const model = $('#hostModel').value.trim();
    if (!model) { toast('choose a model file, folder or HF id first', { title: 'ENGINE HOST', err: true }); return; }
    const verb = hostState === 'ready' ? 'switching to' : 'loading';
    try {
      // chat must talk to the loaded model, not the built-in simulator (same as Quick load and setup)
      if (ctx.state.config?.provider !== 'host') await ctx.api.config({ provider: 'host' }).then((r) => { ctx.state.config = r.state; }).catch(() => {});
      paintHost(await ctx.api.post('/api/engine/load', { model, kind: $('#hostKind').value }));
      toast(`${verb} ${model.split(/[\\/]/).pop()} · memory is kept`, { title: 'ENGINE HOST' });
      pollHost();
    } catch (err) { toast(err.message, { title: 'ENGINE HOST', err: true, ms: 6000 }); }
  };
  $('#hostUnload').onclick = async () => {
    try {
      paintHost(await ctx.api.post('/api/engine/unload'));
      toast('model unloaded · memory, rules and evolution kept', { title: 'ENGINE HOST' });
      loadSources();
    } catch (err) { toast(err.message, { title: 'ENGINE HOST', err: true }); }
  };
  $('#hostMain').onclick = async () => {
    $('#provider').value = 'host';
    await save();
    $('#hostMain').hidden = true;
    paintLink();
    loadSources();
  };

  /* --------------------------------------------- sources & lanes */
  const laneLabel = (k) => { const l = ctx.state.chat.lanes[k]; return l.label || l.model; };
  const paintLanes = () => {
    for (const k of ['A', 'B']) {
      const sel = $(`[data-lane-model="${k}"]`);
      if (!sel) continue;
      const lane = ctx.state.chat.lanes[k];
      const cur = `${lane.source || 'main'}|${lane.model}`;
      const groups = sources.map((s) => `<optgroup label="${esc(s.label)}${s.ready ? '' : ' · offline'}">${(s.kind === 'sim' ? CATALOG.map((m) => m.id) : s.models).map((m) => {
        const label = s.kind === 'sim' ? CATALOG.find((x) => x.id === m)?.label || m : m;
        return `<option value="${esc(s.id)}|${esc(m)}" data-label="${esc(label)}" ${`${s.id}|${m}` === cur ? 'selected' : ''}>${esc(label)}</option>`;
      }).join('')}</optgroup>`).join('');
      const known = sources.some((s) => (s.kind === 'sim' ? CATALOG.map((m) => m.id) : s.models).includes(lane.model) && s.id === (lane.source || 'main'));
      sel.innerHTML = (known ? '' : `<option value="${esc(cur)}" selected>${esc(laneLabel(k))} · not reachable</option>`) + groups;
      $(`#lsLane${k}`).textContent = `LANE ${k} · ${laneLabel(k)}${lane.source && lane.source !== 'main' ? ` · ${lane.source}` : ''}`;
    }
  };
  $$('[data-lane-model]', el).forEach((sel) => sel.onchange = () => {
    const k = sel.dataset.laneModel;
    const [source, ...rest] = sel.value.split('|');
    const model = rest.join('|');
    const label = sel.selectedOptions[0]?.dataset.label || model;
    setLane(ctx, k, { model, label, source });
    paintLanes();
  });

  const row = (m) => `<div class="modelrow">
    <span class="mi" style="--mc:${m.color}">${esc(m.badge)}</span>
    <span class="mname"><b>${esc(m.label)}</b><small>${esc(m.sub)}</small></span>
    <span class="msize">${esc(m.size || '')}${m.ctx ? `<br>${esc(m.ctx)}` : ''}</span>
    <span class="pill ${m.ready ? 'green' : ''}">${m.ready ? 'READY' : m.kindPill}</span>
    ${m.discovered
      ? `<button class="btn sm cyan" data-fill="${esc(m.path)}">${icon('play', 11)} LOAD</button>`
      : `<span style="display:flex;gap:4px"><button class="btn sm ${m.ready ? '' : 'ghost'}" data-assign="A" data-src="${esc(m.source)}" data-model="${esc(m.model)}" data-label="${esc(m.label)}">LANE A</button><button class="btn sm ${m.ready ? '' : 'ghost'}" data-assign="B" data-src="${esc(m.source)}" data-model="${esc(m.model)}" data-label="${esc(m.label)}">LANE B</button></span>`}
  </div>`;
  const KIND_COLOR = { sim: 'var(--yellow)', local: 'var(--cyan)', cloud: 'var(--violet)', peer: 'var(--green)', host: 'var(--magenta)' };

  async function loadSources(scan = false) {
    let list = [], discovered = [];
    try {
      if (scan) { const r = await ctx.api.get('/api/models/scan'); list = r.sources || []; discovered = r.discovered || []; }
      else list = (await ctx.api.get('/api/sources')).sources || [];
    } catch (err) { toast(err.message, { title: 'MODELS', err: true }); }
    // engine host + SERAVEX are reachable sources too
    try {
      const h = await ctx.api.get('/api/engine');
      if (h.state === 'ready' && ctx.state.config?.provider !== 'host') list.push({ id: 'host', label: 'Duet engine host', kind: 'host', models: [h.engine], ready: true });
    } catch {}
    try {
      const sx = await (await fetch('/api/seravex/status')).json();
      if (sx.ready) list.push({ id: 'seravex', label: 'SERAVEX core', kind: 'host', models: ['seravex-seed'], ready: true });
    } catch {}
    sources = list;
    if (scan || discovered.length) datalist.discovered = discovered;
    fillDatalist();
    paintLanes();

    const rows = [];
    for (const s of list) {
      const ids = s.kind === 'sim' ? CATALOG.map((m) => m.id) : s.models;
      for (const id of ids) {
        const cat = s.kind === 'sim' ? CATALOG.find((m) => m.id === id) : null;
        rows.push({
          source: s.id, model: id, label: cat?.label || id, ready: s.ready,
          badge: cat ? cat.params.split(' ')[0] : (s.kind || 'eng').slice(0, 4).toUpperCase(),
          sub: cat ? `${cat.vendor} · ${cat.params} · ${cat.quant} · simulated grid` : s.label,
          size: cat ? cat.size : '', ctx: cat ? `${cat.ctx} ctx` : '', color: cat?.color || KIND_COLOR[s.kind] || 'var(--cyan)', kindPill: s.ready ? 'READY' : 'OFFLINE'
        });
      }
      if (!ids.length) rows.push({ source: s.id, model: '', label: s.label, ready: false, badge: '—', sub: s.url || 'no models listed', color: 'var(--dim)', kindPill: 'OFFLINE', empty: true });
    }
    for (const d of datalist.discovered) rows.push({ discovered: true, path: d.path, label: d.label, sub: d.path, size: `${d.sizeGb} GB`, badge: 'ST', color: 'var(--magenta)', kindPill: 'ON DISK' });
    const box = $('#catalog');
    if (!box) return;
    box.innerHTML = rows.filter((r) => !r.empty).map(row).join('') + rows.filter((r) => r.empty).map((r) => `<div class="modelrow"><span class="mi" style="--mc:var(--dim)">—</span><span class="mname"><b>${esc(r.label)}</b><small>${esc(r.sub)}</small></span><span class="msize"></span><span class="pill">OFFLINE</span><span></span></div>`).join('')
      || '<div class="mono-sm" style="font-size:8px">no engines answered and no model folders found</div>';
    $('#weightsCount').textContent = String(rows.filter((r) => !r.empty).length);
    $$('[data-assign]', box).forEach((b) => b.onclick = () => {
      setLane(ctx, b.dataset.assign, { model: b.dataset.model, label: b.dataset.label, source: b.dataset.src });
      paintLanes();
      toast(`${b.dataset.label} on lane ${b.dataset.assign}`, { title: 'OPERATOR' });
    });
    $$('[data-fill]', box).forEach((b) => b.onclick = () => fillHost(b.dataset.fill, 'auto'));

    // presets: every reachable model, one tap puts it on lane A
    const presets = rows.filter((r) => !r.discovered && !r.empty && r.ready).slice(0, 6);
    const pbox = $('#presets');
    if (pbox) {
      pbox.innerHTML = presets.length ? presets.map((m) => `<div class="roster-row"><div class="who"><span class="ri" style="--rc:${m.color}">${esc(m.label.slice(0, 2).toUpperCase())}</span><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(m.label)}</div></div><button class="btn sm ghost" data-preset-src="${esc(m.source)}" data-preset-model="${esc(m.model)}" data-preset-label="${esc(m.label)}">SELECT</button></div>`).join('')
        : '<div class="mono-sm" style="font-size:8px">no engine is answering yet</div>';
      $$('[data-preset-src]', pbox).forEach((b) => b.onclick = () => {
        setLane(ctx, 'A', { model: b.dataset.presetModel, label: b.dataset.presetLabel, source: b.dataset.presetSrc });
        paintLanes();
        toast(`${b.dataset.presetLabel} on lane A`, { title: 'PRESET' });
      });
    }
  }
  loadSources(true);
  $('#scan').onclick = async () => {
    $('#scan').disabled = true;
    await loadSources(true);
    $('#scan').disabled = false;
    toast(`${$('#weightsCount')?.textContent || 0} models reachable or on disk`, { title: 'SCAN' });
  };

  const fillHost = (path, kind) => {
    $('#hostModel').value = path;
    $('#hostKind').value = kind;
    $('#hostPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#hostModel').focus();
    toast('ready to load · press LOAD when you want it', { title: 'ENGINE HOST' });
  };

  /* ------------------------------------------------------ builds */
  $('#openForge').onclick = () => ctx.go('forge');
  $$('[data-built]', el).forEach((b) => b.onclick = async () => {
    const build = (ctx.state.builtModels || []).find((x) => x.id === b.dataset.built);
    if (!build) return;
    const okCopy = await copy(build.path);
    toast(okCopy ? 'build path copied' : 'clipboard unavailable', { title: 'FORGE', err: !okCopy });
  });
  $$('[data-built-load]', el).forEach((b) => b.onclick = () => {
    const build = (ctx.state.builtModels || []).find((x) => x.id === b.dataset.builtLoad);
    if (build) fillHost(build.path, 'hf');
  });

  /* ----------------------------------------------------- SERAVEX */
  let sxReady = false;
  const sxPaint = (s) => {
    const pill = $('#sxPill');
    if (!pill) return;
    const was = sxReady;
    sxReady = Boolean(s.ready);
    pill.textContent = s.ready ? 'RUNNING' : s.running ? 'STARTING' : 'OFFLINE';
    pill.className = `pill ${s.ready ? 'green' : s.running ? 'yellow' : ''}`;
    $('#sxState').textContent = s.ready ? 'linked · DMX/1 · 127.0.0.1:8090 · seravex-seed' : s.running ? 'loading checkpoint…' : 'not running · start to link';
    $('#sxLane').hidden = !s.ready;
    if (was !== sxReady) loadSources();
  };
  const stopSx = every(2500, async () => sxPaint(await (await fetch('/api/seravex/status')).json()));
  ctx.state.cleanup.push(stopSx);
  $('#sxStart').onclick = async () => {
    let r, j;
    try {
      r = await fetch('/api/seravex/start', { method: 'POST' });
      j = await r.json().catch(() => ({}));
    } catch (err) { return toast(err.message, { title: 'SERAVEX', err: true }); }
    if (!r.ok) return toast(j.error || 'could not start', { title: 'SERAVEX', err: true });
    toast('SERAVEX core starting on 8090 · DMX/1', { title: 'CORE', ms: 4000 });
  };
  $('#sxStop').onclick = async () => {
    await fetch('/api/seravex/stop', { method: 'POST' }).catch(() => {});
    toast('SERAVEX core stopped', { title: 'CORE' });
  };
  $('#sxLane').onclick = () => {
    setLane(ctx, 'B', { model: 'seravex-seed', label: 'SERAVEX-seed', source: 'seravex' });
    paintLanes();
    toast('SERAVEX-seed on lane B', { title: 'OPERATOR' });
  };
}
