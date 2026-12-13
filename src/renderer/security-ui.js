// Security Center (A14/A17): the audit list, what is running right now, and the owner controls, from real backend
// state only (security:* read-only IPC; masked in the main process). The emergency stop reuses governance:stop/resume.
(() => {
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => { if (!t) return ''; const d = new Date(t); return isNaN(d) ? '' : d.toLocaleString(); };
  const dur = (ms) => (ms == null ? '' : ms < 60000 ? Math.round(ms / 1000) + ' s' : Math.round(ms / 60000) + ' min');
  const dlg = document.createElement('dialog');
  dlg.className = 'modal brain-modal galaxy-modal sc-modal';
  dlg.id = 'securityDlg';
  dlg.innerHTML = `
    <div class="brain-wrap gx-wrap">
      <header class="brain-head">
        <h2>Security Center</h2>
        <p class="brain-sub">What your agents are doing right now, every decision in the hash-chained audit log, and the owner controls. Secrets in arguments are masked.</p>
        <button class="icon-btn brain-close" id="closeSecurity" title="Close">×</button>
      </header>
      <div class="sc-body">
        <section class="gx-side sc-col" id="scLeft" aria-live="polite"></section>
        <section class="gx-side sc-col" id="scAudit"></section>
      </div>
    </div>`;
  document.body.appendChild(dlg);
  const left = dlg.querySelector('#scLeft'), auditEl = dlg.querySelector('#scAudit');
  let sum = null, agents = null, audit = null, au = null, verify = null, poll = 0, err = { sum: null, agents: null, audit: null };
  const filt = { tool: '', actor: '', decision: '', action: '', q: '', offset: 0, limit: 50 };
  const actor = () => (au?.required ? au.signedIn : null) || localStorage.getItem('duetActor') || 'creator-a';
  const ownerName = (id) => sum?.owners?.find((o) => o.id === id)?.name || id;

  async function loadLive() {
    try { agents = await api.security.agents(); err.agents = null; } catch (e) { err.agents = String(e.message || e); }
    try { sum = await api.security.summary(); err.sum = null; } catch (e) { err.sum = String(e.message || e); }
    try { au = await api.auth?.status(); } catch { au = null; }
    renderLeft();
  }
  async function loadAudit() {
    const q = {}; for (const [k, v] of Object.entries(filt)) if (v !== '' && v != null) q[k] = v;
    try { audit = await api.security.audit(q); err.audit = null; } catch (e) { err.audit = String(e.message || e); }
    renderAudit();
  }
  async function open() {
    if (!dlg.open) dlg.showModal();
    left.innerHTML = auditEl.innerHTML = '<p class="ho-muted">Loading…</p>';
    await Promise.all([loadLive(), loadAudit()]);
    clearInterval(poll);
    poll = setInterval(() => { if (dlg.open) loadLive(); }, 2000);
  }
  dlg.addEventListener('close', () => clearInterval(poll));
  dlg.querySelector('#closeSecurity').onclick = () => dlg.close();
  window.openSecurity = open;
  document.getElementById('openSecurity')?.addEventListener('click', open);

  function agentsHtml() {
    if (err.agents) return '<h4>Live agents</h4><p class="gx-stopped">Could not read: ' + escH(err.agents) + '</p>';
    if (!agents) return '<h4>Live agents</h4><p class="ho-muted">Loading…</p>';
    const a = agents, now = a.at;
    const turns = a.turns.map((t) => '<li><b>' + escH(t.chat || 'chat') + '</b> <span class="ho-muted">[' + escH(t.status) + '] ' + escH(t.participants.join(', ') || t.mode || '') + ' · ' + dur(now - (t.startedAt || now)) + (t.unattended ? ' · started by Duet' : '') + (t.background ? ' · background' : '') + '</span>' + (t.prompt ? '<br><span class="ho-muted">' + escH(t.prompt) + '</span>' : '') + '</li>').join('');
    const w = a.workers;
    const wrow = (x) => '<li><b>' + escH(x.label) + '</b> <span class="ho-muted">[' + escH(x.state) + '] ' + escH(x.role || '') + ' · ' + dur(x.ms) + (x.steps != null ? ' · ' + x.steps + ' steps' : '') + (x.budget?.steps ? ' / ' + x.budget.steps : '') + ' · parent ' + escH(x.parent || 'head') + '</span>' + (x.objective ? '<br><span class="ho-muted">' + escH(x.objective) + '</span>' : '') + (x.why ? '<br><span class="ho-muted">' + escH(x.why) + '</span>' : '') + '</li>';
    const jobs = a.jobs.filter((j) => j.running);
    const jdone = a.jobs.filter((j) => !j.running).slice(0, 5);
    const jrow = (j) => '<li><code>' + escH(j.name || j.id) + '</code> <span class="ho-muted">' + (j.running ? 'running since ' + escH(when(j.started)) : (j.lost ? 'lost' : j.stopped ? 'stopped' : 'exit ' + escH(j.exitCode)) + ' · ' + escH(when(j.ended))) + '</span><br><span class="ho-muted">' + escH(j.command || '') + '</span></li>';
    const objs = a.objectives.map((o) => '<li><b>' + escH(o.title) + '</b> <span class="ho-muted">[' + escH(o.state) + '] p' + escH(o.priority) + ' · ' + o.milestones.done + '/' + o.milestones.total + ' milestones</span>' + (o.blockedWhy ? '<br><span class="ho-muted">' + escH(o.blockedWhy) + '</span>' : '') + '</li>').join('');
    const acts = a.activities.map((x) => '<li>' + escH(x.label) + ' <span class="ho-muted">' + escH(x.model || '') + ' · ' + dur(now - x.startedAt) + '</span></li>').join('');
    const idle = !a.turns.length && !w.running.length && !jobs.length && !a.activities.length;
    return '<h4>Live agents <span class="ho-muted sc-at">updated ' + escH(new Date(now).toLocaleTimeString()) + '</span></h4>' +
      (idle ? '<p class="ho-muted">Nothing is running right now.</p>' : '') +
      (a.turns.length ? '<p class="ho-muted">Answers in progress</p><ul class="gx-list">' + turns + '</ul>' : '') +
      (acts ? '<p class="ho-muted">Activity</p><ul class="gx-list">' + acts + '</ul>' : '') +
      '<p class="ho-muted">Sub-agents (workers): ' + w.running.length + ' running' + (w.limit ? ' of ' + w.limit : '') + ', ' + w.queued + ' waiting</p>' +
      (w.running.length ? '<ul class="gx-list">' + w.running.map(wrow).join('') + '</ul>' : '') +
      (jobs.length ? '<p class="ho-muted">Background jobs</p><ul class="gx-list">' + jobs.map(jrow).join('') + '</ul>' : '') +
      (objs ? '<p class="ho-muted">Objectives</p><ul class="gx-list">' + objs + '</ul>' : '') +
      (w.recent.length ? '<details><summary class="ho-muted">Recent sub-agents (' + w.recent.length + ')</summary><ul class="gx-list">' + w.recent.map(wrow).join('') + '</ul></details>' : '') +
      (jdone.length ? '<details><summary class="ho-muted">Finished jobs</summary><ul class="gx-list">' + jdone.map(jrow).join('') + '</ul></details>' : '') +
      (a.errors.length ? '<p class="gx-stopped">Partly unavailable: ' + escH(a.errors.join('; ')) + '</p>' : '');
  }
  function controlsHtml() {
    if (err.sum) return '<h4>Owner controls</h4><p class="gx-stopped">Could not read: ' + escH(err.sum) + '</p>';
    if (!sum) return '';
    const s = sum, st = s.stopped;
    const holds = Object.entries(s.holds || {}).filter(([, v]) => v.length).map(([k, v]) => escH(k) + ' (by ' + escH(ownerName(v[0].by)) + ')').join(', ');
    const sk = s.skills;
    const v = verify ? (verify.ok ? '<b class="gx-ok">intact (' + verify.entries + ')</b>' : '<b class="gx-bad">broken: ' + escH(verify.brokenAt?.why || '') + '</b>') : '';
    return '<h4>Owner controls</h4>' +
      (st ? '<p class="gx-stopped">Emergency stop by ' + escH(ownerName(st.by)) + (st.reason ? ': ' + escH(st.reason) : '') + '</p><div class="gx-actions"><button type="button" data-sc="resume">Resume (as ' + escH(ownerName(actor())) + ')</button></div>'
        : '<div class="gx-actions"><button type="button" class="danger gx-estop" data-sc="estop" title="Refuse every tool call, stop running answers and jobs">Emergency stop</button></div>') +
      '<p class="ho-muted">Owners (equal): ' + escH((s.owners || []).map((o) => o.name).join(', ')) + ' · acting as <b>' + escH(ownerName(actor())) + '</b>' + (au?.required ? (au.signedIn ? ' (signed in)' : ' (sign in from Galaxy → Governance)') : '') + '</p>' +
      '<p class="ho-muted">Autonomy mode: <b>' + escH(s.mode) + '</b>' + (s.modeSet ? '' : ' (from the old tool switch)') + ' · cloud models: <b>' + (s.external ? 'allowed' : 'off') + '</b></p>' +
      '<p class="ho-muted">Holds: ' + (holds || 'none') + ' · grants: ' + (s.grants || []).length + ' · waiting for an owner: ' + (s.pending || []).length + ' <button type="button" class="ghost-link" data-sc="galaxy">change in Galaxy → Governance</button></p>' +
      ((s.pending || []).length ? '<ul class="gx-list">' + s.pending.slice(0, 8).map((p) => '<li><code>' + escH(p.tool) + '</code> ' + escH(p.brief) + ' · ' + escH(p.reason) + (p.count > 1 ? ' (×' + p.count + ')' : '') + '</li>').join('') + '</ul>' : '') +
      (sk ? (sk.error ? '<p class="ho-muted">Skills: ' + escH(sk.error) + '</p>' : '<p class="ho-muted">Skill reviews: ' + escH(Object.entries(sk.counts).map(([k, n]) => n + ' ' + k).join(' · ') || 'no skills') + '</p>' + (sk.attention.length ? '<ul class="gx-list">' + sk.attention.map((x) => '<li>' + escH(x.name || x.id) + ' <span class="ho-muted">[' + escH(x.state) + '] ' + escH(x.source || '') + '</span></li>').join('') + '</ul>' : '')) : '') +
      '<p class="ho-muted">Audit log: ' + s.audit.entries + ' entries, hash-chained. <button type="button" class="ghost-link" data-sc="verify">Verify chain</button> ' + v + '</p>';
  }
  function renderLeft() { left.innerHTML = controlsHtml() + agentsHtml(); }

  function renderAudit() {
    const f = audit?.facets || { tools: [], actors: [], actions: [], decisions: [] };
    const opt = (list, cur, label) => '<option value="">' + label + '</option>' + [...new Set([...(cur ? [cur] : []), ...list])].map((x) => '<option value="' + escH(x) + '"' + (x === cur ? ' selected' : '') + '>' + escH(x) + '</option>').join('');
    const rows = (audit?.entries || []).map((e) => '<li class="sc-ev sc-' + escH(e.decision || 'info') + '"><span class="ho-muted">#' + e.seq + ' ' + escH(when(e.at)) + '</span> <b>' + escH(e.action) + '</b>' + (e.tool ? ' <code>' + escH(e.tool) + '</code>' : '') + (e.decision ? ' <b class="sc-dec">' + escH(e.decision) + '</b>' : '') + ' <span class="ho-muted">by ' + escH(ownerName(e.actor)) + (e.mode ? ' · ' + escH(e.mode) : '') + (e.kind ? ' · ' + escH(e.kind) : '') + '</span>' +
      (e.args?.brief ? '<br><code>' + escH(e.args.brief) + '</code>' : '') + (e.reason ? '<br><span class="ho-muted">' + escH(e.reason) + '</span>' : '') + (e.detail ? '<br><span class="ho-muted">' + escH(e.detail) + '</span>' : '') + '</li>').join('');
    auditEl.innerHTML = '<h4>Audit list</h4>' +
      '<div class="sc-filters"><select data-f="tool" aria-label="Tool">' + opt(f.tools, filt.tool, 'any tool') + '</select><select data-f="actor" aria-label="Agent or owner">' + opt(f.actors, filt.actor, 'any agent') + '</select><select data-f="decision" aria-label="Decision">' + opt(f.decisions, filt.decision, 'any decision') + '</select><select data-f="action" aria-label="Action">' + opt(f.actions, filt.action, 'any action') + '</select><input type="search" data-f="q" placeholder="Search" value="' + escH(filt.q) + '" maxlength="120"><button type="button" data-sc="refresh">Refresh</button></div>' +
      (err.audit ? '<p class="gx-stopped">' + escH(err.audit) + '</p>' : '') +
      (audit ? (rows ? '<ul class="gx-list sc-audit">' + rows + '</ul>' : '<p class="ho-muted">No entries match.</p>') : '<p class="ho-muted">Loading…</p>') +
      (audit ? '<div class="gx-actions">' + (filt.offset > 0 ? '<button type="button" data-sc="newer">Newer</button>' : '') + (audit.hasMore ? '<button type="button" data-sc="older">Older</button>' : '') + ' <span class="ho-muted">' + (audit.entries.length ? (filt.offset + 1) + '–' + (filt.offset + audit.entries.length) : '0') + ' · newest first' + (audit.capped ? ' · searched the newest ' + audit.scanned + ' entries' : '') + '</span></div>' : '');
  }

  dlg.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sc]'); if (!b) return;
    const a = b.dataset.sc;
    try {
      if (a === 'estop') { const why = prompt('Emergency stop: every tool call is refused, running answers and jobs stop. Reason (optional):', ''); if (why === null) return; await api.governance.stop(actor(), why); await loadLive(); return; }
      if (a === 'resume') { await api.governance.resume(actor()); await loadLive(); return; }
      if (a === 'verify') { verify = await api.governance.verify(); renderLeft(); return; }
      if (a === 'galaxy') { dlg.close(); if (typeof window.openGalaxy === 'function') window.openGalaxy(); return; }
      if (a === 'refresh') { await loadAudit(); return; }
      if (a === 'older') { filt.offset += filt.limit; await loadAudit(); return; }
      if (a === 'newer') { filt.offset = Math.max(0, filt.offset - filt.limit); await loadAudit(); return; }
    } catch (err2) { if (typeof toast === 'function') toast(String(err2.message || err2)); else alert(err2.message || err2); }
  });
  let qTimer = 0;
  auditEl.addEventListener('change', (e) => { const k = e.target.dataset?.f; if (!k || k === 'q') return; filt[k] = e.target.value; filt.offset = 0; loadAudit(); });
  auditEl.addEventListener('input', (e) => { if (e.target.dataset?.f !== 'q') return; clearTimeout(qTimer); qTimer = setTimeout(() => { filt.q = e.target.value; filt.offset = 0; loadAudit().then(() => { const i = auditEl.querySelector('[data-f="q"]'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); }, 300); });

  api.onTurnEvent((ev) => {
    if (!dlg.open) return;
    if (ev.type === 'activity' || ev.type === 'objectives-changed' || ev.type === 'turn-done') loadLive();
    if (ev.type === 'governance-changed') { loadLive(); if (filt.offset === 0) loadAudit(); }
  });
})();
