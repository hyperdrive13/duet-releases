/* Crew: the agents, live. One 3D stage (crew3d.js) with the roster, the picked agent and the mission line on it; below it
   the work, the models they run on, the team log and the schedules. The roster templates, the field limits and the team log
   come from the Duet Team UI (Grok's dev team). Events arrive over /api/crew/live; /api/station is read when something changed. */
import { $, $$, esc, icon, toast, modal, every, renderMarkdown, relTime, fmtInt } from '../lib.js';

const GLYPH = { claude: 'CL', gemini: 'GM', chatgpt: 'CG', grok: 'GK', local: 'LC' };
const LIM = { name: 24, role: 120, personality: 600, belief: 240, klass: 40 };
const BUILTIN = new Set(['seravex', 'builder', 'researcher', 'tester', 'docs', 'frontend', 'backend', 'reviewer', 'frontend-doctor', 'backend-doctor']);
const READ = ['read_file', 'list_dir', 'search_files', 'project_map'];
const TEMPLATES = {
  engineer: { klass: 'engineer', role: 'Makes small, tested code changes in the files it is given and nothing else', tools: [...READ, 'write_file', 'edit_file', 'run_command', 'undo_files', 'finish_check'],
    personality: 'You make the smallest change that meets the brief, in the files named and no others. Read before you write. Run the check from the brief and quote its output.' },
  tester: { klass: 'analyst', role: 'Reproduces bugs, writes and runs tests, reports with file:line, never fakes a pass', tools: [...READ, 'write_file', 'run_command'],
    personality: 'You find and prove problems. Reproduce first, then report: steps, expected, actual, file:line. A test you did not run is not a pass. Write only in test folders.' },
  researcher: { klass: 'researcher', role: 'Finds facts and docs; every claim carries its source; says when it does not know', tools: [...READ, 'research', 'web_search', 'fetch_url', 'search_memory', 'library_search', 'library_read'],
    personality: 'You answer with sourced facts. Every claim has a URL or file:line. Prefer primary sources and current versions. If sources disagree or are missing, say so.' },
  systems: { klass: 'engineer', role: 'Reads the machine state, changes only reversible things, notes every change with its way back', tools: [...READ, 'run_command', 'system_status', 'write_file'],
    personality: 'You inspect first and change second. Every change is reversible: back up, write down the way back, prove the result with a command. No deletes of the owner\'s data.' },
  manager: { klass: 'commander', role: 'Plans, splits work into independent parts, delegates with complete briefs, checks before reporting', tools: [...READ, 'plan', 'finish_check', 'crew_run', 'spawn_agent', 'search_memory', 'save_memory', 'system_status', 'load_skill', 'search_skills'],
    personality: 'You lead a small crew. Answer first, short. Split work into parts that do not touch each other. Each brief has goal, paths, limits, result and a check. Check the work yourself before you report.' }
};
const STATUS_PILL = { running: 'yellow', done: 'green', unfinished: 'yellow', failed: 'red', interrupted: 'red', stopped: '', resumed: 'cyan' };
let data = null, stage = null, picked = null, tab = 'work', noteTab = 'log', lastWrite = 0;

const pct = (used, budget) => (budget ? Math.min(100, Math.round((used / budget) * 100)) : 0);
const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
const stars = (n) => '★★★★★'.slice(0, Math.round(n)) + '☆☆☆☆☆'.slice(0, 5 - Math.round(n));
const avg = (a) => (a?.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const running = () => (data?.tasks || []).filter((t) => t.status === 'running');
const isBusy = (p) => (p.working || 0) > 0 || running().some((t) => t.pod === p.name || (p.id === 'seravex' && !t.pod && t.bay === 'local') || (t.workers || []).some((w) => w.pod === p.name && w.status === 'running'));
const nameOf = (p) => (p.id === 'seravex' ? data.headName || 'SERAVEX' : p.name);
/* Live letters-left under a field, as Duet cuts longer text. */
function count(input, max) {
  if (!input) return;
  const c = document.createElement('span'); c.className = 'left mono'; input.after(c);
  const on = () => { const n = input.value.length; c.textContent = `${n} / ${max}`; c.classList.toggle('over', n > max); };
  input.addEventListener('input', on); on();
}

export function render() {
  return `
  <div class="crew">
    <section class="crew-stage" aria-label="Crew, live">
      <div class="crew-scene" id="crewScene"></div>
      <header class="crew-top">
        <div class="crew-title"><h1>Crew</h1><span id="crewLine" class="mono">linking…</span></div>
        <div class="crew-acts"><button class="btn sm" id="replay" title="Show the last recorded work again">${icon('play', 11)} REPLAY</button><button class="btn sm" id="recruit">${icon('plus', 11)} NEW AGENT</button><button class="btn sm magenta" id="stopAll" hidden>${icon('pause', 11)} STOP ALL</button></div>
      </header>
      <nav class="crew-list" id="crewList" aria-label="Agents"></nav>
      <aside class="crew-agent" id="crewAgent" hidden></aside>
      <div class="crew-feed mono" id="crewFeed" aria-live="off"></div>
      <form class="crew-ask" id="crewAsk">
        <select class="select" id="askWho" aria-label="Who gets it"></select>
        <input class="input" id="askText" placeholder="Give the crew a mission…" autocomplete="off"/>
        <button class="btn ghost sm" type="button" id="askMore" title="Choose the model and the way they work">OPTIONS</button>
        <button class="btn cyan" type="submit">${icon('bolt', 12)} GO</button>
      </form>
    </section>
    <div id="crewAppr"></div>
    <div class="crew-tabs mono" role="tablist">${[['work', 'WORK'], ['models', 'MODELS'], ['notes', 'TEAM LOG'], ['plan', 'SCHEDULES'], ['log', 'EVERY EVENT']].map(([k, n]) => `<button role="tab" data-tab="${k}" class="${k === tab ? 'on' : ''}">${n}<em id="n-${k}"></em></button>`).join('')}</div>
    <section class="crew-pane" id="crewPane"></section>
  </div>`;
}

/* ------------------------------------------------------------------- paint */
const same = new WeakMap();
/* Writes HTML only when it changed: nothing flickers, and a scrolled list stays where it is. */
function put(el, html) { if (el && same.get(el) !== html) { same.set(el, html); el.innerHTML = html; } }

function paint() {
  if (!data || !$('#crewList')) return;
  const run = running(), core = data.sys?.core, e = data.sys?.engine || {};
  put($('#crewLine'), `${data.pods.length} agents · <b class="${run.length ? 'hot' : ''}">${run.length ? `${run.length} job${run.length > 1 ? 's' : ''} running` : 'ready'}</b>${core?.last?.out_tokens > 20 ? ` · ${Math.round(core.last.decode_tps)} tok/s` : ''} · ${esc(e.state === 'ready' ? 'model on' : e.state === 'loading' ? 'model loading' : 'no model loaded')}`);
  $('#stopAll').hidden = !run.length;
  const list = [...data.pods].sort((a, b) => (b.id === 'seravex') - (a.id === 'seravex') || isBusy(b) - isBusy(a));
  put($('#crewList'), list.map((p) => `<button data-pick="${esc(p.id)}" class="${isBusy(p) ? 'busy' : ''} ${p.on === false ? 'off' : ''} ${picked === p.id ? 'on' : ''}" style="--pc:${esc(p.color || 'var(--cyan)')}"><i></i><span><b>${esc(nameOf(p))}</b><small>${esc(isBusy(p) ? noteOf(p) : p.on === false ? 'off duty' : p.class || 'agent')}</small></span></button>`).join(''));
  const sel = $('#askWho'), was = sel.value || 'seravex';
  put(sel, list.filter((p) => p.on !== false).map((p) => `<option value="${esc(p.id)}">${esc(nameOf(p))}</option>`).join('')); sel.value = was; if (!sel.value) sel.value = 'seravex';
  put($('#crewAppr'), (data.approvals || []).map((a) => `<div class="crew-ok"><span class="mono">YOUR YES?</span><div><b>${esc(a.actor)}</b> wants <b>${esc(String(a.tool).replace(/_/g, ' '))}</b><small>${esc(String(a.detail).slice(0, 200))}</small></div><button class="btn sm cyan" data-appr="${esc(a.id)}|1">ALLOW ONCE</button><button class="btn sm ghost" data-appr="${esc(a.id)}|0">NO</button></div>`).join(''));
  $('#n-work').textContent = run.length ? ` ${run.length}` : ''; $('#n-models').textContent = ` ${data.bays.length}`;
  paintFeed(); paintAgent(); paintPane();
}
const noteOf = (p) => running().find((t) => t.pod === p.name || (p.id === 'seravex' && !t.pod))?.note || 'working';
function paintFeed() { put($('#crewFeed'), data.log.slice(0, 5).map((r) => `<div><b class="${esc(r.cls)}">${esc(r.who)}</b> ${esc(String(r.msg).slice(0, 110))}</div>`).join('')); }

function paintAgent(force) {
  const box = $('#crewAgent'), p = data.pods.find((x) => x.id === picked);
  box.hidden = !p; $('.crew-stage').classList.toggle('open', Boolean(p));
  if (!p) return;
  if (!force && box.dataset.id === p.id && box.contains(document.activeElement) && document.activeElement.id !== 'agentText') return;
  if (box.dataset.id !== p.id) {
    box.dataset.id = p.id;
    box.innerHTML = `<div class="ca-head" style="--pc:${esc(p.color || 'var(--cyan)')}"><span class="ca-av">${esc(nameOf(p).slice(0, 2).toUpperCase())}</span><div><h2>${esc(nameOf(p))}</h2><small id="caRole"></small></div><button class="icon-btn" id="caX" aria-label="Close">✕</button></div>
      <div class="ca-facts mono" id="caFacts"></div><div class="ca-talk" id="caTalk"></div>
      <form id="agentForm" class="ca-form"><input class="input" id="agentText" placeholder="Message ${esc(nameOf(p))}…" autocomplete="off"/><button class="btn cyan sm" type="submit">SEND</button></form>
      <div class="ca-acts"><button class="btn sm" id="caEdit">EDIT AGENT</button><button class="btn sm ghost" id="caStop">STOP</button></div>`;
  }
  const t = data.tasks.find((x) => x.pod === p.name || (p.id === 'seravex' && !x.pod && x.bay === 'local')), bay = data.allBays.find((b) => b.id === p.bay);
  $('#caRole').textContent = p.role || '';
  put($('#caFacts'), [p.runs ? `${p.runs} runs` : '', `${(p.tools || []).length} tools`, bay ? bay.name : 'your model', p.ratings?.length ? stars(avg(p.ratings)) : ''].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join(''));
  put($('#caTalk'), t ? `<div class="ct-you"><span class="mono">YOU</span>${esc(String(t.text).split('\n\n(')[0].slice(0, 600))}</div><div class="ct-them"><span class="mono">${esc(String(t.status).toUpperCase())} · ${t.toolCalls || 0} TOOLS · ${esc(relTime(t.createdAt))}</span><div class="md">${t.output ? renderMarkdown(String(t.output).slice(0, 5000)) : t.status === 'running' ? `<span class="muted">${esc(t.note || 'working…')}</span>` : `<span class="muted">${esc(t.error || 'no output')}</span>`}</div>${workers(t)}${['done', 'unfinished'].includes(t.status) ? rate(t) : ''}</div>` : `<p class="muted">No work for ${esc(nameOf(p))} yet. Send it a message.</p>`);
  $('#caStop').disabled = t?.status !== 'running'; $('#caStop').dataset.task = t?.id || '';
}
const rate = (t) => `<div class="ct-rate">rate this work <span>${[1, 2, 3, 4, 5].map((n) => `<button data-rate="${esc(t.id)}|${n}" class="${(t.rating || 0) >= n ? 'on' : ''}">★</button>`).join('')}</span></div>`;
const workers = (t) => (t.workers?.length ? `<div class="crew-wk">${t.workers.slice(-12).map((w) => `<div><i class="${esc(w.status)}"></i><b>${esc(w.pod)}</b><span>${esc(String(w.prompt).slice(0, 90))}</span>${w.status === 'running' ? `<button class="btn sm ghost" data-wstop="${esc(t.id)}|${esc(w.id)}">STOP</button>` : w.status === 'interrupted' || w.status === 'failed' ? `<button class="btn sm ghost" data-wresume="${esc(t.id)}|${esc(w.id)}">AGAIN</button>` : `<em class="mono">${esc(w.status)}</em>`}</div>`).join('')}</div>` : '');

const PANES = {
  work: () => (data.tasks.length ? `<div class="crew-jobs">${data.tasks.slice(0, 24).map((t) => `<article class="crew-job ${esc(t.status)}" data-task="${esc(t.id)}" tabindex="0"><div><span class="pill ${STATUS_PILL[t.status] || ''}">${esc(String(t.status).toUpperCase())}</span><b>${esc(t.pod || (t.bay === 'local' ? data.headName : t.bay))}</b><time>${esc(relTime(t.createdAt))}</time></div><p>${esc(String(t.text).split('\n\n(')[0].slice(0, 170))}</p>${t.status === 'running' ? `<small>${esc(t.note || 'working…')}</small>` : ''}${workers(t)}<footer class="mono">${t.toolCalls || 0} tools${t.workers?.length ? ` · ${t.workers.length} helpers` : ''}${t.usage ? ` · ${fmtInt((t.usage.prompt_tokens || 0) + (t.usage.completion_tokens || 0))} tok` : ''}</footer></article>`).join('')}</div>` : '<div class="empty">No work yet. Give the crew a mission above.</div>'),
  models: () => `<div class="crew-bays">${data.bays.map((b) => `<button data-bay="${esc(b.id)}" style="--bc:${esc(b.color)}" class="${b.working ? 'busy' : ''}"><span class="ca-av">${GLYPH[b.id] || esc(b.id.slice(0, 2).toUpperCase())}</span><div><b>${esc(b.name)}</b><small>${esc(b.kind === 'main' ? data.sys?.engine?.model || 'no model loaded' : b.model || 'no model')}</small><small class="mono">${b.runs || 0} runs · ${fmtK(b.usedToday)} tokens today · ${pct(b.usedToday, b.budget)}% of the day</small></div></button>`).join('')}<button id="connectBay" class="add">${icon('plus', 14)}<div><b>Connect a model</b><small>Grok, Gemini, ChatGPT or any key</small></div></button></div>${engineRow()}`,
  plan: () => `<div class="crew-row"><button class="btn sm" id="schedNew">${icon('plus', 10)} NEW SCHEDULE</button><button class="btn sm ghost" id="integrations">WHERE RESULTS GO</button></div>${data.schedules.length ? data.schedules.map((s) => `<div class="crew-line"><button class="link" data-sched-edit="${esc(s.id)}"><b>${esc(s.name)}</b><small>${esc(s.when || '')}${s.lastRun ? ` · last ${esc(relTime(s.lastRun))} · ${esc(s.lastStatus || '')}` : ''}</small></button><button class="pill ${s.active ? 'green' : ''}" data-sched="${esc(s.id)}">${s.running ? 'RUNNING' : s.active ? 'ON' : 'OFF'}</button></div>`).join('') : '<div class="empty">No schedules.</div>'}`,
  log: () => `<div class="logbox">${data.log.map((r) => `<div><span class="t">${esc(r.t)}</span><span class="${esc(r.cls)}">${esc(r.who)}</span> <span>${esc(r.msg)}</span></div>`).join('')}</div>`,
  notes: () => notes
};
function engineRow() {
  const c = data.sys?.core; if (!c) return '';
  const cell = (n, v, f) => `<div><span>${n}</span><b class="mono">${v}</b><i style="--w:${Math.round(100 * Math.max(0, Math.min(1, f)))}%"></i></div>`;
  return `<div class="crew-eng">${cell('Model on the card', `${Math.round(100 * c.expert_slots / Math.max(1, c.experts_total))}%`, c.expert_slots / Math.max(1, c.experts_total))}${cell('Card memory', `${c.vram_used_gb.toFixed(1)} / ${c.vram_total_gb.toFixed(0)} GB`, c.vram_used_gb / c.vram_total_gb)}${cell('PC memory', `${(data.sys.ramUsed / 2 ** 30).toFixed(0)} / ${(data.sys.ramTotal / 2 ** 30).toFixed(0)} GB`, data.sys.ramUsed / data.sys.ramTotal)}${cell('Agents kept ready', String((c.state_cache?.ram_states || 0) + (c.state_cache?.ssd_states || 0)), (c.state_cache?.ram_states || 0) / 24)}</div>`;
}
let notes = '<div class="empty">reading…</div>';
function paintPane() { if (tab !== 'notes' || same.get($('#crewPane')) == null) put($('#crewPane'), PANES[tab]()); }
async function loadNotes(ctx) {
  try {
    const n = await ctx.api.get(`/api/crew/notes?which=${noteTab}`);
    const secs = n.text.split(/\n(?=## )/).filter((x) => x.trim()); if (noteTab === 'log') secs.reverse();      // newest first
    notes = `<div class="crew-row"><button class="btn sm ${noteTab === 'log' ? 'cyan' : 'ghost'}" data-note="log">TEAM LOG</button><button class="btn sm ${noteTab === 'playbook' ? 'cyan' : 'ghost'}" data-note="playbook">PLAYBOOK</button><input class="input" id="noteFind" placeholder="Find in it…"/><small class="mono muted">${esc(n.file || '')}</small></div>
      ${n.error ? `<div class="empty">${esc(n.error)}</div>` : !n.file ? '<div class="empty">Choose the file in Matrix → Team log. Outside agents (Grok, Claude) and you write to it; it is only shown here.</div>' : secs.slice(0, 40).map((x) => `<article class="crew-note md">${renderMarkdown(x.slice(0, 14000))}</article>`).join('')}`;
  } catch (err) { notes = `<div class="empty">${esc(err.message)}</div>`; }
  if (tab === 'notes') put($('#crewPane'), notes);
}

function pick(ctx, id) { picked = id === picked ? null : id; stage?.focus(picked); if (data) paint(); }

let pending = null, asked = 0;
/* At most one read of the station every 350 ms, however many events come in. */
async function refresh(ctx, now) {
  if (!now) { if (pending) return; pending = setTimeout(() => { pending = null; refresh(ctx, true); }, Math.max(0, 350 - (Date.now() - asked))); return; }
  asked = Date.now();
  const d = await ctx.api.get('/api/station');
  d.allBays = d.bays; d.bays = d.bays.filter((b) => b.kind === 'main' || b.ready); d.headName = ctx.state.settings?.agent_name || 'SERAVEX';
  data = d; if (!$('#crewList')) return;
  stage?.update(d); stage?.writing(d.tasks.some((t) => t.status === 'running' && t.bay === 'local')); paint();
}

function newAgentModal(ctx) {
  const tools = data?.tools || [];
  modal(`
    <div class="kicker">// CREW · NEW AGENT</div>
    <h2 style="margin-top:4px">A new specialist</h2>
    <p>Pick a starting point, give it one job, and it joins the crew.</p>
    <div class="crew-tpl">${Object.entries(TEMPLATES).map(([k, t]) => `<button class="btn" data-tpl="${k}"><b>${k}</b><small>${esc(t.role)}</small></button>`).join('')}</div>
    <div class="form-grid" style="margin-top:10px"><div class="field"><label>Name</label><input class="input" id="podName" placeholder="e.g. archivist"/><small class="mono muted" id="podSlug"></small></div><div class="field"><label>Class</label><input class="input" id="podClass" placeholder="engineer"/></div></div>
    <div class="field" style="margin-top:8px"><label>Its one job</label><input class="input" id="podRole" placeholder="e.g. indexes old runs and answers from them"/></div>
    <div class="field" style="margin-top:8px"><label>How it works and talks</label><textarea class="input" id="podPers"></textarea></div>
    <details style="margin-top:8px"><summary class="mono-sm">TOOLS · <span id="podTn"></span></summary><div class="grid-2" style="margin-top:6px">${tools.map((t) => `<label class="check"><input type="checkbox" data-tool="${esc(t)}"/><span><b>${esc(t.replace(/_/g, ' '))}</b></span></label>`).join('')}</div></details>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="podGo">${icon('plus', 12)} ADD TO THE CREW</button></div>`, {
    onMount(card, close) {
      const f = { n: $('#podName', card), c: $('#podClass', card), r: $('#podRole', card), p: $('#podPers', card) }, boxes = $$('[data-tool]', card);
      const slug = () => f.n.value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, LIM.name).replace(/-+$/, '');
      const say = () => { $('#podTn', card).textContent = `${boxes.filter((b) => b.checked).length} chosen`; const s = slug(); $('#podSlug', card).textContent = s && s !== f.n.value ? `saved as ${s}` : ''; };
      const use = (k) => { const t = TEMPLATES[k]; f.c.value = t.klass; f.r.value = t.role; f.p.value = t.personality; boxes.forEach((b) => { b.checked = t.tools.includes(b.dataset.tool); }); [f.r, f.p].forEach((x) => x.dispatchEvent(new Event('input'))); $$('[data-tpl]', card).forEach((b) => b.classList.toggle('cyan', b.dataset.tpl === k)); say(); };
      count(f.r, LIM.role); count(f.p, LIM.personality); card.addEventListener('input', say); $('[data-close]', card).onclick = close;
      $$('[data-tpl]', card).forEach((b) => { b.onclick = () => use(b.dataset.tpl); }); use('engineer'); f.n.focus();
      $('#podGo', card).onclick = async () => {
        if (!slug()) return toast('give it a name', { title: 'CREW', err: true });
        if (f.r.value.length > LIM.role || f.p.value.length > LIM.personality) return toast('a text is too long: Duet would cut it', { title: 'CREW', err: true });
        try { const r = await ctx.api.post('/api/pods', { name: slug(), role: f.r.value.trim(), class: f.c.value.trim(), personality: f.p.value.trim(), tools: boxes.filter((b) => b.checked).map((b) => b.dataset.tool) }); close(); toast(`${r.pod.name} joined the crew`, { title: 'CREW' }); await refresh(ctx, true); picked = null; pick(ctx, r.pod.id); }
        catch (err) { toast(err.message, { title: 'CREW', err: true }); }
      };
    }
  });
}

function connectModal(ctx) {
  const off = (data?.allBays || []).filter((b) => !(b.kind === 'main' || b.ready));
  if (!off.length) return toast('every model is connected', { title: 'MODELS' });
  modal(`<div class="kicker">// CREW · CONNECT A MODEL</div><h2 style="margin-top:4px">Add an outside model</h2><p>It joins once it has a working key or sign-in. Your own model is always aboard.</p>
    <div style="display:grid;gap:6px;margin-top:10px">${off.map((b) => `<button class="btn" data-cb="${esc(b.id)}" style="justify-content:flex-start">${esc(b.name)} <span class="muted" style="margin-left:8px">${esc(b.role)}</span></button>`).join('')}</div>
    <div class="m-actions"><button class="btn ghost" data-close>Close</button></div>`, { onMount(card, close) { $('[data-close]', card).onclick = close; card.addEventListener('click', (e) => { const x = e.target.closest('[data-cb]'); if (!x) return; close(); const b = off.find((y) => y.id === x.dataset.cb); if (b) bayModal(ctx, b); }); } });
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
    <label class="check" style="margin-top:8px"><input type="checkbox" id="dOn" ${p.on !== false ? 'checked' : ''}/><span><b>On duty</b><small>an agent off duty gets no work</small></span></label>
    <div class="m-actions">${BUILTIN.has(p.id) ? '' : '<button class="btn ghost" id="dDel" style="margin-right:auto">REMOVE</button>'}<button class="btn ghost" data-close>Close</button><button class="btn" id="dComms">TALK</button><button class="btn cyan" id="dSave">SAVE DOSSIER</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const post = (patch) => ctx.api.post(`/api/pods/${encodeURIComponent(p.id)}`, patch);
      card.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-bel]');
        if (!b) return;
        const [id, status] = b.dataset.bel.split('|');
        try { const r = await post({ belief: { id, status } }); close(); refresh(ctx, true).then(() => dossierModal(ctx, r.pod)); } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      });
      $('#dAddBelief', card).onclick = async () => {
        const v = $('#dNewBelief', card).value.trim();
        if (!v) return;
        try { const r = await post({ addBelief: v }); close(); refresh(ctx, true).then(() => dossierModal(ctx, r.pod)); } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      };
      $('#dComms', card).onclick = () => { close(); pick(ctx, p.id); $('#agentText')?.focus(); };
      count($('#dRole', card), LIM.role); count($('#dPers', card), LIM.personality); count($('#dClass', card), LIM.klass); count($('#dNewBelief', card), LIM.belief);
      const del = $('#dDel', card);
      if (del) del.onclick = async () => {
        if (del.dataset.sure !== '1') { del.dataset.sure = '1'; del.textContent = 'REALLY REMOVE?'; return; }
        try { await ctx.api.del(`/api/pods/${encodeURIComponent(p.id)}`); close(); picked = null; toast(`${p.name} removed`, { title: 'CREW' }); refresh(ctx, true); } catch (err) { toast(err.message, { title: 'CREW', err: true }); }
      };
      $('#dSave', card).onclick = async () => {
        try {
          await post({ on: $('#dOn', card).checked, class: $('#dClass', card).value.trim(), role: $('#dRole', card).value.trim(), bay: $('#dBay', card).value, model: $('#dModel', card).value.trim(), personality: $('#dPers', card).value.trim(), tools: $$('[data-dtool]', card).filter((c) => c.checked).map((c) => c.dataset.dtool) });
          toast('dossier saved', { title: 'CREW' });
          close();
          refresh(ctx);
        } catch (err) { toast(err.message, { title: 'DOSSIER', err: true }); }
      };
    }
  });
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
/* Shows the recorded events of the last work again, faster: the same signals, marked as a replay. */
let replaying = 0;
function replay() {
  if (!data || !stage || replaying) return;
  const rows = data.log.slice(0, 40).reverse(), root = $('.crew-stage'); if (!rows.length) return toast('nothing recorded yet', { title: 'CREW' });
  root.classList.add('replay'); let i = 0;
  replaying = setInterval(() => {
    const r = rows[i++];
    if (!r || !$('.crew-stage')) { clearInterval(replaying); replaying = 0; root.classList.remove('replay'); return; }
    if (/dispatched|spawned|summoned/.test(r.msg)) stage.worker({ who: r.who, on: true });
    else if (/^(done|not finished|task (done|unfinished))/.test(r.msg)) stage.worker({ who: r.who, on: false, status: /^(done|task done)/.test(r.msg) ? 'done' : 'failed' });
    else { const tool = (data.tools || []).find((t) => String(r.msg).startsWith(t)); if (tool) { stage.act({ who: r.who, tool, on: true }); setTimeout(() => stage?.act({ who: r.who, tool, on: false, ok: r.cls !== 're' }), 500); } }
  }, 260);
}

export function mount(el, ctx) {
  data = null; picked = null; notes = '<div class="empty">reading…</div>';
  let gone = false;
  import('../crew3d.js').then(({ mountCrew3D }) => {
    const box = $('#crewScene'); if (gone || !box) return;
    stage = mountCrew3D(box, { onPick: (id) => { if (id) { picked = null; pick(ctx, id); } else if (picked) pick(ctx, picked); } });
    if (data) stage.update(data);
    window.__crewStage = stage;
  }).catch((e) => { console.warn('crew3d', e); $('.crew-stage')?.classList.add('flat'); });      // no WebGL: the page works without the scene
  const es = new EventSource('/api/crew/live');
  es.onmessage = (m) => {
    let e; try { e = JSON.parse(m.data); } catch { return; }
    if (e.type === 'act') { stage?.act(e); return; }
    if (e.type === 'worker') stage?.worker(e);
    if (e.type === 'task') stage?.worker({ who: e.who, on: e.on, status: e.status });
    if (e.type === 'log' && data) { data.log.unshift(e.row); data.log.length = Math.min(data.log.length, 80); paintFeed(); if (tab === 'log') paintPane(); if (e.row.cls === 'cy') return; }
    refresh(ctx);
  };
  const stop = every(8000, () => (document.hidden ? null : refresh(ctx, true)));                  // the engine's numbers, and a missed event
  ctx.state.cleanup.push(() => { gone = true; es.close(); stop(); clearTimeout(pending); pending = null; clearInterval(replaying); replaying = 0; stage?.dispose(); stage = null; window.__crewStage = null; });

  const post = async (url, b, title) => { try { const r = await ctx.api.post(url, b || {}); refresh(ctx); return r; } catch (err) { toast(err.message, { title: title || 'CREW', err: true }); return null; } };
  const send = (id, text) => post('/api/comms', { pod: id, text });
  el.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ask = e.target.id === 'crewAsk', box = $(ask ? '#askText' : '#agentText'), text = box?.value.trim(); if (!text) return;
    if (await send(ask ? $('#askWho').value : picked, text)) { box.value = ''; if (ask && picked !== $('#askWho').value) { picked = null; pick(ctx, $('#askWho').value); } }
  });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('[data-task]')) taskModal(ctx, e.target.dataset.task); });
  el.addEventListener('input', (e) => { if (e.target.id !== 'noteFind') return; const q = e.target.value.trim().toLowerCase(); $$('.crew-note').forEach((n) => { n.hidden = Boolean(q) && !n.textContent.toLowerCase().includes(q); }); });
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('button, [data-task]'); if (!b || !data) return;
    const d = b.dataset, [x, y] = String(d.wstop || d.wresume || d.rate || d.appr || '').split('|');
    if (d.pick) return pick(ctx, d.pick);
    if (d.tab) { tab = d.tab; $$('[data-tab]').forEach((t) => t.classList.toggle('on', t === b)); put($('#crewPane'), PANES[tab]()); if (tab === 'notes') loadNotes(ctx); return; }
    if (d.note) { noteTab = d.note; return loadNotes(ctx); }
    if (d.wstop) return post(`/api/tasks/${x}/workers/${y}/stop`);
    if (d.wresume) return post(`/api/tasks/${x}/workers/${y}/resume`);
    if (d.rate) return post(`/api/tasks/${x}/rate`, { stars: Number(y) });
    if (d.appr) return post(`/api/approvals/${x}`, { ok: y === '1' });
    if (d.bay) { const v = data.bays.find((z) => z.id === d.bay); return v && bayModal(ctx, v); }
    if (d.sched) { const s = data.schedules.find((z) => z.id === d.sched); return s && post('/api/schedules', { id: s.id, active: !s.active }, 'SCHEDULE'); }
    if (d.schedEdit) { const s = data.schedules.find((z) => z.id === d.schedEdit); return s && scheduleModal(ctx, s); }
    switch (b.id) {
      case 'caX': return pick(ctx, picked);
      case 'caEdit': { const p = data.pods.find((z) => z.id === picked); return p && dossierModal(ctx, p); }
      case 'caStop': return post(`/api/tasks/${d.task}/stop`);
      case 'stopAll': for (const t of running()) await post(`/api/tasks/${t.id}/stop`); return undefined;
      case 'recruit': return newAgentModal(ctx);
      case 'replay': return replay();
      case 'connectBay': return connectModal(ctx);
      case 'schedNew': return scheduleModal(ctx, {});
      case 'integrations': return integrationsModal(ctx);
      case 'askMore': { const who = $('#askWho').value; dispatchModal(ctx, who === 'seravex' ? {} : { pod: data.pods.find((p) => p.id === who)?.name }); const t = $('#taskText'); if (t) t.value = $('#askText').value; return undefined; }
    }
    if (d.task) return taskModal(ctx, d.task);
  });
}
