import { $, $$, esc, icon, toast, modal } from '../lib.js';

/* Skills (HOW) · Recipes (WHAT) · Routines (WHEN) · Market.
   Skills are text-only SKILL.md know-how that agents load when a job calls for it;
   a skill whose gear (tools) an agent lacks stays dormant for that agent. */
let tab = 'library';
let S = null;
const GEAR_LABEL = { dish: 'Dish · web', cabinet: 'Cabinet · files', workbench: 'Workbench · terminal', orchestrator: 'Orchestrator · sub-agents', memory: 'Memory' };

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// SKILLS · HOW · WHAT · WHEN</div>
      <h1>Teach the crew.<br>Once, for every agent.</h1>
      <div class="sub">Built into the backend: every chat and agent task gets the full text of its most relevant skills, so your models just know. A skill is written know-how for a kind of job. A recipe is a deliverable you'll want again. A routine puts a recipe on a schedule. Skills never add powers: an agent without the gear a skill needs keeps it dormant.</div>
    </div>
    <div class="head-actions">
      <button class="btn cyan" id="skNew">${icon('plus', 13)} NEW SKILL</button>
      <button class="btn" id="rcNew">${icon('plus', 13)} NEW RECIPE</button>
      <button class="btn" id="skImport">${icon('download', 13)} IMPORT FROM THIS PC</button>
    </div>
  </div>
  <div class="sk-tabs" id="skTabs">
    ${['library', 'build', 'recipes', 'routines', 'market'].map((t) => `<button class="sk-tab ${t === tab ? 'on' : ''}" data-tab="${t}">${t.toUpperCase()}</button>`).join('')}
  </div>
  <div id="skBody"><div class="empty">loading skills…</div></div>`;
}

function libraryHTML() {
  if (!S.skills.length) return '<div class="empty">no skills yet · build one or install from the market</div>';
  // the collections of other people that nobody said yes to stay in the list above: thousands of cards make the page slow
  return `<div class="sk-grid">${S.skills.filter((s) => !(s.from && s.news === 'waits for your yes')).map((s) => `
    <div class="sk-card ${s.enabled ? '' : 'off'}">
      <div class="sk-top"><b>${esc(s.name)}</b><span class="pill ${s.source === 'builtin' ? 'cyan' : s.source === 'mine' ? 'magenta' : s.source === 'imported' ? 'violet' : 'green'}">${s.source === 'builtin' ? 'BUILT IN' : s.source === 'mine' ? 'YOURS' : s.source === 'imported' ? 'FROM THIS PC' : 'INSTALLED'}</span></div>
      <div class="sk-desc" title="${esc(s.description || '')}">${esc(s.description || 'no description')}</div>
      <div class="sk-req">${s.requires.length ? s.requires.map((r) => `<i>${esc(GEAR_LABEL[r] || r)}</i>`).join('') : '<i>no gear needed</i>'}</div>
      <div class="sk-foot mono"><span>${s.news ? `<b style="color:var(--yellow)">${esc(s.news)}</b> · ` : ''}${esc(s.slug)}${s.version ? ` · ${esc(s.version)}` : ''}${s.author ? ` · ${esc(s.author)}` : ''}</span>
        <span><button class="btn ghost sm" data-view="${esc(s.slug)}">VIEW</button>${s.source === 'mine' ? `<button class="btn ghost sm" data-edit="${esc(s.slug)}">EDIT</button>` : ''}<button class="btn sm" data-toggle="${esc(s.slug)}">${s.enabled ? 'DISABLE' : 'ENABLE'}</button>${s.source !== 'builtin' ? `<button class="btn ghost sm" data-del="${esc(s.slug)}">×</button>` : ''}</span></div>
    </div>`).join('')}</div>`;
}

function buildHTML(pre = {}) {
  const bays = (S.bays || []).filter((b) => b.kind === 'main' || b.ready);
  return `<div class="sk-build">
    <section class="panel pad">
      <div class="kicker">// PROMPT A SKILL</div>
      <p class="muted" style="font-size:12px;margin:6px 0 8px">Describe the job and how you want it done. A model drafts the SKILL.md; you edit it before saving.</p>
      <textarea class="input" id="skPrompt" style="min-height:110px" placeholder="e.g. A skill for reviewing a pull request: read the diff, run the tests, list real bugs only with file:line, and end with a one-line verdict.">${esc(pre.prompt || '')}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px;align-items:center"><select class="select" id="skDraftBay" style="max-width:220px">${bays.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}</select><button class="btn cyan" id="skDraft">${icon('bolt', 12)} DRAFT IT</button><span class="mono-sm" id="skDraftState"></span></div>
    </section>
    <section class="panel pad">
      <div class="kicker">// SKILL EDITOR</div>
      <div class="form-grid" style="margin-top:8px">
        <div class="field"><label>Name</label><input class="input" id="skName" value="${esc(pre.name || '')}" placeholder="Release Notes"/></div>
        <div class="field"><label>Slug</label><input class="input" id="skSlug" value="${esc(pre.slug || '')}" placeholder="release-notes (auto)"/></div>
      </div>
      <div class="field" style="margin-top:8px"><label>Description · when an agent should use it</label><input class="input" id="skDesc" value="${esc(pre.description || '')}"/></div>
      <div class="field" style="margin-top:8px"><label>Gear it needs (agents without it keep the skill dormant)</label>
        <div class="grid-2">${Object.keys(S.gear).map((g) => `<label class="check"><input type="checkbox" data-gear="${g}" ${(pre.requires || []).includes(g) ? 'checked' : ''}/><span><b>${esc(GEAR_LABEL[g] || g)}</b> <small class="muted">${esc(S.gear[g].join(', '))}</small></span></label>`).join('')}</div></div>
      <div class="field" style="margin-top:8px"><label>Know-how (Markdown)</label><textarea class="input mono" id="skBodyText" style="min-height:260px;font-size:11.5px">${esc(pre.body || '## When to use\n\n## Steps\n1. \n\n## Checks before finishing\n- \n\n## Output\n')}</textarea></div>
      <div class="m-actions"><button class="btn ghost" id="skTest">TEST ON A CREW MEMBER</button><button class="btn cyan" id="skSave">${icon('check', 12)} SAVE SKILL</button></div>
    </section>
  </div>`;
}

function recipesHTML() {
  const list = S.recipes;
  return `<div class="sk-grid">${list.length ? list.map((r) => `
    <div class="sk-card">
      <div class="sk-top"><b>${esc(r.name)}</b><span class="pill">${r.runs || 0} RUNS</span></div>
      <div class="sk-desc">${esc((r.output || r.steps || '').slice(0, 160) || 'no output defined')}</div>
      <div class="sk-req">${r.inputs.map((i) => `<i>${esc(i)}</i>`).join('')}${r.skills.map((k) => `<i class="sk-s">${esc(k)}</i>`).join('')}</div>
      <div class="sk-foot mono"><span>${esc(r.pod || 'any agent')} · ${esc(r.bay || 'local')}</span><span><button class="btn ghost sm" data-redit="${esc(r.id)}">EDIT</button><button class="btn cyan sm" data-rrun="${esc(r.id)}">RUN</button><button class="btn ghost sm" data-rdel="${esc(r.id)}">×</button></span></div>
    </div>`).join('') : '<div class="empty">no recipes yet · a recipe is a deliverable you want again: its inputs, steps and output</div>'}</div>`;
}

function routinesHTML() {
  const sch = S.schedules || [];
  return `<div class="panel pad"><div class="kicker">// ROUTINES · A RECIPE ON A SCHEDULE</div>
    <p class="muted" style="font-size:12px">Attach a recipe to any schedule; the schedule then runs that recipe, delivered where the schedule says. Create schedules on the Station page.</p>
    ${sch.length ? sch.map((s) => `<div class="roster-row"><div><div class="pname mono" style="font-size:10px">${esc(s.name)} · ${esc(s.when || s.kind)}</div><div class="mono-sm" style="font-size:8px">${s.active ? 'ARMED' : 'PAUSED'} · to ${esc(s.to)}</div></div>
      <select class="select" data-routine="${esc(s.id)}" style="max-width:260px"><option value="">plain task (no recipe)</option>${S.recipes.map((r) => `<option value="${esc(r.id)}" ${s.recipe === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>`).join('') : '<div class="empty">no schedules yet</div>'}</div>`;
}

let market = null;
function marketHTML() {
  if (!market) return '<div class="empty">reading the catalogs…</div>';
  const items = market.catalog.filter((x) => !x.error);
  const errs = market.catalog.filter((x) => x.error);
  return `<div class="panel pad" style="margin-bottom:12px"><div class="kicker">// CATALOGS</div>
      <p class="muted" style="font-size:12px">Any registry in the starnet-skill-registry/v1 format. Every file is checked against its published SHA-256, only text files are accepted, and each is scanned before it is stored.</p>
      <div style="display:flex;gap:8px"><input class="input" id="mkRegs" value="${esc(market.registries.join(', '))}"/><button class="btn" id="mkSave">SAVE</button></div>
      ${errs.map((e) => `<div class="mono-sm" style="color:var(--red);margin-top:6px">${esc(e.registry)} · ${esc(e.error)}</div>`).join('')}</div>
    <div class="searchbar">${icon('search', 13)}<input class="input" id="mkSearch" placeholder="Search ${items.length} skills…"/></div>
    <div class="sk-grid" id="mkGrid">${items.map((s) => `
      <div class="sk-card" data-mk="${esc((s.name + ' ' + s.description + ' ' + (s.category || '')).toLowerCase())}">
        <div class="sk-top"><b>${esc(s.name)}</b><span class="pill">${esc(s.category || 'skill')}</span></div>
        <div class="sk-desc">${esc(s.description)}</div>
        <div class="sk-req">${(s.requires || []).map((r) => `<i>${esc(GEAR_LABEL[r] || r)}</i>`).join('')}</div>
        <div class="sk-foot mono"><span>${esc(s.author || '')} · ${esc(s.license || '')} · ${esc(s.version || '')}</span>${s.installed ? '<span class="pill green">INSTALLED</span>' : `<button class="btn cyan sm" data-install="${esc(s.registry)}|${esc(s.slug)}">INSTALL</button>`}</div>
      </div>`).join('')}</div>`;
}

function paint() {
  const body = document.getElementById('skBody');
  if (!body || !S) return;
  $$('.sk-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  body.innerHTML = tab === 'library' ? waitingHTML() + libraryHTML() : tab === 'build' ? buildHTML() : tab === 'recipes' ? recipesHTML() : tab === 'routines' ? routinesHTML() : marketHTML();
}

const waiting = () => (S?.skills || []).filter((s) => s.news === 'waits for your yes');
const waitingHTML = () => (waiting().length ? `<div class="panel" style="display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 14px;margin-bottom:12px"><span><b>${waiting().filter((s) => !s.from).length} skills made for you wait for your yes</b>${waiting().some((s) => s.from) ? `, and ${waiting().filter((s) => s.from).length} from other people's collections` : ''}. <span class="muted">Until then no agent uses them.</span></span><button class="btn cyan" data-yesall>READ THE LIST</button></div>` : '');
function yesAll(ctx) {
  const list = waiting(), own = list.filter((s) => !s.from), packs = new Map();
  for (const s of list) if (s.from) packs.set(s.from, [...(packs.get(s.from) || []), s]);
  const row = (s, on) => `<label class="check" style="display:flex;gap:8px;margin-bottom:8px"><input type="checkbox" data-yes="${esc(s.slug)}" ${on ? 'checked' : ''}/><span><b>${esc(s.name)}</b><br/><span class="muted" style="font-size:12px">${esc(s.description)}</span></span></label>`;
  // what other people wrote starts unticked: a skill in use is read by the agents as an instruction
  modal(`<div class="kicker">// SKILLS · YOUR YES</div><h2 style="margin-top:4px">${own.length ? `${own.length} skills made for you` : 'Skills from other people'}</h2>
    <div style="max-height:55vh;overflow:auto;margin-top:8px">${own.map((s) => row(s, true)).join('')}
    ${packs.size ? `<p class="muted" style="margin:14px 0 8px">From other people's collections · nothing here is ticked. Agents follow a skill they use, so tick only what you want.</p>` : ''}
    ${[...packs].sort((a, b) => b[1].length - a[1].length).map(([from, l]) => `<details data-pack="${esc(from)}" style="margin-bottom:8px"><summary style="cursor:pointer;padding:6px 0"><b>${esc(from)}</b> <span class="muted">· ${l.length} skills</span></summary><div data-rows></div></details>`).join('')}</div>
    <div class="m-actions"><span class="muted" id="yesN" style="margin-right:auto"></span><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="yesGo">SWITCH ON THE TICKED ONES</button></div>`, {
    onMount(card, close) {
      const count = () => { const n = $$('[data-yes]', card).filter((x) => x.checked).length; $('#yesN', card).textContent = `${n} ticked`; $('#yesGo', card).disabled = !n; };
      card.addEventListener('change', count); count();
      // thousands of rows only when somebody opens the collection
      for (const d of $$('[data-pack]', card)) d.addEventListener('toggle', () => { const box = $('[data-rows]', d); if (d.open && !box.firstChild) box.innerHTML = packs.get(d.dataset.pack).map((s) => row(s, false)).join(''); });
      $('[data-close]', card).onclick = close;
      $('#yesGo', card).onclick = async (e) => {
        e.target.disabled = true; let n = 0;
        // one after the other: the PIN is asked for once, and a wrong one stops here
        try { for (const x of $$('[data-yes]', card).filter((x) => x.checked)) { await ctx.api.post(`/api/skills/${x.dataset.yes}`, { enabled: true, brief: true }); n++; } close(); toast(`${n} skills switched on`, { title: 'SKILLS' }); }
        catch (err) { e.target.disabled = false; toast(`${n} switched on, then: ${err.message}`, { title: 'SKILLS', err: true }); }
        load(ctx);
      };
    }
  });
}

async function load(ctx) {
  const [sk, st] = await Promise.all([ctx.api.get('/api/skills'), ctx.api.get('/api/station').catch(() => ({}))]);
  S = { ...sk, schedules: st.schedules || [], bays: st.bays || [], pods: st.pods || [] };
  paint();
}

function recipeModal(ctx, r = {}) {
  modal(`<div class="kicker">// RECIPE · WHAT TO PRODUCE</div><h2 style="margin-top:4px">${r.id ? 'Edit recipe' : 'New recipe'}</h2>
    <div class="form-grid" style="margin-top:8px">
      <div class="field"><label>Name</label><input class="input" id="rName" value="${esc(r.name || '')}" placeholder="Weekly repo digest"/></div>
      <div class="field"><label>Inputs (comma list)</label><input class="input" id="rIn" value="${esc((r.inputs || []).join(', '))}" placeholder="repo, since"/></div>
      <div class="field"><label>Crew member</label><select class="select" id="rPod"><option value="">any agent</option>${S.pods.map((p) => `<option ${r.pod === p.name ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Bay</label><select class="select" id="rBay">${S.bays.filter((b) => b.kind === 'main' || b.ready).map((b) => `<option value="${esc(b.id)}" ${r.bay === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></div>
    </div>
    <div class="field" style="margin-top:8px"><label>Skills to load</label><div class="grid-2">${S.skills.filter((s) => s.enabled || (r.skills || []).includes(s.slug)).map((s) => `<label class="check"><input type="checkbox" data-rsk="${esc(s.slug)}" ${(r.skills || []).includes(s.slug) ? 'checked' : ''}/><span><b>${esc(s.name)}</b></span></label>`).join('')}</div></div>
    <div class="field" style="margin-top:8px"><label>Steps</label><textarea class="input" id="rSteps">${esc(r.steps || '')}</textarea></div>
    <div class="field" style="margin-top:8px"><label>Output · exactly what to deliver</label><textarea class="input" id="rOut">${esc(r.output || '')}</textarea></div>
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="rSave">SAVE RECIPE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#rSave', card).onclick = async () => {
        try {
          await ctx.api.post('/api/recipes', { id: r.id, name: $('#rName', card).value.trim() || 'Recipe', inputs: $('#rIn', card).value, pod: $('#rPod', card).value, bay: $('#rBay', card).value, steps: $('#rSteps', card).value, output: $('#rOut', card).value, skills: $$('[data-rsk]', card).filter((c) => c.checked).map((c) => c.dataset.rsk) });
          close(); tab = 'recipes'; load(ctx);
        } catch (err) { toast(err.message, { title: 'RECIPE', err: true }); }
      };
    }
  });
}

function runRecipeModal(ctx, r) {
  modal(`<div class="kicker">// RUN RECIPE</div><h2 style="margin-top:4px">${esc(r.name)}</h2>
    ${r.inputs.map((i) => `<div class="field" style="margin-top:8px"><label>${esc(i)}</label><input class="input" data-rin="${esc(i)}"/></div>`).join('') || '<p class="muted">no inputs</p>'}
    <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="rGo">${icon('bolt', 12)} RUN</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      $('#rGo', card).onclick = async () => {
        const values = Object.fromEntries($$('[data-rin]', card).map((x) => [x.dataset.rin, x.value]));
        try { const t = await ctx.api.post(`/api/recipes/${r.id}/run`, { values }); close(); toast(`running · task ${t.task.id} · watch it on the Station`, { title: 'RECIPE' }); load(ctx); }
        catch (err) { toast(err.message, { title: 'RECIPE', err: true }); }
      };
    }
  });
}

function parseSkill(text) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text);
  const meta = {};
  if (m) for (const l of m[1].split('\n')) { const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(l.trim()); if (kv) meta[kv[1]] = kv[2].trim(); }
  const req = String(meta.requires || '').replace(/[[\]"']/g, '').split(',').map((x) => x.trim()).filter(Boolean);
  return { name: meta.name || '', description: meta.description || '', requires: req, body: m ? text.slice(m[0].length).trim() : text.trim() };
}

export function mount(el, ctx) {
  load(ctx).catch((err) => { $('#skBody').innerHTML = `<div class="empty">${esc(err.message)}</div>`; });
  $('#skNew').onclick = () => { tab = 'build'; paint(); };
  $('#rcNew').onclick = () => S && recipeModal(ctx);
  $('#skImport').onclick = async () => {
    try { const r = await ctx.api.post('/api/skills/import', {}); toast(`${r.found} skills found on this PC · ${r.added} new · ${r.updated} updated${r.added || r.updated ? ' · off until you enable them' : ''}`, { title: 'SKILLS' }); tab = 'library'; load(ctx); }
    catch (err) { toast(err.message, { title: 'SKILLS', err: true }); }
  };
  el.addEventListener('change', async (e) => {
    const r = e.target.closest('[data-routine]');
    if (r) { try { await ctx.api.post('/api/schedules', { id: r.dataset.routine, recipe: r.value }); toast(r.value ? 'routine now runs that recipe' : 'routine runs its plain task', { title: 'ROUTINE' }); } catch (err) { toast(err.message, { title: 'ROUTINE', err: true }); } }
  });
  el.addEventListener('input', (e) => {
    if (e.target.id !== 'mkSearch') return;
    const q = e.target.value.toLowerCase();
    $$('[data-mk]').forEach((c) => { c.style.display = c.dataset.mk.includes(q) ? '' : 'none'; });
  });
  el.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-tab]');
    if (t) {
      tab = t.dataset.tab; paint();
      if (tab === 'market' && !market) { try { market = await ctx.api.get('/api/market'); } catch (err) { market = { catalog: [{ registry: '', error: err.message }], registries: [] }; } paint(); }
      return;
    }
    const b = e.target.closest('button');
    if (!b || !S) return;
    try {
      if (b.dataset.yesall !== undefined) return yesAll(ctx);
      if (b.dataset.view) { const r = await ctx.api.get(`/api/skills/${b.dataset.view}`); modal(`<div class="kicker">// SKILL · ${esc(b.dataset.view)}</div><pre class="mono" style="white-space:pre-wrap;font-size:11.5px;max-height:60vh;overflow:auto">${esc(r.text)}</pre><div class="m-actions"><button class="btn ghost" data-close>Close</button></div>`, { onMount(card, close) { $('[data-close]', card).onclick = close; } }); }
      if (b.dataset.edit) { const r = await ctx.api.get(`/api/skills/${b.dataset.edit}`); const p = parseSkill(r.text.replace(/\n\n\(Other files[\s\S]*$/, '')); tab = 'build'; paint(); $('#skBody').innerHTML = buildHTML({ ...p, slug: b.dataset.edit }); }
      if (b.dataset.toggle) { const s = S.skills.find((x) => x.slug === b.dataset.toggle); await ctx.api.post(`/api/skills/${s.slug}`, { enabled: !s.enabled }); load(ctx); }
      if (b.dataset.del) { await ctx.api.del(`/api/skills/${b.dataset.del}`); toast('skill removed', { title: 'SKILLS' }); load(ctx); }
      if (b.dataset.redit) recipeModal(ctx, S.recipes.find((r) => r.id === b.dataset.redit));
      if (b.dataset.rrun) runRecipeModal(ctx, S.recipes.find((r) => r.id === b.dataset.rrun));
      if (b.dataset.rdel) { await ctx.api.del(`/api/recipes/${b.dataset.rdel}`); load(ctx); }
      if (b.dataset.install) { const [reg, slug] = b.dataset.install.split('|'); b.disabled = true; b.textContent = 'CHECKING…'; await ctx.api.post('/api/market/install', { registry: reg, slug }); toast(`${slug} installed · fingerprints verified`, { title: 'MARKET' }); market = await ctx.api.get('/api/market'); await load(ctx); }
      if (b.id === 'mkSave') { await ctx.api.post('/api/market/registries', { registries: $('#mkRegs').value.split(',').map((x) => x.trim()).filter(Boolean) }); market = await ctx.api.get('/api/market'); paint(); }
      if (b.id === 'skDraft') {
        const prompt = $('#skPrompt').value.trim();
        if (!prompt) return toast('describe the skill first', { title: 'SKILLS', err: true });
        $('#skDraftState').textContent = 'drafting…'; b.disabled = true;
        const r = await ctx.api.post('/api/skills/draft', { prompt, bay: $('#skDraftBay').value });
        const p = parseSkill(r.text);
        $('#skName').value = p.name; $('#skDesc').value = p.description; $('#skBodyText').value = p.body;
        $$('[data-gear]').forEach((c) => { c.checked = p.requires.includes(c.dataset.gear); });
        $('#skDraftState').textContent = 'draft ready · edit it, then save'; b.disabled = false;
      }
      if (b.id === 'skSave' || b.id === 'skTest') {
        const sk = await ctx.api.post('/api/skills', { slug: $('#skSlug').value.trim(), name: $('#skName').value.trim(), description: $('#skDesc').value.trim(), requires: $$('[data-gear]').filter((c) => c.checked).map((c) => c.dataset.gear), body: $('#skBodyText').value });
        toast(`saved ${sk.skill.slug}`, { title: 'SKILLS' });
        if (b.id === 'skTest') {
          const pod = S.pods.find((p) => p.on !== false);
          if (!pod) return toast('no crew member is on', { title: 'SKILLS', err: true });
          const t = await ctx.api.post('/api/comms', { pod: pod.name, text: `Load the skill "${sk.skill.slug}" with load_skill, then do a short practice run of it on a small example from this PC and report how it went.` });
          toast(`${pod.name} is testing it · task ${t.task.id} · watch in Station COMMS`, { title: 'SKILLS' });
        }
        await load(ctx);
      }
    } catch (err) { b.disabled = false; toast(err.message, { title: 'SKILLS', err: true }); if ($('#skDraftState')) $('#skDraftState').textContent = ''; }
  });
}
