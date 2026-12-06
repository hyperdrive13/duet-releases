/* Artifacts panel: interactive pages the models make (checklists, trackers, calculators...). They run in a sandboxed
   frame on their own origin; what you tick or type is saved through a small postMessage bridge. Loaded after app.js. */
'use strict';

const ART_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 8.5h17"/><path d="M7.5 12.5l1.6 1.6 3-3M14 13h3.5M7.5 16.8h10"/></svg>';
const artState = { open: false, list: [], current: null, v: null }; // current = artifact id shown in the frame
const artFrame = $('#artFrame');

const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};

async function refreshArtifacts() {
  artState.list = await api.artifacts.list();
  $('#artCount').textContent = artState.list.length || '';
  if (artState.open && !artState.current) renderGallery();
  if (artState.current && !artState.list.some((a) => a.id === artState.current)) showGallery();
}

function setArtOpen(open) {
  artState.open = open;
  $('#artPanel').classList.toggle('hidden', !open);
  document.querySelector('.app').classList.toggle('art-open', open);
  $('#openArtifacts').classList.toggle('active', open);
  if (open && !artState.current) renderGallery();
  if (typeof fitTerms === 'function') fitTerms();
}

function renderGallery() {
  const g = $('#artGallery');
  if (!artState.list.length) {
    g.innerHTML = `<div class="art-empty">${ART_ICON}<p>Nothing here yet.</p><p class="sub">Ask for a checklist, tracker, planner or calculator and it opens here, ready to click and fill in. What you enter is saved.</p></div>`;
    return;
  }
  g.innerHTML = '';
  for (const a of artState.list) {
    const b = document.createElement('button');
    b.className = 'art-row';
    b.innerHTML = `<i class="dot ${esc(a.model || '')}"></i><span class="art-row-main"><b>${esc(a.title)}</b>` +
      `<small>${a.version > 1 ? `Version ${a.version}, updated` : 'Made'} ${ago(a.updatedAt)} by ${esc(NAMES[a.model] || a.model || 'a model')}${a.hasData ? '. Has your entries' : ''}</small></span>`;
    b.onclick = () => openArtifact(a.id);
    g.appendChild(b);
  }
}

function showGallery() {
  artState.current = null;
  artFrame.removeAttribute('src');
  $('#artStage').classList.add('hidden');
  $('#artGallery').classList.remove('hidden');
  $('#artTools').classList.add('hidden');
  $('#artVersion').classList.add('hidden');
  $('#artBack').classList.add('hidden');
  $('#artTitle').textContent = 'Artifacts';
  renderGallery();
}

async function openArtifact(id, v) {
  const a = await api.artifacts.get(id, v);
  if (!a) { toast('That artifact was deleted.'); return; }
  artState.current = id;
  artState.v = a.v;
  if (!artState.open) setArtOpen(true);
  $('#artGallery').classList.add('hidden');
  $('#artStage').classList.remove('hidden');
  $('#artTools').classList.remove('hidden');
  $('#artBack').classList.remove('hidden');
  $('#artTitle').textContent = a.title;
  const sel = $('#artVersion');
  sel.innerHTML = a.versions.map((x) => `<option value="${x.v}"${x.v === a.v ? ' selected' : ''}>v${x.v}${x.v === a.versions.length ? ' (latest)' : ''}</option>`).join('');
  sel.classList.toggle('hidden', a.versions.length < 2);
  loadFrame();
}
function loadFrame() { artFrame.src = `duet-artifact://${artState.current}/v${artState.v}?t=${Date.now()}`; }

// Messages from the artifact: saved data and "put this in the message box".
window.addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== artFrame.contentWindow || !d || d.__duet !== 1 || d.id !== artState.current) return;
  if (d.type === 'state') api.artifacts.setState(d.id, d.state).catch((err) => toast(String(err.message || err)));
  else if (d.type === 'send' && typeof d.text === 'string') {
    input.value = d.text;
    autosize();
    input.focus();
    toast('Added to the message box. Press Enter to send.');
  }
});

/** Cards under a reply for the artifacts it made. */
function renderArtifactCards(entry, el) {
  el.querySelector('.art-cards')?.remove();
  if (!entry.artifacts?.length) return;
  const box = document.createElement('div');
  box.className = 'art-cards';
  for (const a of entry.artifacts) {
    const b = document.createElement('button');
    b.className = 'art-card';
    b.innerHTML = `${ART_ICON}<span class="art-card-main"><b>${esc(a.title)}</b><small>${a.isNew ? 'New artifact' : `Version ${a.version}`}. Click to open</small></span>`;
    b.onclick = () => openArtifact(a.id, a.version);
    box.appendChild(b);
  }
  const md = $('.md', el);
  (md.nextElementSibling?.classList.contains('error-box') ? md.nextElementSibling : md).after(box);
}

// ---------- panel controls ----------
$('#openArtifacts').onclick = () => setArtOpen(!artState.open);
$('#artClose').onclick = () => setArtOpen(false);
$('#artBack').onclick = showGallery;
$('#artReload').onclick = loadFrame;
$('#artVersion').onchange = (e) => openArtifact(artState.current, Number(e.target.value));
$('#artSave').onclick = async () => { const p = await api.artifacts.saveAs(artState.current, artState.v); if (p) toast('Saved.'); };
$('#artReset').onclick = async () => {
  if (!confirm('Clear everything you ticked or typed in this artifact?')) return;
  await api.artifacts.clearState(artState.current);
  loadFrame();
};
$('#artDelete').onclick = async () => {
  const a = artState.list.find((x) => x.id === artState.current);
  if (!confirm(`Delete "${a?.title || artState.current}" and all its versions? This can't be undone.`)) return;
  await api.artifacts.remove(artState.current);
  showGallery();
};
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && (e.key === 'A' || e.key === 'a')) { e.preventDefault(); setArtOpen(!artState.open); }
});

// Drag the left edge to resize; the width is remembered on this PC.
(() => {
  const app = document.querySelector('.app');
  try { const w = localStorage.getItem('duet.artWidth'); if (w) app.style.setProperty('--art-w', w); } catch { /* storage off */ }
  const handle = $('#artResize');
  handle.addEventListener('pointerdown', (e) => {
    handle.setPointerCapture(e.pointerId);
    artFrame.style.pointerEvents = 'none';
    const move = (ev) => {
      const w = Math.min(Math.max(window.innerWidth - ev.clientX, 340), window.innerWidth - 72 - 236 - 380);
      app.style.setProperty('--art-w', w + 'px');
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      artFrame.style.pointerEvents = '';
      try { localStorage.setItem('duet.artWidth', app.style.getPropertyValue('--art-w')); } catch { /* storage off */ }
      if (typeof fitTerms === 'function') fitTerms();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up, { once: true });
  });
})();

// New or updated artifacts: open the first one if it came from the chat you're looking at.
api.onTurnEvent((ev) => {
  if (ev.type !== 'artifacts-changed') return;
  refreshArtifacts().then(() => {
    const first = ev.saved?.[0];
    if (first && (!ev.chatId || ev.chatId === state.currentId)) openArtifact(first.id, first.version);
  });
});

$('#artBack').classList.add('hidden');
refreshArtifacts();
