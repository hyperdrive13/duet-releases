/* Brain panel: memories, skills and sources. Loaded after app.js and shares its globals ($, esc, api, state, NAMES, BRAIN_ICON). */
'use strict';

const brainDlg = $('#brain');
const brainState = { tab: 'all', reader: '', memories: [], skills: [], questions: [], agents: [], openMem: null };
const SOURCE_LABEL = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', user: 'You', duet: 'Duet', local: 'Local' };
const sourceLabel = (src) => (src === 'local' ? NAMES.local : SOURCE_LABEL[src] || src);
const sourceDot = (src) => (['claude', 'gemini', 'local'].includes(src) ? `<i class="dot ${src}"></i>` : '');
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const cleanErr = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const ALL3 = ['claude', 'gemini', 'local'];
const scopeKeyOf = (sc) => ALL3.filter((m) => (sc || ALL3).includes(m)).join('+');
const scopeName = (key) => {
  const parts = key.split('+').map((m) => NAMES[m]);
  if (parts.length === 3) return 'Shared by all three';
  if (parts.length === 1) return key === 'local' ? `${NAMES.local}'s own memory` : `${parts[0]} only`;
  return `${parts[0]} and ${parts[1]}`;
};
// Tabs are by where a memory came from; "who can read it" is a filter and shows on every memory.
const FROM_ORDER = ['claude', 'gemini', 'chatgpt', 'grok', 'local', 'user', 'duet'];
const fromName = (f) => (f === 'user' ? 'You' : f === 'duet' ? 'Duet' : NAMES[f] || f);
const fromOf = (m) => m.provenance?.from || m.source || 'duet';
const isMemTab = (t) => t === 'all' || String(t).startsWith('from:');
/** Old tab names (from notes and toasts) still open something sensible. */
const normTab = (t) => (t === 'local' ? 'from:local' : t === 'shared' || t === 'memories' || t === 'combo' ? 'all' : t);
const tabForScope = () => 'all';
const tabForMemory = (m) => (m ? `from:${fromOf(m)}` : 'all');

// What each way a memory can come to be means, for section headings.
function kindInfo(from, kind) {
  const who = fromName(from);
  const local = NAMES.local;
  return ({
    'memory-file': ['From Claude Code\'s memory files', 'Claude Code writes memories as files in each project folder it works in. Duet imports them before each message, and again when they change.'],
    'global-file': [`${who}'s global instructions`, from === 'claude' ? 'Your ~/.claude/CLAUDE.md, imported by Duet.' : 'Your ~/.gemini/GEMINI.md, imported by Duet.'],
    history: [from === 'claude' ? 'Learned from your past Claude Code sessions' : 'Learned from your past Antigravity conversations',
      from === 'claude' ? 'Claude read your earlier Claude Code sessions and wrote down what was worth keeping (Sources → Learn from history).'
        : 'Gemini read your earlier Antigravity conversations and wrote down what was worth keeping (Sources → Learn from history).'],
    chat: ['Saved during Duet chats', `${who} saved these while talking with you in Duet.`],
    reflection: ['From reflection', `Every few replies ${local} looks back over your recent chat and notes what it learned about you.`],
    answer: [`Your answers to ${local}'s questions`, `${local} asked, you answered in Memory → ${local}.`],
    identity: ['Its name', `How ${local} got its name.`],
    you: ['Written by you', 'Memories you added in this panel.'],
    other: ['Other', 'Added another way.'],
  })[kind] || ['Other', ''];
}
const KIND_ORDER = ['memory-file', 'global-file', 'history', 'chat', 'reflection', 'answer', 'identity', 'you', 'other'];

const projLabel = (p) => {
  const s = String(p || '');
  if (/scratch-workspaces|scratch-\d{4}-\d\d-\d\d/i.test(s)) return 'a Claude app session';
  if (!/[\\/]/.test(s)) return 'a Claude Code project';
  return s.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
};

/** One sentence on how a memory came to be. */
function howSentence(m) {
  const p = m.provenance || {};
  const who = fromName(p.from);
  switch (p.kind) {
    case 'memory-file': return `Claude Code wrote it to its memory in ${projLabel(p.project)}; Duet imported the file.`;
    case 'global-file': return `Imported from ${who}'s global instructions file.`;
    case 'history': return p.from === 'claude' ? 'Claude learned it by reading your past Claude Code sessions.' : 'Gemini learned it by reading your past Antigravity conversations.';
    case 'chat': return p.chatId ? `${who} saved it while you were chatting in Duet` : `${who} saved it during a Duet chat.`;
    case 'reflection': return `${NAMES.local} noted it while reflecting on a chat.`;
    case 'answer': return `Your answer to a question ${NAMES.local} asked you.`;
    case 'identity': return p.from === 'user' ? `You named ${NAMES.local}.` : `${NAMES.local} chose its own name.`;
    case 'you': return 'You wrote it.';
    default: return p.detail ? `From ${p.detail}.` : p.file ? 'Imported from a file.' : 'Added by Duet.';
  }
}

/** One line of a memory's history. */
function historyLine(h) {
  const who = h.by === 'user' ? 'You' : h.by === 'duet' ? 'Duet' : NAMES[h.by] || h.by;
  const chat = h.chatTitle ? ` in “${h.chatTitle}”` : '';
  const created = h.what === 'created';
  switch (h.how) {
    case 'memory-file': return created ? 'Duet imported it from Claude Code\'s memory file' : 'Duet re-imported it after the memory file changed';
    case 'global-file': return created ? 'Duet imported it from the global instructions file' : 'Duet re-imported the changed instructions file';
    case 'history': return created ? `${who} learned it from ${h.detail || 'past sessions'}` : `${who} added to it from ${h.detail || 'past sessions'}`;
    case 'chat': return created ? `${who} saved it${chat}` : h.what === 'shared' ? `${who} changed who can read it${chat}` : `${who} updated it${chat}`;
    case 'reflection': return `${who} noted it while reflecting${chat}`;
    case 'answer': return `You answered ${NAMES.local}'s question`;
    case 'identity': return h.by === 'user' ? `You named ${NAMES.local}` : `${NAMES.local} chose its name`;
    case 'written': return 'You wrote it';
    case 'edited': return h.what === 'shared' ? 'You changed who can read it' : 'You edited it';
    default: return `${who} ${created ? 'created' : 'changed'} it`;
  }
}
const readersText = (scope) => { const k = scopeKeyOf(scope); return k === 'claude+gemini+local' ? 'readable by all' : `readable by ${k.split('+').map((x) => NAMES[x]).join(' and ')}`; };
const readerDots = (scope) => `<span class="mem-readers" title="Who can read it: ${esc(scopeKeyOf(scope).split('+').map((x) => NAMES[x]).join(', '))}">${ALL3.map((x) => `<i class="dot ${x}${(scope || ALL3).includes(x) ? '' : ' off'}"></i>`).join('')}</span>`;

// Notes under a message for memories it saved or forgot.
function renderMemoryNotes(entry, el) {
  el.querySelector('.mem-notes')?.remove();
  if (!entry.memories?.length) return;
  const box = document.createElement('div');
  box.className = 'mem-notes';
  for (const n of entry.memories) {
    const chip = document.createElement('button');
    chip.className = 'mem-chip' + (n.op === 'forget' ? ' forget' : '');
    const priv = n.scope && n.scope.length === 1;
    chip.title = n.op === 'forget' ? `Forgot memory "${n.name}"` : `Saved by ${sourceLabel(n.by)}${n.scope ? `, visible to ${scopeName(scopeKeyOf(n.scope)).toLowerCase()}` : ''}: ${n.name}`;
    chip.innerHTML = `${BRAIN_ICON}<span>${n.op === 'forget' ? 'Forgot' : priv ? 'Remembered privately' : 'Remembered'}: ${esc(n.op === 'forget' ? n.name : n.description || n.name)}</span>`;
    chip.onclick = () => openBrain('all', n.op === 'forget' ? null : n.name);
    box.appendChild(chip);
  }
  (el.querySelector('.error-box') || el.querySelector('.md')).after(box);
}

async function refreshBrainCount() {
  try { $('#brainCount').textContent = (await api.brain.stats()).memories || ''; } catch { /* brain unavailable */ }
}

async function openBrain(tab = 'all', focusMem = null) {
  brainState.tab = normTab(tab);
  brainState.openMem = focusMem;
  if (!brainDlg.open) brainDlg.showModal();
  await loadBrainTab();
  // A memory opened from a note: show it in its own origin tab.
  if (focusMem && brainState.tab === 'all') {
    const m = brainState.memories.find((x) => x.name === focusMem);
    if (m) { brainState.tab = tabForMemory(m); await loadBrainTab(); }
  }
}
$('#openBrain').onclick = () => openBrain(brainState.tab || 'all');
$('#closeBrain').onclick = () => brainDlg.close();
brainDlg.addEventListener('click', (e) => { if (e.target === brainDlg) brainDlg.close(); });
document.querySelectorAll('#brainTabs button[data-tab]').forEach((b) => (b.onclick = () => { brainState.tab = b.dataset.tab; brainState.openMem = null; loadBrainTab(); }));
$('#readerFilter').onchange = (e) => { brainState.reader = e.target.value; brainState.openMem = null; renderFlow(); renderMemories(); };

async function loadBrainTab() {
  brainState.tab = normTab(brainState.tab);
  document.querySelectorAll('#brainTabs button[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === brainState.tab));
  const pane = isMemTab(brainState.tab) ? 'memories' : brainState.tab;
  brainDlg.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== pane));
  const [mems, skills, questions, agents, reg] = await Promise.all([api.brain.memories(), api.brain.skills(), api.brain.questions(), api.brain.agents(), api.governance.skills().catch(() => null)]);
  Object.assign(brainState, { memories: mems, skills, questions, agents, reg: reg ? Object.fromEntries(reg.entries.map((e) => [e.id, e])) : {} });
  const count = (f) => mems.filter((m) => fromOf(m) === f).length;
  for (const f of FROM_ORDER) {
    const b = $(`#brainTabs button[data-tab="from:${f}"]`);
    if (!b) continue;
    const n = count(f);
    b.querySelector('.tab-count').textContent = n || '';
    // ChatGPT, Grok and Duet only get a tab once something came from them.
    if (['chatgpt', 'grok', 'duet'].includes(f)) b.hidden = !n;
  }
  $('#cntAll').textContent = mems.length || '';
  $('#tabSkillCount').textContent = skills.length;
  $('#brainCount').textContent = mems.length || '';
  $('#readerFilter').value = brainState.reader || '';
  renderFlow();
  if (isMemTab(brainState.tab)) renderMemories();
  if (brainState.tab === 'skills') renderSkills();
  if (brainState.tab === 'sources') await renderSources();
}

// ---------- the flow: where memories come from -> which models read them ----------
function renderFlow() {
  const mems = brainState.memories;
  const froms = FROM_ORDER.filter((f) => mems.some((m) => fromOf(m) === f));
  const on = typeof mpEnabled === 'function' ? mpEnabled() : ALL3;
  // ChatGPT and Grok read the memories shared with all three.
  const readers = [...ALL3, ...['chatgpt', 'grok'].filter((x) => on.includes(x))];
  const canRead = (m, r) => (ALL3.includes(r) ? m.scope.includes(r) : m.scope.length === 3);
  const band = {};
  for (const f of froms) for (const r of readers) band[`${f}|${r}`] = mems.filter((m) => fromOf(m) === f && canRead(m, r)).length;
  const total = Object.values(band).reduce((a, b) => a + b, 0);
  const box = $('#flow');
  if (!mems.length) { box.innerHTML = '<p class="flow-empty">No memories yet. They appear here as the models learn about you.</p>'; return; }
  const W = 640, H = 196, nodeW = 10, gap = 8, minH = 14, x0 = 118, x1 = W - 118;
  const usable = (n) => H - 8 - gap * (n - 1) - minH * n;
  const k = Math.max(0.5, Math.min(usable(froms.length), usable(readers.length))) / Math.max(1, total);
  const sel = brainState.tab.startsWith('from:') ? brainState.tab.slice(5) : '';
  const rsel = brainState.reader || '';
  // Node positions: each node is as tall as the bands that leave or reach it.
  const lay = (keys, size) => {
    const hs = keys.map((x) => Math.max(minH, size(x)));
    let y = Math.max(4, (H - hs.reduce((a, b) => a + b, 0) - gap * (keys.length - 1)) / 2);
    return Object.fromEntries(keys.map((x, i) => { const r = { y, h: hs[i], bands: size(x) }; y += r.h + gap; return [x, r]; }));
  };
  const L = lay(froms, (f) => readers.reduce((a, r) => a + band[`${f}|${r}`] * k, 0));
  const R = lay(readers, (r) => froms.reduce((a, f) => a + band[`${f}|${r}`] * k, 0));
  const lOff = Object.fromEntries(froms.map((f) => [f, L[f].y + (L[f].h - L[f].bands) / 2]));
  const rOff = Object.fromEntries(readers.map((r) => [r, R[r].y + (R[r].h - R[r].bands) / 2]));
  let paths = '';
  for (const f of froms) for (const r of readers) {
    const n = band[`${f}|${r}`];
    if (!n) continue;
    const h = n * k, ya = lOff[f], yb = rOff[r];
    lOff[f] += h; rOff[r] += h;
    const cx = (x0 + x1) / 2;
    const dim = (sel && sel !== f) || (rsel && rsel !== r && rsel !== 'private');
    paths += `<path class="band from-${f}${dim ? ' dim' : ''}" d="M${x0 + nodeW} ${ya}C${cx} ${ya} ${cx} ${yb} ${x1} ${yb}L${x1} ${yb + h}C${cx} ${yb + h} ${cx} ${ya + h} ${x0 + nodeW} ${ya + h}Z"><title>${esc(`${fromName(f)} → ${NAMES[r]}: ${NAMES[r]} can read ${n} memor${n === 1 ? 'y' : 'ies'} that came from ${fromName(f) === 'You' ? 'you' : fromName(f)}`)}</title></path>`;
  }
  const count = (f) => mems.filter((m) => fromOf(m) === f).length;
  const reads = (r) => mems.filter((m) => canRead(m, r)).length;
  const lNodes = froms.map((f) => `<g class="node from-${f}${sel === f ? ' sel' : ''}" data-from="${f}" tabindex="0" role="button" aria-label="Memories from ${esc(fromName(f))}: ${count(f)}">` +
    `<rect x="${x0}" y="${L[f].y}" width="${nodeW}" height="${Math.max(2, L[f].h)}" rx="2"/>` +
    `<text x="${x0 - 8}" y="${L[f].y + L[f].h / 2 + 4}" text-anchor="end"><tspan class="n">${count(f)}</tspan> ${esc(fromName(f))}</text></g>`).join('');
  const rNodes = readers.map((r) => `<g class="node to-${r}${rsel === r ? ' sel' : ''}" data-reader="${r}" tabindex="0" role="button" aria-label="${esc(NAMES[r])} can read ${reads(r)}">` +
    `<rect x="${x1}" y="${R[r].y}" width="${nodeW}" height="${Math.max(2, R[r].h)}" rx="2"/>` +
    `<text x="${x1 + nodeW + 8}" y="${R[r].y + R[r].h / 2 + 4}">${esc(NAMES[r])} <tspan class="n">reads ${reads(r)}</tspan></text></g>`).join('');
  box.innerHTML = `<div class="flow-cap"><span>Where they came from</span><span>Who can read them</span></div>` +
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Where memories came from and which models can read them">${paths}${lNodes}${rNodes}</svg>`;
  box.querySelectorAll('[data-from]').forEach((g) => {
    const go = () => { brainState.tab = brainState.tab === `from:${g.dataset.from}` ? 'all' : `from:${g.dataset.from}`; brainState.openMem = null; loadBrainTab(); };
    g.onclick = go; g.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
  box.querySelectorAll('[data-reader]').forEach((g) => {
    const r = g.dataset.reader;
    if (!ALL3.includes(r)) return; // ChatGPT and Grok read what all three share
    const go = () => { brainState.reader = brainState.reader === r ? '' : r; $('#readerFilter').value = brainState.reader; brainState.openMem = null; renderFlow(); renderMemories(); };
    g.onclick = go; g.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
}

// ---------- memories ----------
$('#memSearch').oninput = () => renderMemories();
$('#newMemory').onclick = () => { brainState.openMem = '__new__'; renderMemories(); };

function renderMemories() {
  const list = $('#memList');
  const tab = brainState.tab;
  const from = tab.startsWith('from:') ? tab.slice(5) : null;
  const q = $('#memSearch').value.trim().toLowerCase();
  const r = brainState.reader || '';
  const mems = brainState.memories.filter((m) => (!from || fromOf(m) === from)
    && (!r || (r === 'private' ? m.scope.length === 1 : m.scope.includes(r)))
    && (!q || `${m.name} ${m.description} ${m.body}`.toLowerCase().includes(q)));
  $('#scopeTitle').textContent = from ? `Memories from ${fromName(from) === 'You' ? 'you' : fromName(from)}` : 'All memories';
  renderLocalExtras(from === 'local');
  list.innerHTML = '';
  if (brainState.openMem === '__new__') {
    list.appendChild(memItem({ name: '', description: '', type: 'user', body: '', source: 'user', scope: from === 'local' ? ['local'] : ALL3, isNew: true }, true));
  }
  if (!mems.length && brainState.openMem !== '__new__') {
    list.innerHTML = `<div class="empty-note">${q || r ? 'No memories match.' : from === 'local'
      ? `${esc(NAMES.local)} keeps its notes here. It adds to them as you chat and when it reflects.`
      : from ? `Nothing has come from ${esc(fromName(from) === 'You' ? 'you' : fromName(from))} yet.` : 'No memories yet.'}</div>`;
    return;
  }
  // Grouped by origin (All) and by how they came to be.
  const groups = new Map();
  for (const m of mems) {
    const f = fromOf(m), kind = m.provenance?.kind || 'other';
    const key = `${f}|${kind}`;
    if (!groups.has(key)) groups.set(key, { f, kind, items: [] });
    groups.get(key).items.push(m);
  }
  const ordered = [...groups.values()].sort((a, b) => FROM_ORDER.indexOf(a.f) - FROM_ORDER.indexOf(b.f) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  for (const g of ordered) {
    const [title, note] = kindInfo(g.f, g.kind);
    const head = document.createElement('div');
    head.className = 'mem-group';
    head.innerHTML = `<h5>${from ? '' : `<i class="dot ${g.f}"></i>${esc(fromName(g.f))} · `}${esc(title)} <span>${g.items.length}</span></h5>${note ? `<p>${esc(note)}</p>` : ''}`;
    list.appendChild(head);
    for (const m of g.items) list.appendChild(memItem(m, brainState.openMem === m.name));
  }
  list.querySelector('.mem-item.flash')?.scrollIntoView({ block: 'center' });
}

/** Local tab extras: questions the model has for you, and the agents it created. */
function renderLocalExtras(show) {
  const box = $('#localExtras');
  if (!show) { box.innerHTML = ''; return; }
  const qs = brainState.questions;
  const ag = brainState.agents;
  box.innerHTML =
    `<h4 class="m-h">Questions ${esc(NAMES.local)} has for you</h4>` +
    (qs.length ? '' : `<div class="empty-note small">None right now. Every few replies it reflects on your conversations and asks what it still wonders about.</div>`) +
    `<div class="q-list">${qs.map((q) => `<div class="q-item" data-id="${q.id}"><p>${esc(q.q)}</p><div class="field-row"><input placeholder="Your answer" /><button class="small primary" data-a>Answer</button><button class="small" data-d>Skip</button></div></div>`).join('')}</div>` +
    `<h4 class="m-h">Agents it created</h4>` +
    (ag.length ? `<div class="agent-list">${ag.map((a) => `<div class="agent-item"><div class="grow"><b>${esc(a.name)}</b><small>${esc(a.role || a.instructions.slice(0, 120))}</small>` +
      `<small class="dim">Tools: ${a.tools.map(esc).join(', ')}. Ran ${a.runs || 0} time${a.runs === 1 ? '' : 's'}${a.lastRun ? `, last ${fmtDate(a.lastRun)}` : ''}.</small></div>` +
      `<button class="small danger" data-del="${esc(a.name)}">Delete</button></div>`).join('')}</div>`
      : `<div class="empty-note small">None yet. Ask ${esc(NAMES.local)} to set up an agent for a job, or it creates them when a task is big enough to split.</div>`);
  box.querySelectorAll('.q-item').forEach((el) => {
    const id = el.dataset.id;
    el.querySelector('[data-a]').onclick = async () => {
      const v = el.querySelector('input').value.trim();
      if (!v) { el.querySelector('input').focus(); return; }
      await api.brain.answerQuestion(id, v);
      toast(`Saved to ${NAMES.local}'s memory`);
      loadBrainTab();
    };
    el.querySelector('input').onkeydown = (e) => { if (e.key === 'Enter') el.querySelector('[data-a]').click(); };
    el.querySelector('[data-d]').onclick = async () => { await api.brain.dismissQuestion(id); loadBrainTab(); };
  });
  box.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm(`Delete agent "${b.dataset.del}"?`)) return;
    await api.brain.deleteAgent(b.dataset.del);
    loadBrainTab();
  }));
}

function scopeChips(scope) {
  return `<div class="scope-chips" role="group" aria-label="Who can see this">${ALL3.map((m) =>
    `<button type="button" class="scope-chip${(scope || ALL3).includes(m) ? ' on' : ''}" data-m="${m}"><i class="dot ${m}"></i>${esc(NAMES[m])}</button>`).join('')}</div>`;
}

/** "How it came to be": the origin, where to find it, and every change since. */
function provenanceBlock(m) {
  const p = m.provenance || {};
  const chat = p.chatId && state.chats.find((c) => c.id === p.chatId);
  const hist = (m.history || []).slice().reverse();
  const created = m.created ? fmtDate(m.created) : '';
  const lines = hist.length
    ? hist.map((h) => `<li><span class="when">${esc(fmtDate(h.at))}</span><i class="dot ${esc(h.by)}"></i><span>${esc(historyLine(h))}${h.scope ? ` <em>· ${esc(readersText(h.scope))}</em>` : ''}</span>${h.chatId && state.chats.some((c) => c.id === h.chatId) ? `<button type="button" class="link" data-chat="${esc(h.chatId)}">Open chat</button>` : ''}</li>`).join('')
    : `<li class="muted"><span class="when">${esc(created)}</span><span>Created${m.updated && m.updated !== m.created ? `, last changed ${esc(fmtDate(m.updated))}` : ''}. Duet keeps a step-by-step history for changes made from version 0.2.12 on.</span></li>`;
  return `<div class="prov"><div class="prov-how"><i class="dot ${esc(p.from)}"></i><div><b>How it came to be</b><p>${esc(howSentence(m))}${chat ? ` <button type="button" class="link" data-chat="${esc(chat.id)}">“${esc(chat.title)}”</button>` : p.chatTitle ? ` (“${esc(p.chatTitle)}”)` : ''}</p>` +
    `${p.file ? `<div class="prov-file-row"><p class="prov-file" title="${esc(p.file)}">${esc(p.file)}</p><button type="button" class="link" data-reveal>Show file</button></div>` : ''}</div></div>` +
    `<ol class="prov-hist">${lines}</ol></div>`;
}

/** Its [[links]] both ways, as buttons that open the other memory, plus any link that points at nothing. */
function memLinksHtml(m) {
  const chips = (list) => list.map((n) => `<button type="button" class="link" data-memlink="${esc(n)}">${esc(n)}</button>`).join(' ');
  const rows = [
    m.outlinks?.length ? `<div><span>Links to</span> ${chips(m.outlinks)}</div>` : '',
    m.backlinks?.length ? `<div><span>Linked from</span> ${chips(m.backlinks)}</div>` : '',
    m.unresolved?.length ? `<div class="mem-broken"><span>Broken links</span> ${m.unresolved.map((t) => `<code>[[${esc(t)}]]</code>`).join(' ')}</div>` : '',
  ].join('');
  return rows ? `<div class="mem-links">${rows}</div>` : '';
}

function memItem(m, open) {
  const el = document.createElement('div');
  el.className = 'mem-item' + (open && !m.isNew ? ' flash' : '');
  if (!m.isNew) {
    el.innerHTML =
      `<div class="mem-row"><div class="mem-main"><div class="mem-name">${esc(m.name)}</div><div class="mem-desc">${esc(m.description)}</div></div>` +
      `<div class="mem-meta"><span class="badge ${m.type}">${m.type}</span>${readerDots(m.scope)}<span class="dim">${fmtDate(m.updated)}</span></div></div>`;
    $('.mem-row', el).onclick = () => { brainState.openMem = open ? null : m.name; renderMemories(); };
  }
  if (!open) return el;

  const form = document.createElement('div');
  form.className = 'mem-edit';
  form.innerHTML =
    (m.isNew ? '' : provenanceBlock(m)) +
    (m.isNew ? '<input class="f-name" placeholder="Name, e.g. prefers-metric-units" />' : '') +
    `<div class="row"><input class="f-desc" placeholder="One-line summary" /><select class="f-type">${['user', 'feedback', 'project', 'reference']
      .map((t) => `<option ${t === m.type ? 'selected' : ''}>${t}</option>`).join('')}</select></div>` +
    '<input class="f-aliases" placeholder="Also called (optional, comma-separated): nicknames, acronyms" />' +
    '<textarea class="f-body" placeholder="The fact, plus why it matters and how to apply it. Link a related memory with [[its-name]]."></textarea>' +
    (m.isNew ? '' : memLinksHtml(m)) +
    `<div class="scope-row"><span>Who can read it</span>${scopeChips(m.scope)}</div>` +
    `<div class="actions">${m.isNew ? '' : '<button class="small f-hist">History</button><button class="small f-rename">Rename</button>'}<span class="spacer"></span>` +
    `${m.isNew ? '<button class="small f-cancel">Cancel</button>' : '<button class="small danger f-del">Delete</button>'}<button class="small primary f-save">Save</button></div>` +
    '<div class="mem-hist hidden"></div>';
  $('.f-desc', form).value = m.description;
  $('.f-body', form).value = m.body;
  $('.f-aliases', form).value = (m.aliases || []).join(', ');
  // The linked memory may sit under another tab: open it under All.
  form.querySelectorAll('[data-memlink]').forEach((b) => (b.onclick = async () => { brainState.openMem = b.dataset.memlink; brainState.tab = 'all'; await loadBrainTab(); }));
  $('.f-rename', form)?.addEventListener('click', async () => {
    const to = (await askText(`New name for "${m.name}" (links to it are updated, and the old name stays as an alias):`, m.name, { ok: 'Rename' }))?.trim();
    if (!to || to === m.name) return;
    try { const r = await api.brain.renameMemory({ from: m.name, to }); brainState.openMem = r.name; await loadBrainTab(); } catch (err) { alert(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  });
  $('.f-hist', form)?.addEventListener('click', async () => {
    const box = $('.mem-hist', form);
    if (!box.classList.toggle('hidden')) {
      box.innerHTML = '<small class="muted">Reading its history…</small>';
      const list = await api.brain.memoryHistory(m.name);
      box.innerHTML = list.length ? `<b>Saved versions</b>${list.map((v) => `<div class="mh-row"><div><span class="when">${esc(fmtDate(v.at))}</span> <small class="muted">${esc(v.message)}</small>` +
        (v.deleted ? '<p class="muted">(removed in this version)</p>' : `<p>${esc(v.description)}</p><pre>${esc(String(v.body || '').slice(0, 400))}</pre>`) + '</div>' +
        (v.deleted ? '' : `<button class="small" data-restore="${esc(v.hash)}">Restore</button>`) + '</div>').join('')}`
        : '<small class="muted">No saved versions yet. The brain is saved to its history after every few replies and before every merge, rename or delete.</small>';
      box.querySelectorAll('[data-restore]').forEach((b) => (b.onclick = async () => {
        if (!confirm(`Put "${m.name}" back as it was in this version? Its current text is kept in the history, so you can undo this too.`)) return;
        await api.brain.restoreMemory({ name: m.name, hash: b.dataset.restore });
        brainState.openMem = m.name;
        await loadBrainTab();
      }));
    }
  });
  form.querySelectorAll('[data-chat]').forEach((b) => (b.onclick = () => { brainDlg.close(); selectChat(b.dataset.chat); }));
  form.querySelector('[data-reveal]')?.addEventListener('click', () => api.brain.revealOrigin(m.name));
  form.querySelectorAll('.scope-chip').forEach((c) => (c.onclick = () => {
    const on = form.querySelectorAll('.scope-chip.on');
    if (c.classList.contains('on') && on.length === 1) return; // at least one model
    c.classList.toggle('on');
  }));
  $('.f-save', form).onclick = async () => {
    const desc = $('.f-desc', form).value.trim();
    const body = $('.f-body', form).value.trim();
    const name = m.isNew ? ($('.f-name', form).value.trim() || desc) : m.name;
    if (!name || !body) { $('.f-body', form).focus(); return; }
    const scope = [...form.querySelectorAll('.scope-chip.on')].map((c) => c.dataset.m);
    const aliases = $('.f-aliases', form).value.split(',').map((x) => x.trim()).filter(Boolean);
    let saved;
    try { saved = await api.brain.saveMemory({ name, description: desc || body.split('\n')[0], type: $('.f-type', form).value, body, scope, aliases, isNew: !!m.isNew }); }
    catch (err) { toast(cleanErr(err)); return; } // e.g. that name is taken
    brainState.openMem = saved.name;
    if (m.isNew && brainState.tab !== 'all' && brainState.tab !== 'from:user') { brainState.tab = 'from:user'; toast('Saved under memories from you'); }
    await loadBrainTab();
  };
  $('.f-del', form)?.addEventListener('click', async () => {
    if (!confirm(`Delete memory "${m.name}"? Every model that could see it forgets it.`)) return;
    await api.brain.deleteMemory(m.name);
    brainState.openMem = null;
    await loadBrainTab();
  });
  $('.f-cancel', form)?.addEventListener('click', () => { brainState.openMem = null; renderMemories(); });
  el.appendChild(form);
  if (m.isNew) setTimeout(() => $('.f-name', form).focus(), 0);
  return el;
}

// ---------- skills ----------
$('#skillSearch').oninput = () => renderSkills();
$('#skillFilter').onchange = () => renderSkills();

/** The local models' review state of a skill (approved, changed, needs review, rejected), as a badge. */
const REG_LABEL = { approved: 'local: approved', changed: 'local: changed, needs review', unreviewed: 'local: needs review', rejected: 'local: rejected' };
function regBadge(id) {
  const e = brainState.reg?.[id];
  if (!e || e.hostBound) return '';
  const by = e.review?.by ? ` by ${e.review.by}` : '';
  return ` <span class="badge reg-${e.state}" title="${esc(`Local models ${e.state === 'approved' ? `may load this skill (approved${by})` : 'do not load this skill until an owner approves it'}${e.findings?.length ? `. Scan: ${e.findings.length} thing(s) to check` : ''}`)}">${REG_LABEL[e.state] || e.state}</span>`;
}
const regActor = () => localStorage.getItem('duetActor') || 'creator-a';

function renderSkills() {
  const list = $('#skillList');
  const q = $('#skillSearch').value.trim().toLowerCase();
  const src = $('#skillFilter').value;
  const skills = brainState.skills.filter((s) => (!src || s.source === src) && (!q || `${s.name} ${s.description}`.toLowerCase().includes(q)));
  list.innerHTML = skills.length ? '' : '<div class="empty-note">No skills match.</div>';
  const toggle = (s, model) => {
    const v = s[model];
    const cls = v === 'native' ? 'native on' : v ? 'on' : '';
    const label = v === 'native' ? 'built-in' : v ? 'on' : 'off';
    const tip = v === 'native' ? `${NAMES[model]}'s own skill` : `${v ? 'Turn off' : 'Turn on'} for ${NAMES[model]}`;
    return `<button class="toggle ${cls}" data-model="${model}" title="${tip}"><i class="dot ${model}"></i>${NAMES[model]} ${label}</button>`;
  };
  for (const s of skills) {
    const el = document.createElement('div');
    el.className = 'skill-item';
    el.dataset.id = s.id;
    el.innerHTML =
      `<div class="skill-main"><div class="skill-name">${sourceDot(s.source)}${esc(s.name)}${s.hostBound ? ' <span class="badge">app-specific</span>' : ''}${regBadge(s.id)}</div>` +
      `<div class="skill-desc" title="${esc(s.description)}">${esc(s.description)}</div></div>` +
      `<div class="skill-toggles">${toggle(s, 'claude')}${toggle(s, 'gemini')}</div>`;
    el.querySelectorAll('.toggle:not(.native)').forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      brainState.skills = await api.brain.setSkill(s.id, b.dataset.model, !s[b.dataset.model]);
      renderSkills();
    }));
    list.appendChild(el);
    if (addSkill.openId === s.id) renderSkillDetail(el, s.id);
  }
}

// ---------- sources ----------
async function renderSources() {
  const [stats, settings] = await Promise.all([api.brain.stats(), api.getSettings()]);
  state.settings = settings;
  $('#useBrain').checked = settings.useBrain !== false;
  const n = (src) => stats.bySource[src] || 0;
  $('#srcClaude').textContent = `Synced from ~/.claude/projects/*/memory before every message. ${n('claude')} memories from Claude` +
    (stats.lastImport ? ` · last synced ${new Date(stats.lastImport).toLocaleString()}` : '');
  $('#srcGemini').textContent = 'Gemini keeps no memory files, so Duet asks Gemini to distill memories from your past Antigravity conversations. ' +
    `${n('gemini')} memories from Gemini · ${stats.learnable} conversation${stats.learnable === 1 ? '' : 's'} not read yet` +
    (stats.lastLearn ? ` · last run ${new Date(stats.lastLearn).toLocaleString()}` : '');
  $('#srcClaudeHist').textContent = 'Claude reads your past Claude Code sessions (each project folder) and saves what is worth remembering. ' +
    `${stats.learnableClaude} session${stats.learnableClaude === 1 ? '' : 's'} not read yet` +
    (stats.lastLearnClaude ? ` · last run ${new Date(stats.lastLearnClaude).toLocaleString()}` : '');
  const cbtn = $('#learnClaude');
  cbtn.disabled = stats.learningClaude || !stats.learnableClaude;
  cbtn.textContent = stats.learningClaude ? 'Learning…' : 'Learn from history';
  $('#srcFolder').textContent = stats.dir;
  const btn = $('#learnGemini');
  btn.disabled = stats.learning || !stats.learnable;
  btn.textContent = stats.learning ? 'Learning…' : 'Learn from history';
}

$('#useBrain').onchange = async (e) => {
  state.settings = await api.setSettings({ useBrain: e.target.checked });
  await api.brain.apply();
  $('#sourceResult').textContent = e.target.checked
    ? 'Brain on: both models get shared memory and skills.'
    : 'Brain off: chats run without shared memory or skills.';
};

$('#importClaude').onclick = async (e) => {
  e.target.disabled = true;
  try {
    const r = await api.brain.importNative();
    const names = [...r.added, ...r.updated];
    $('#sourceResult').textContent = names.length
      ? `Imported ${r.added.length} new and ${r.updated.length} updated memories from Claude Code: ${names.join(', ')}.`
      : 'Claude Code memories are already up to date.';
  } catch (err) {
    $('#sourceResult').textContent = 'Import failed: ' + cleanErr(err);
  }
  e.target.disabled = false;
  await loadBrainTab();
};

$('#learnGemini').onclick = async (e) => {
  e.target.disabled = true;
  e.target.textContent = 'Learning…';
  $('#sourceResult').textContent = 'Gemini is reading your Antigravity conversations. This can take a minute or two…';
  try {
    const r = await api.brain.learn();
    const names = [...r.added, ...r.updated];
    $('#sourceResult').textContent = names.length
      ? `Gemini read ${r.conversations} conversation(s) and saved ${r.added.length} new and ${r.updated.length} updated memories: ${names.join(', ')}.`
      : `Gemini read ${r.conversations} conversation(s) and found nothing new worth remembering.`;
  } catch (err) {
    $('#sourceResult').textContent = 'Learning failed: ' + cleanErr(err);
  }
  await loadBrainTab();
};

$('#learnClaude').onclick = async (e) => {
  e.target.disabled = true;
  e.target.textContent = 'Learning…';
  $('#sourceResult').textContent = 'Claude is reading your past Claude Code sessions. This can take a few minutes…';
  try {
    const r = await api.brain.learnClaude();
    const names = [...r.added, ...r.updated];
    $('#sourceResult').textContent = names.length
      ? `Claude read ${r.conversations} session(s) and saved ${r.added.length} new and ${r.updated.length} updated memories: ${names.join(', ')}.`
      : `Claude read ${r.conversations} session(s) and found nothing new worth remembering.`;
  } catch (err) {
    $('#sourceResult').textContent = 'Learning failed: ' + cleanErr(err);
  }
  await loadBrainTab();
};

$('#openBrainFolder').onclick = () => api.brain.openFolder();

// ---------- live activity ----------
let activityList = [];
function renderActivity(list) {
  activityList = list || [];
  const box = $('#activity');
  box.innerHTML = '';
  for (const a of activityList) {
    const kind = a.model === 'gemini' ? 'gemini' : a.model === 'brain' ? 'brain' : 'claude';
    const el = document.createElement('span');
    el.className = `act-pill ${kind}`;
    el.dataset.started = a.startedAt;
    el.title = a.label;
    el.innerHTML = `<span class="spinner"></span><span class="l">${esc(a.label)}</span><span class="t"></span>`;
    box.appendChild(el);
  }
  tickActivity();
  const busy = (m) => activityList.some((a) => a.model === m);
  document.querySelector('.cli-pill[data-cli="claude"]').classList.toggle('busy', busy('claude'));
  document.querySelector('.cli-pill[data-cli="agy"]').classList.toggle('busy', busy('gemini'));
  $('#openBrain').classList.toggle('busy', busy('brain'));
}
function tickActivity() {
  for (const el of document.querySelectorAll('.act-pill')) {
    const s = Math.round((Date.now() - Number(el.dataset.started)) / 1000);
    el.querySelector('.t').textContent = s >= 2 ? fmtDur(s * 1000) : '';
  }
}
setInterval(tickActivity, 1000);
api.activity().then((l) => renderActivity(l)).catch(() => {});

// ---------- toasts ----------
/** Where toasts go: an open modal dialog sits in the top layer, so a toast must live inside the top-most one. */
function toastStack() {
  const open = [...document.querySelectorAll('dialog[open]')].pop();
  if (!open) return $('#toasts');
  return open.querySelector(':scope > .toast-stack') || open.appendChild(Object.assign(document.createElement('div'), { className: 'toast-stack in-dialog' }));
}
function toast(text, onClick) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `${BRAIN_ICON}<span>${esc(text)}</span>`;
  if (onClick) el.onclick = () => { onClick(); el.remove(); };
  toastStack().appendChild(el);
  setTimeout(() => el.classList.add('out'), 4500);
  setTimeout(() => el.remove(), 4900);
}

// ---------- add / view / edit skills ----------
const addSkill = { mode: 'write', editingId: null, folder: null, openId: null };

function showAddSkill(open, edit = null) {
  $('#addSkill').classList.toggle('hidden', !open);
  addSkill.editingId = edit?.id || null;
  addSkill.folder = null;
  $('#skFolder').value = '';
  $('#skMsg').textContent = '';
  $('#skMsg').className = 'add-msg';
  $('#skName').value = edit ? edit.name : '';
  $('#skDesc').value = edit ? edit.description : '';
  $('#skBody').value = edit ? edit.body : '';
  $('#addSkillTitle').textContent = edit ? `Edit skill · ${edit.name}` : 'Add a skill';
  $('#skSave').textContent = edit ? 'Save changes' : 'Add skill';
  $('#addSkillMode').style.display = edit ? 'none' : '';
  setAddMode(edit ? 'write' : addSkill.mode);
  if (open) setTimeout(() => (edit ? $('#skBody') : $('#skName')).focus(), 0);
}
function setAddMode(mode) {
  if (!addSkill.editingId) addSkill.mode = mode;
  document.querySelectorAll('#addSkillMode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  document.querySelectorAll('.add-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.add !== mode));
  $('#skSave').textContent = addSkill.editingId ? 'Save changes' : mode === 'import' ? 'Import' : 'Add skill';
}
$('#addSkillBtn').onclick = () => showAddSkill($('#addSkill').classList.contains('hidden'));
document.querySelectorAll('#addSkillMode button').forEach((b) => (b.onclick = () => setAddMode(b.dataset.mode)));
$('#skCancel').onclick = () => showAddSkill(false);
$('#skBrowse').onclick = async () => {
  const dir = await api.brain.pickSkillFolder();
  if (dir) { addSkill.folder = dir; $('#skFolder').value = dir; }
};
$('#skSave').onclick = async () => {
  const msg = $('#skMsg');
  const btn = $('#skSave');
  msg.className = 'add-msg';
  btn.disabled = true;
  const wasEditing = !!addSkill.editingId;
  try {
    let names;
    if (addSkill.mode === 'import' && !addSkill.editingId) {
      if (!addSkill.folder) throw new Error('Choose a folder first.');
      msg.textContent = 'Copying skills and sharing them with both models…';
      names = await api.brain.importSkills(addSkill.folder);
    } else {
      msg.textContent = 'Saving and sharing with both models…';
      const s = await api.brain.createSkill({
        name: $('#skName').value.trim(), description: $('#skDesc').value.trim(), body: $('#skBody').value,
        overwrite: !!addSkill.editingId, previousId: addSkill.editingId,
      });
      names = [s.name];
    }
    showAddSkill(false);
    $('#skillFilter').value = '';
    await loadBrainTab();
    toast(`${wasEditing ? 'Updated' : 'Added'} skill${names.length > 1 ? 's' : ''} ${names.join(', ')}; Claude and Gemini can use ${names.length > 1 ? 'them' : 'it'} from the next message`);
    addSkill.openId = names.length === 1 ? `duet:${names[0]}` : null;
    renderSkills();
  } catch (err) {
    msg.textContent = cleanErr(err);
    msg.className = 'add-msg err';
  }
  btn.disabled = false;
};

// Click a skill name to view it; Duet skills can be edited or deleted.
document.getElementById('skillList').addEventListener('click', async (e) => {
  const nameEl = e.target.closest('.skill-name');
  if (!nameEl) return;
  const item = nameEl.closest('.skill-item');
  const id = item.dataset.id;
  addSkill.openId = addSkill.openId === id ? null : id;
  renderSkills();
});

async function renderSkillDetail(item, id) {
  const s = await api.brain.readSkill(id);
  if (!s) return;
  const d = document.createElement('div');
  d.className = 'skill-detail';
  d.innerHTML = `<div class="meta">${esc(s.dir)}${s.files.length ? ' · also contains: ' + esc(s.files.join(', ')) : ''}</div><pre></pre>` +
    (s.editable ? '<div class="actions"><button class="small sd-edit">Edit</button><button class="small danger sd-del">Delete</button></div>' : '');
  d.querySelector('pre').textContent = s.body;
  const reg = brainState.reg?.[id];
  if (reg && !reg.hostBound) {
    const m = reg.manifest || {};
    const box = document.createElement('div');
    box.className = 'skill-review';
    const finds = (reg.findings || []).map((f) => `<li><code>${esc(f.file)}${f.line ? `:${f.line}` : ''}</code> ${esc(f.why)}</li>`).join('');
    box.innerHTML = `<div class="meta">Local models: <b>${esc(REG_LABEL[reg.state] || reg.state)}</b>${reg.review?.by ? ` · reviewed by ${esc(reg.review.by)}${reg.review.at ? ` on ${esc(String(reg.review.at).slice(0, 10))}` : ''}` : ''} · version ${esc(m.version || '0')}${m.license ? ` · licence: ${esc(String(m.license).slice(0, 120))}` : ''}${m.source?.url ? ` · source: ${esc(m.source.url)}${m.source.commit ? ` @ ${esc(String(m.source.commit).slice(0, 10))}` : ''}` : ''} · used ${reg.uses || 0} times</div>` +
      (finds ? `<div class="meta">Scan (check these before approving):</div><ul class="scan-list">${finds}</ul>` : '<div class="meta">Scan: nothing flagged.</div>') +
      `<div class="actions">${reg.state === 'approved' ? '<button class="small sr-revoke">Withdraw approval</button>' : '<button class="small sr-approve">Approve for local models</button>'}${reg.state !== 'rejected' ? '<button class="small danger sr-reject">Reject</button>' : ''}</div>`;
    const act = async (fn, msg) => { try { await fn(); await loadBrainTab(); toast(msg); } catch (err) { toast(String(err.message || err)); } };
    box.querySelector('.sr-approve')?.addEventListener('click', () => act(() => api.governance.approveSkill(regActor(), id, ''), `Approved ${s.name} for the local models`));
    box.querySelector('.sr-revoke')?.addEventListener('click', () => act(() => api.governance.revokeSkill(regActor(), id), `Approval withdrawn: ${s.name}`));
    box.querySelector('.sr-reject')?.addEventListener('click', () => { const why = prompt(`Reject ${s.name}? Reason (optional):`, ''); if (why === null) return; act(() => api.governance.rejectSkill(regActor(), id, why), `Rejected ${s.name}`); });
    d.appendChild(box);
  }
  d.querySelector('.sd-edit')?.addEventListener('click', () => { showAddSkill(true, s); $('#skillList').parentElement.scrollTop = 0; });
  d.querySelector('.sd-del')?.addEventListener('click', async () => {
    if (!confirm(`Delete skill "${s.name}"? Both models lose it from the next message.`)) return;
    await api.brain.deleteSkill(id);
    addSkill.openId = null;
    await loadBrainTab();
    toast(`Deleted skill ${s.name}`);
  });
  item.after(d);
  item.scrollIntoView({ block: 'nearest' });
}
