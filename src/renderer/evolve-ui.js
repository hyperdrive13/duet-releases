/* Evolution panel (left rail → Evolution): the local model improving itself.
   Its score over time, the rules it wrote for itself, the settings it tuned, the code changes it queued or ran,
   each with its trial outcome and an Undo. Top-level names start with "ev". */
'use strict';

const evDlg = $('#evolveDlg');
let evData = null;
const EV_KINDS = { work: 'How it works', output: 'How it writes answers', memory: 'How it uses memory' };
const evPct = (x) => (x == null ? '–' : `${Math.round(x * 100)}`);
const evIn = (t) => { const m = Math.max(1, Math.round((t - Date.now()) / 60e3)); return m < 60 ? `in ${m} min` : `in ${Math.round(m / 60)} h`; };
const evWhen = (t) => (typeof hoAgo === 'function' ? hoAgo(t) : new Date(t).toLocaleString());
const evStatus = (st) => `<span class="ev-st ev-${st}">${{ trial: 'on trial', kept: 'kept', reverted: 'reverted', removed: 'removed', queued: 'queued', running: 'running', done: 'done', failed: 'failed', dropped: 'dropped' }[st] || st}</span>`;

function evTrend(t) {
  const pts = t.map((v, i) => (v == null ? null : [i * 22 + 4, 44 - v * 40])).filter(Boolean);
  if (!pts.length) return '<small class="ho-muted">The score shows after a few local answers.</small>';
  return `<svg class="ev-trend" viewBox="0 0 210 48" width="210" height="48"><path d="M4 44H206" stroke="var(--border)"/><polyline fill="none" stroke="var(--ok)" stroke-width="2" points="${pts.map((p) => p.join(',')).join(' ')}"/>${pts.map((p) => `<circle cx="${p[0]}" cy="${p[1]}" r="2.4" fill="var(--ok)"/>`).join('')}</svg>`;
}

const EV_BY = { claude: "Claude", gemini: "Gemini", chatgpt: "ChatGPT", grok: "Grok" };
const evBy = (by, own) => (by === "you" ? own[0] : EV_BY[by] ? `taught by ${EV_BY[by]}` : own[1]);

function evRender() {
  const d = evData;
  $('#evMode').value = d.mode;
  $('#evCodeMode').value = d.codeMode;
  $('#evWarn').classList.toggle('hidden', d.localReady);
  $('#evSrcWarn').classList.toggle('hidden', d.sourceOk);
  $('#evAutonomous').checked = d.autonomous || (d.mode === 'auto' && state.settings?.evolveAutonomous !== false);
  $('#evAutonomous').disabled = d.mode !== 'auto';
  $('#evOpenReview').classList.toggle('hidden', !d.reviewChat);
  const lr = d.lastReviewResult;
  $('#evAutoState').textContent = d.mode !== 'auto' ? 'Needs Self-evolution set to Automatic.'
    : !d.autonomous ? 'Off: it only evolves after your answers.'
    : `While the model is loaded and you've been idle ${d.idleMin} min, it builds queued code changes and reviews itself (web research included) every ${d.reviewMin} min. `
      + `${d.reviews} reviews so far${lr ? ` · last ${evWhen(lr.at)}${lr.ok ? '' : ' (failed)'}` : ''} · next ${d.nextReview <= Date.now() ? 'once you are idle' : evIn(d.nextReview)}.`;
  $('#evTeachers').checked = d.teachersOn;
  $('#evTeachers').disabled = !d.autonomous;
  const tr = d.lastTeachersResult;
  $('#evTeachersState').textContent = (d.teachersRunning ? 'Your cloud models are coaching it now… ' : '')
    + `Claude, Gemini and ChatGPT review it every ${d.teachersHours} h while you're idle and teach it rules, settings, skills and code goals. `
    + (tr ? `Last ${evWhen(tr.at)}: ${tr.teachers.map((x) => `${EV_BY[x.id] || x.id} ${x.error ? 'failed' : `${(x.rules?.length || 0) + (x.tunes?.length || 0) + (x.skill ? 1 : 0) + (x.code ? 1 : 0)} changes`}`).join(', ') || 'no model available'}.` : 'Not run yet.');
  $('#evTeachersNow').disabled = !!d.teachersRunning;
  $('#evScore').innerHTML = `<div class="ev-big">${evPct(d.score)}<small>/100</small></div>
    <div class="ho-muted">Score of its last ${Math.min(20, d.answers) === 1 ? 'answer' : `${Math.min(20, d.answers)} answers`}: finished, not corrected by you, few tool errors and steps.<br>
    ${d.answers} answer${d.answers === 1 ? '' : 's'} measured${d.selfAnswers ? ` (${d.selfAnswers} of them its own self-evolution runs)` : ''} · ${d.passes} evolution pass${d.passes === 1 ? '' : 'es'}${d.lastPass ? ` · last ${evWhen(d.lastPass)}` : ''} · ${d.active.rules} rules and ${d.active.tunes} tuned settings in use</div>${evTrend(d.trend)}`;
  const live = d.rules.filter((r) => r.status === 'trial' || r.status === 'kept');
  $('#evRules').innerHTML = live.length ? Object.entries(EV_KINDS).map(([k, title]) => {
    const rs = live.filter((r) => r.kind === k);
    return rs.length ? `<div class="ev-kind">${title}</div>${rs.map((r) => `<div class="ev-row"><div><span>${esc(r.text)}</span><small class="ho-muted">${evStatus(r.status)} · ${evBy(r.by, ['added by you', 'its own'])} · ${evWhen(r.at)}${r.why && r.by !== 'you' ? ` · ${esc(r.why)}` : ''}${r.endWhy ? ` · ${esc(r.endWhy)}` : ''}${r.status === 'trial' && r.gateWhy ? ` · waiting for the evaluator: ${esc(r.gateWhy)}` : ''}</small></div><button type="button" data-rmrule="${r.id}">Remove</button></div>`).join('')}` : '';
  }).join('') : '<small class="ho-muted">No rules yet. It writes them as it notices what works and what doesn\'t.</small>';
  $('#evTunes').innerHTML = d.tunes.length ? d.tunes.slice(0, 25).map((t) => `<div class="ev-row"><div><span><code>${esc(t.key)}</code> ${esc(String(t.from ?? 'default'))} → <b>${esc(String(t.to))}</b></span><small class="ho-muted">${evStatus(t.status)}${EV_BY[t.by] ? ` · taught by ${EV_BY[t.by]}` : ''} · ${evWhen(t.at)}${t.why ? ` · ${esc(t.why)}` : ''}${t.endWhy ? ` · ${esc(t.endWhy)}` : ''}${t.status === 'trial' && t.gateWhy ? ` · waiting for the evaluator: ${esc(t.gateWhy)}` : ''}</small></div>${t.status === 'trial' || t.status === 'kept' ? `<button type="button" data-revert="${t.id}">Undo</button>` : ''}</div>`).join('') : '<small class="ho-muted">No settings changed yet.</small>';
  $('#evCode').innerHTML = d.code.some((c) => c.status !== 'dropped') ? d.code.filter((c) => c.status !== 'dropped').slice(0, 15).map((c) => `<div class="ev-row"><div><span>${esc(c.goal)}</span><small class="ho-muted">${evStatus(c.status)} · ${evBy(c.by, ['asked by you', 'its own idea'])} · ${evWhen(c.at)}${c.why && c.by !== 'you' ? ` · ${esc(c.why)}` : ''}${c.note ? ` · ${esc(c.note.slice(0, 200))}` : ''}</small></div>
    <span class="ho-actions">${c.chatId ? `<button type="button" data-openchat="${c.chatId}">Open run</button>` : ''}${c.status === 'queued' || c.status === 'failed' ? `<button type="button" class="primary" data-runcode="${c.id}">Run now</button><button type="button" data-dropcode="${c.id}">Drop</button>` : ''}</span></div>`).join('') : '<small class="ho-muted">No code changes yet.</small>';
}

async function evLoad() {
  evData = await api.evolve.status();
  evRender();
}

async function openEvolve() {
  await evLoad();
  if (!evDlg.open) evDlg.showModal();
}

$('#openEvolve').onclick = openEvolve;
$('#closeEvolve').onclick = () => evDlg.close();

evDlg.addEventListener('change', async (e) => {
  if (e.target.id === 'evMode') await api.setSettings({ evolve: e.target.value });
  if (e.target.id === 'evCodeMode') await api.setSettings({ evolveCode: e.target.value });
  if (e.target.id === 'evAutonomous') await api.setSettings({ evolveAutonomous: e.target.checked });
  if (e.target.id === 'evTeachers') await api.setSettings({ evolveTeachers: e.target.checked });
  if (['evMode', 'evCodeMode', 'evAutonomous', 'evTeachers'].includes(e.target.id)) { state.settings = await api.getSettings(); evLoad(); }
});

evDlg.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  try {
    if (t.dataset.revert) { await api.evolve.revert(t.dataset.revert); return evLoad(); }
    if (t.dataset.rmrule) { await api.evolve.removeRule(t.dataset.rmrule); return evLoad(); }
    if (t.dataset.dropcode) { await api.evolve.dropCode(t.dataset.dropcode); return evLoad(); }
    if (t.dataset.openchat) { evDlg.close(); state.chats = await api.listChats(); selectChat(t.dataset.openchat); return renderAll(); }
    if (t.dataset.runcode) {
      const r = await api.evolve.runCode(t.dataset.runcode);
      if (r?.error) return alert(r.error);
      evDlg.close();
      state.chats = await api.listChats();
      selectChat(r.chatId);
      state.busy.set(r.chatId, r.turnId);
      return renderAll();
    }
    if (t.id === 'evAddRule') {
      const text = $('#evRuleText').value.trim();
      if (!text) return;
      await api.evolve.addRule($('#evRuleKind').value, text);
      $('#evRuleText').value = '';
      return evLoad();
    }
    if (t.id === 'evAddCode') {
      const goal = $('#evCodeText').value.trim();
      if (!goal) return;
      await api.evolve.proposeCode(goal);
      $('#evCodeText').value = '';
      return evLoad();
    }
    if (t.id === 'evPassNow') {
      t.disabled = true; t.textContent = 'Reviewing itself…';
      try {
        const r = await api.evolve.passNow();
        const parts = [r.rules?.length && `${r.rules.length} new rule${r.rules.length > 1 ? 's' : ''}`, r.tunes?.length && `${r.tunes.length} setting${r.tunes.length > 1 ? 's' : ''} tuned`, r.code && '1 code change queued'].filter(Boolean);
        if (typeof toast === 'function') toast(r.skipped ? `Evolution skipped: ${r.skipped}.` : r.error ? 'It had no usable plan this time.' : parts.length ? `It evolved: ${parts.join(', ')}.` : 'It found nothing worth changing right now.');
      } finally { t.disabled = false; t.textContent = 'Evolve now'; }
      return evLoad();
    }
    if (t.id === 'evTeachersNow') {
      await api.evolve.teachersNow();
      if (typeof toast === 'function') toast('Your cloud models are coaching your local model. This takes a few minutes; changes show up here.');
      return evLoad();
    }
    if (t.id === 'evOpenLog') return api.evolve.openLog();
    if (t.id === 'evOpenReview') { evDlg.close(); state.chats = await api.listChats(); selectChat(evData.reviewChat); return renderAll(); }
    if (t.id === 'evReviewNow') {
      const r = await api.evolve.reviewNow();
      if (r?.error) return alert(r.error);
      evDlg.close();
      state.chats = await api.listChats();
      selectChat(r.chatId);
      state.busy.set(r.chatId, r.turnId);
      return renderAll();
    }
  } catch (err) {
    alert(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
});

api.onTurnEvent(async (ev) => {
  if (ev.type === 'evolve-changed' && evDlg.open) evLoad();
  if (ev.type === 'evolve-changed' && ev.pass && typeof toast === 'function') {
    const p = ev.pass;
    const n = (p.rules?.length || 0) + (p.tunes?.length || 0) + (p.code ? 1 : 0);
    if (n) toast(`Your model evolved: ${[p.rules?.length && `${p.rules.length} new rule${p.rules.length > 1 ? 's' : ''}`, p.tunes?.length && `${p.tunes.join(', ')}`, p.code && `queued a code change: ${p.code}`].filter(Boolean).join('; ')}.`, openEvolve);
  }
  if (ev.type === 'evolve-changed' && ev.teachers && typeof toast === 'function') {
    const parts = ev.teachers.map((x) => x.error ? `${EV_BY[x.id] || x.id} couldn't (${x.error.slice(0, 80)})`
      : `${EV_BY[x.id] || x.id} taught ${(x.rules?.length || 0) + (x.tunes?.length || 0) + (x.skill ? 1 : 0) + (x.code ? 1 : 0)} changes`);
    toast(parts.length ? `Teachers review done: ${parts.join('; ')}.` : 'Teachers review: no signed-in cloud model is switched on.', openEvolve);
  }
  if (ev.type === 'evolve-changed' && ev.push && typeof toast === 'function') {
    const p = ev.push;
    toast(p.pushed ? `Pushed its update ${p.commit} to GitHub.` : p.blocked ? `Update ${p.commit} was not pushed to GitHub: it adds ${p.leaks.join(', ')}.` : `Couldn't push to GitHub: ${p.error}`);
  }
  // A background Self-evolution run started a chat: show it in the list.
  // The chat you're reading keeps its object and isn't redrawn (that jumped you to the bottom and closed open edits);
  // only the list updates, unless the open chat itself is gone.
  if (ev.type === 'chats-changed') {
    const fresh = await api.listChats();
    const cur = state.chats.find((c) => c.id === state.currentId);
    state.chats = fresh.map((c) => (cur && c.id === cur.id ? cur : c));
    if (ev.chatId && ev.turnId) state.busy.set(ev.chatId, ev.turnId);
    if (state.currentId && !fresh.some((c) => c.id === state.currentId)) { state.currentId = null; renderAll(); } else renderSidebar();
  }
});

// Live while open: scores move after every local answer, trials end, passes run. Never while you're editing a field.
function evLive() {
  if (!evDlg.open || document.hidden) return;
  const f = document.activeElement;
  if (f && evDlg.contains(f) && /^(INPUT|SELECT|TEXTAREA)$/.test(f.tagName)) return;
  evLoad().catch(() => {});
}
setInterval(evLive, 8000);
api.onTurnEvent((ev) => { if (ev.type === 'turn-done') evLive(); });
