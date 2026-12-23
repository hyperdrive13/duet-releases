import { $, $$, esc, icon, toast, modal, relTime, shortTime } from '../lib.js';
import { initMobiusGraph } from '../mobius.js';

/* Memory core: canonical records (provenance, scope, verification, versions) in the server's SQLite core,
   ranked recall over FTS5, corrections that supersede instead of overwrite, and an append-only event log.
   It belongs to Duet, not to any model, so it survives engine changes. */

let stopMobius = null;
let evTimer = null;
const TYPES = ['fact', 'preference', 'skill', 'procedural', 'project', 'episode', 'semantic', 'operational', 'model', 'agent', 'lesson_negative'];
const SCOPES = ['owner_private', 'shared', 'project', 'installation', 'agent_private', 'session', 'system'];
const TAGCOLOR = { fact: 'cyan', semantic: 'cyan', episode: 'magenta', skill: 'green', procedural: 'green', preference: 'violet', project: 'amber', operational: 'amber', model: 'magenta', agent: 'magenta', lesson_negative: 'red' };
const VERCOLOR = { owner_confirmed: 'green', tool_verified: 'green', corroborated: 'cyan', unverified: '', disputed: 'red' };

function itemHTML(m) {
  const v = m.verification && m.verification !== 'unverified' ? `<span class="tag ${VERCOLOR[m.verification] || ''}">${esc(m.verification.replace('_', ' '))}</span>` : '';
  const ver = m.version > 1 ? `<span class="tag">v${m.version}</span>` : '';
  return `<div class="mem-item" data-mem="${esc(m.id)}" data-type="${esc(m.type)}">
    <div class="top"><span class="tag ${TAGCOLOR[m.type] || ''}">${esc(m.type)}</span>${v}${ver}<span class="mem-scope">${esc((m.scope || '').replace('_', ' '))}</span><time>${esc(relTime(m.at))}</time></div>
    <p>${esc(m.text)}</p>
  </div>`;
}

export function render(ctx) {
  const items = ctx.state.memories || [];
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// MEMORY · MÖBIUS CORE · CANONICAL</div>
      <h1>The chat forgets.<br>The core remembers why.</h1>
      <div class="sub">Every memory keeps where it came from, who confirmed it and every version before it. Corrections supersede, nothing is silently overwritten. Recall ranks the core for each message in about a millisecond.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="memSync" title="Memory sync with your other paired Duets · conflicts to resolve">${icon('refresh', 13)} SYNC <span id="memSyncN"></span></button>
      <button class="btn" id="memExport">${icon('download', 13)} EXPORT</button>
      <button class="btn" id="fold">${icon('refresh', 13)} FOLD DUPLICATES</button>
      <button class="btn cyan" id="newMem">${icon('plus', 13)} NEW MEMORY</button>
    </div>
  </div>

  <div class="grid-4" style="margin-bottom:14px">
    <div class="stat cyan"><div class="label">Live memories</div><div class="value" id="stLive">${items.length}</div><div class="sub"><span id="stTypes">types</span><span id="privTag">local</span></div></div>
    <div class="stat green"><div class="label">Confirmed</div><div class="value" id="stConf">—</div><div class="sub"><span>owner / tool</span><span>verified</span></div></div>
    <div class="stat magenta"><div class="label">History</div><div class="value" id="stHist">—</div><div class="sub"><span id="stSup">superseded</span><span id="stForg">forgotten</span></div></div>
    <div class="stat violet"><div class="label">Recall</div><div class="value"><span id="stMs">—</span><small>ms</small></div><div class="sub"><span id="recallN">depth 6</span><span id="stInst">core</span></div></div>
  </div>

  <div class="memory-grid">
    <div class="panel glow-cyan">
      <div class="panel-head"><div class="ph-left"><h2>Core</h2><span class="pill cyan"><i class="dot"></i>ONLINE</span></div><div class="ph-right"><button class="chip on" id="mvMobius">MÖBIUS</button><button class="chip" id="mvGalaxy">GALAXY</button><button class="chip" id="mvCycle" title="Grow the galaxy arms and consolidate episodes into knowledge now">CYCLE</button></div></div>
      <div class="panel-body" style="padding:12px">
        <div class="core-wrap">
          <canvas id="mobius"></canvas>
          <div class="core-label"><b>LOCAL</b><small>memory core</small></div>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:10px" class="mono-sm">
          <span id="coreFold">events —</span><span id="coreRecall">recall 6</span><span id="corePriv">privacy …</span>
        </div>
        <div class="mem-events" id="memEvents"><div class="mono-sm">reading the log…</div></div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><div class="ph-left"><h2>Recall</h2></div><div class="ph-right" id="memShown">${items.length} shown</div></div>
      <div class="panel-body">
        <div class="searchbar" style="max-width:none;margin-bottom:6px">
          ${icon('search', 13)}<input class="input" id="memSearch" placeholder="Ask the core: it ranks by meaning words, recency and who confirmed it…" />
        </div>
        <div class="mem-filters" id="memFilters"><button class="chip on" data-t="">all</button>${TYPES.map((t) => `<button class="chip" data-t="${t}">${t}</button>`).join('')}</div>
        <div id="memList">${items.map(itemHTML).join('') || '<div class="mono-sm">loading…</div>'}</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  // the core drawn from its real graph: Moebius strands (continuity / evolution) or the galaxy of arms
  const core = initMobiusGraph($('#mobius', el), {
    load: () => ctx.api.get('/api/memory/graph'),
    onStats: (st) => { const c = $('#coreFold', el); if (c) c.textContent = `${st.memories || 0} memories · ${st.links || 0} links · ${st.agents || 0} agents · ${st.tools || 0} tools`; },
    onPick: (n) => {
      if (n.kind !== 'memory') { toast(`${n.kind} · ${n.label || n.id}`, { title: n.strand === 'continuity' ? 'CONTINUITY' : 'EVOLUTION' }); return; }
      const fake = document.createElement('div'); fake.className = 'mem-item'; fake.dataset.mem = n.id;
      $('#memList', el).appendChild(fake); fake.click(); fake.remove();
    }
  });
  stopMobius = () => core.stop();
  const setMode = (m) => { core.mode(m); $('#mvMobius', el).classList.toggle('on', m === 'mobius'); $('#mvGalaxy', el).classList.toggle('on', m === 'galaxy'); };
  $('#mvMobius', el).onclick = () => setMode('mobius');
  $('#mvGalaxy', el).onclick = () => setMode('galaxy');
  $('#mvCycle', el).onclick = async () => {
    try { const r = await ctx.api.post('/api/memory/cycle', {}); toast(`${r.branches || 0} memories on galaxy arms · ${r.consolidated || 0} episodes consolidated into ${r.facts || 0} facts`, { title: 'MÖBIUS CYCLE' }); core.refresh(); }
    catch (err) { toast(err.message, { title: 'MÖBIUS CYCLE', err: true }); }
  };
  ctx.state.cleanup.push(() => { stopMobius && stopMobius(); clearInterval(evTimer); });
  let all = ctx.state.memories || [];
  let typeFilter = '';
  let ranked = null;

  const paint = () => {
    const src = ranked || all;
    const items = typeFilter ? src.filter((m) => m.type === typeFilter) : src;
    $('#memList', el).innerHTML = items.length ? items.map(itemHTML).join('')
      : `<div class="empty" style="padding:24px">${ranked ? 'Nothing in the core matches that.' : 'The core is empty. NEW MEMORY teaches it one thing; chats and crew tasks add episodes and skills.'}</div>`;
    $('#memShown', el).textContent = `${items.length} ${ranked ? 'ranked' : 'shown'}`;
  };

  const stats = async () => {
    try {
      const s = await ctx.api.memStats();
      $('#stLive', el).textContent = String(s.live);
      $('#stHist', el).textContent = String(s.events);
      $('#stSup', el).textContent = `${s.superseded} superseded`;
      $('#stForg', el).textContent = `${s.forgotten} forgotten`;
      $('#stInst', el).textContent = String(s.installation || '').replace('inst_', '#');
      $('#coreFold', el).textContent = `events ${s.events}`;
    } catch { /* older server */ }
    const conf = all.filter((m) => m.verification === 'owner_confirmed' || m.verification === 'tool_verified').length;
    $('#stConf', el).textContent = String(conf);
    const types = new Set(all.map((m) => m.type));
    $('#stTypes', el).textContent = `${types.size} kinds`;
  };

  const events = async () => {
    try {
      const { items } = await ctx.api.memEvents(14);
      $('#memEvents', el).innerHTML = items.map((e) => `<div class="mem-ev"><i class="ev-${esc(e.op)}"></i><span class="op">${esc(e.op)}</span><span class="who">${esc(e.actor || '')}</span><span class="what">${esc(e.detail || e.memory_id || '')}</span><time>${esc(relTime(e.at))}</time></div>`).join('') || '<div class="mono-sm">no events yet</div>';
    } catch { $('#memEvents', el).innerHTML = ''; }
  };

  const load = async () => {
    try { all = (await ctx.api.memory()).items || []; ctx.state.memories = all; paint(); stats(); }
    catch (err) { $('#memList', el).innerHTML = `<div class="mono-sm red">${esc(err.message)}</div>`; }
  };
  load(); events();
  evTimer = setInterval(events, 4000);

  ctx.api.get('/api/mind').then(({ settings }) => {
    const depth = Number(settings?.recall_depth ?? 6);
    const priv = settings?.privacy !== false;
    $('#recallN', el).textContent = `depth ${depth}`;
    $('#coreRecall', el).textContent = `recall ${depth}`;
    $('#corePriv', el).textContent = `privacy ${priv ? 'on' : 'off'}`;
    $('#privTag', el).textContent = priv ? 'private' : 'local';
  }).catch(() => { $('#corePriv', el).textContent = 'privacy —'; });

  let st = null;
  $('#memSearch', el).oninput = (e) => {
    clearTimeout(st);
    const q = e.target.value.trim();
    st = setTimeout(async () => {
      if (!q) { ranked = null; paint(); return; }
      try {
        const r = await ctx.api.memSearch(q, 30);
        ranked = r.items || [];
        $('#stMs', el).textContent = Number(r.ms || 0).toFixed(2);
        paint();
      } catch (err) { toast(err.message, { title: 'RECALL', err: true }); }
    }, 120);
  };

  $('#memFilters', el).onclick = (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    typeFilter = b.dataset.t;
    $$('.chip', $('#memFilters', el)).forEach((c) => c.classList.toggle('on', c === b));
    paint();
  };

  $('#fold', el).onclick = async () => {
    try {
      const r = await ctx.api.foldMemory();
      await load(); events();
      toast(`${r.folded} duplicate${r.folded === 1 ? '' : 's'} folded (kept as history)`, { title: 'MÖBIUS' });
    } catch (err) { toast(err.message, { title: 'MEMORY', err: true }); }
  };

  // memory sync (spec §8): status per paired Duet, conflicts the owner resolves
  const syncBadge = async () => {
    try { const s = await ctx.api.get('/api/memory/sync'); const n = (s.conflicts || []).length; $('#memSyncN', el).textContent = n ? `· ${n} conflict${n === 1 ? '' : 's'}` : (s.enabled ? '· on' : ''); return s; }
    catch { return null; }
  };
  syncBadge();
  const side = (m) => m ? `<div class="mono-sm">${esc(m.content || '')}<br><span class="dim">${esc(m.scope || '')} · ${esc(m.verification || '')} · v${esc(m.version ?? '')} · ${esc(relTime(m.updated_at || ''))}</span></div>` : '<div class="mono-sm">—</div>';
  const syncBody = (s) => `
    <div class="kicker">// MEMORY · SYNC</div>
    <h2 style="margin-top:4px">${s.enabled ? 'Sync is on' : 'Sync is off'}</h2>
    <p>${s.enabled ? `Shares ${s.scopes.map((x) => x.replace('_', ' ')).join(', ')} memory with paired Duets that also have sync on. Installation, session, agent and system memory never leave this PC.` : 'Turn it on in Matrix → Memory → "Sync memory with paired Duets" (on both PCs).'} This installation: ${esc(s.installation)} · revision ${s.rev}.</p>
    <div style="margin:8px 0">${(s.peers || []).map((p) => `<div class="mono-sm">${esc(p.name || p.id)} · ${p.online ? 'online' : 'offline'} · ${p.ok ? `synced ${esc(relTime(p.ok))}` : 'never synced'}${p.error ? ` · <span class="red">${esc(p.error)}</span>` : ''}${p.totals ? ` · +${p.totals.added || 0} ~${p.totals.updated || 0} -${p.totals.forgotten || 0}` : ''}</div>`).join('') || '<div class="mono-sm">No paired Duets (Network → pair one).</div>'}</div>
    <h3 style="margin-top:10px">Conflicts (${(s.conflicts || []).length})</h3>
    ${(s.conflicts || []).map((c) => `<div class="panel" style="margin:6px 0;padding:8px"><div class="mono-sm">${esc(c.kind)} · from ${esc(c.peer || '')} · ${esc(relTime(c.at))}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:6px"><div><b>This PC</b>${side(c.local)}</div><div><b>${esc(c.peer || 'Other')}</b>${side(c.remote)}</div></div>
      <div class="m-actions"><button class="btn" data-cf="${esc(c.id)}" data-keep="local">KEEP THIS PC</button><button class="btn" data-cf="${esc(c.id)}" data-keep="remote">KEEP ${esc((c.peer || 'OTHER').toUpperCase())}</button></div></div>`).join('') || '<div class="mono-sm">None. Edits that clash are kept here for you instead of overwriting each other.</div>'}
    <div class="m-actions"><button class="btn ghost" data-close>Close</button>${s.enabled ? `<button class="btn cyan" id="syncNow">${icon('refresh', 12)} SYNC NOW</button>` : ''}</div>`;
  $('#memSync', el).onclick = async () => {
    const s = await syncBadge();
    if (!s) { toast('memory sync is not available on this server', { title: 'SYNC', err: true }); return; }
    modal(syncBody(s), {
      onMount(card, close) {
        // re-render keeps the modal's own close button (modal() adds it only once)
        const paintSync = (st) => { card.innerHTML = `<button class="icon-btn" id="modalClose" style="float:right">${icon('x', 15)}</button>` + syncBody(st); $('#modalClose', card).onclick = close; wire(); };
        const wire = () => {
          $('[data-close]', card).onclick = close;
          const now = $('#syncNow', card);
          if (now) now.onclick = async () => {
            now.disabled = true;
            try { const r = await ctx.api.post('/api/memory/sync', {}); paintSync(r.status); await load(); syncBadge(); }
            catch (err) { toast(err.message, { title: 'SYNC', err: true }); now.disabled = false; }
          };
          $$('[data-cf]', card).forEach((b) => { b.onclick = async () => {
            try { await ctx.api.post(`/api/memory/conflicts/${encodeURIComponent(b.dataset.cf)}/resolve`, { keep: b.dataset.keep }); const s2 = await syncBadge(); paintSync(s2); await load(); }
            catch (err) { toast(err.message, { title: 'SYNC', err: true }); }
          }; });
        };
        wire();
      }
    });
  };

  $('#memExport', el).onclick = async () => {
    try {
      const data = await ctx.api.memExport();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      a.download = `duet-memory-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast(`${data.records.length} records, ${data.events.length} events exported`, { title: 'MEMORY' });
    } catch (err) { toast(err.message, { title: 'EXPORT', err: true }); }
  };

  $('#newMem', el).onclick = () => modal(`
    <div class="kicker">// MEMORY · WRITE</div>
    <h2 style="margin-top:4px">Teach the core one thing</h2>
    <p>Short, true, and useful next week. It is recalled automatically when relevant, whichever model is loaded. You are the source, so it is stored as owner-confirmed.</p>
    <div style="display:flex;gap:8px;margin-top:10px">
      <div class="field" style="flex:1"><label>Kind</label><select class="select" id="memType">${TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}</select></div>
      <div class="field" style="flex:1"><label>Scope</label><select class="select" id="memScope">${SCOPES.map((s) => `<option value="${s}">${s.replace('_', ' ')}</option>`).join('')}</select></div>
    </div>
    <div class="field" style="margin-top:8px"><label>Memory</label><textarea class="input" id="memText" placeholder="e.g. The 35B model runs at 217 tok/s with MTP drafts on the 3090."></textarea></div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="memGo">${icon('check', 12)} WRITE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#memGo', card).onclick = async () => {
        const text = $('#memText', card).value.trim();
        if (!text) return;
        const btn = $('#memGo', card);
        btn.disabled = true;
        try {
          await ctx.api.addMemoryEx({ type: $('#memType', card).value, scope: $('#memScope', card).value, text });
          close();
          await load(); events();
          toast('written to the core', { title: 'MEMORY' });
        } catch (err) {
          btn.disabled = false;
          toast(`not saved · ${err.message}`, { title: 'MEMORY', err: true });
        }
      };
    }
  });

  $('#memList', el).onclick = async (e) => {
    const m = e.target.closest('.mem-item');
    if (!m) return;
    let why;
    try { why = await ctx.api.memWhy(m.dataset.mem); } catch (err) { toast(err.message, { title: 'MEMORY', err: true }); return; }
    const hist = (why.history || []).map((h) => `<div class="mem-hist"><span class="tag">v${h.version}</span><span>${esc(h.text)}</span><time>${esc(relTime(h.at))}</time></div>`).join('');
    const evs = (why.events || []).map((x) => `<div class="mem-ev"><i class="ev-${esc(x.op)}"></i><span class="op">${esc(x.op)}</span><span class="who">${esc(x.actor || '')}</span><span class="what">${esc(x.detail || '')}</span><time>${esc(shortTime(x.at))}</time></div>`).join('');
    modal(`<div class="kicker">// ${esc(why.type.toUpperCase())} · v${why.version} · ${esc(shortTime(why.at))}</div>
      <h2 style="margin-top:4px">Why the core remembers this</h2>
      <p style="font-size:13px;color:var(--ink);line-height:1.7">${esc(why.text)}</p>
      <div class="mem-prov mono-sm">
        <div><b>source</b> ${esc(why.source || '—')}${why.source_ref ? ' · ' + esc(why.source_ref) : ''}</div>
        <div><b>written by</b> ${esc(why.actor || '—')} · <b>installation</b> ${esc(String(why.installation || '').replace('inst_', '#'))}</div>
        <div><b>scope</b> ${esc(why.scope)} · <b>verification</b> ${esc(why.verification)} · <b>recalled</b> ${why.uses || 0}×${why.last_used ? ' · last ' + esc(relTime(why.last_used)) : ''}</div>
        <div><b>id</b> ${esc(why.id)}</div>
      </div>
      ${hist ? `<div class="kicker" style="margin-top:12px">// EARLIER VERSIONS</div>${hist}` : ''}
      ${evs ? `<div class="kicker" style="margin-top:12px">// EVENTS</div><div class="mem-events">${evs}</div>` : ''}
      <div class="field" style="margin-top:12px"><label>Correct it (keeps this version as history)</label><textarea class="input" id="memFix">${esc(why.text)}</textarea></div>
      <div class="m-actions">
        <select class="select" id="memScopeSel" style="width:auto">${SCOPES.map((s) => `<option value="${s}" ${s === why.scope ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}</select>
        <button class="btn" id="memVer">${icon('check', 12)} CONFIRM</button>
        <button class="btn" id="memDisp">DISPUTE</button>
        <button class="btn cyan" id="memCorr">CORRECT</button>
        <button class="btn magenta" id="memForget">FORGET</button>
      </div>`, {
      onMount(card, close) {
        const done = async (msg) => { close(); await load(); events(); toast(msg, { title: 'MEMORY' }); };
        const fail = (err) => toast(err.message, { title: 'MEMORY', err: true });
        $('#memCorr', card).onclick = async () => {
          const t = $('#memFix', card).value.trim();
          if (!t || t === why.text) return;
          try { await ctx.api.memCorrect(why.id, t); await done('corrected · the old version stays as history'); } catch (err) { fail(err); }
        };
        $('#memVer', card).onclick = async () => { try { await ctx.api.memVerify(why.id, 'owner_confirmed'); await done('confirmed by you'); } catch (err) { fail(err); } };
        $('#memDisp', card).onclick = async () => { try { await ctx.api.memVerify(why.id, 'disputed'); await done('marked disputed · recall ranks it down'); } catch (err) { fail(err); } };
        $('#memScopeSel', card).onchange = async (ev) => { try { await ctx.api.memScope(why.id, ev.target.value); await done(`scope · ${ev.target.value.replace('_', ' ')}`); } catch (err) { fail(err); } };
        $('#memForget', card).onclick = async () => {
          try {
            const r = await ctx.api.delMemory(why.id);
            if (!r.ok) throw new Error('the core did not have that memory');
            await done('forgotten · removed from recall');
          } catch (err) { fail(err); }
        };
      }
    });
  };
}
