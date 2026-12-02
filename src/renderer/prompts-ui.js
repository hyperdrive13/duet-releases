/* Saved prompts: type "/" in the message box for the list (arrows + Enter or Tab to pick, Esc to close), or type
   "/name your text" and send. Managed in the Saved prompts dialog (Settings, or the link at the bottom of the list).
   Loaded after app.js. Top-level names start with "sp" so they can't clash with other scripts. */
'use strict';

const spState = { items: [], open: false, matches: [], sel: 0, editing: null };
const spMenu = $('#slashMenu');
const spDlg = $('#promptsDlg');
const spForm = $('#promptForm');
const WHO_LABEL = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'Local model', all: 'All together' };

async function spLoad() { spState.items = await api.prompts.list(); }
spLoad();

/** "/name rest" -> { prompt, text } (same rules as src/prompts.js), or null. */
function spExpand(value) {
  const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(String(value).trim());
  if (!m) return null;
  const p = spState.items.find((x) => x.name === m[1].toLowerCase());
  if (!p) return null;
  const rest = (m[2] || '').trim();
  const text = p.text.includes('{{input}}') ? p.text.split('{{input}}').join(rest) : (rest ? `${p.text}\n\n${rest}` : p.text);
  return { prompt: p, text: text.trim() };
}

/** Picks who answers for a prompt that says so. */
function spApplyWho(who) {
  if (!who) return;
  if (who === 'all') {
    const on = typeof mpEnabled === 'function' ? mpEnabled() : ['claude', 'gemini', 'local'];
    const all = on.filter((m) => m !== 'local' || state.localReady);
    if (all.length < 2) { setMode(all[0] || 'claude'); return; }
    state.participants = all;
    renderParts();
    setMode('collaborate');
    api.setSettings({ collabParticipants: all });
  } else if ((who !== 'local' || state.localReady) && (typeof mpEnabled !== 'function' || mpEnabled().includes(who))) setMode(who);
}

function spClose() { spState.open = false; spMenu.classList.add('hidden'); input.removeAttribute('aria-activedescendant'); }
function spRender() {
  const v = input.value;
  const m = /^\/([a-z0-9-]*)$/i.exec(v);
  if (!m) { spClose(); return; }
  const q = m[1].toLowerCase();
  spState.matches = spState.items.filter((p) => p.name.includes(q) || (p.description || '').toLowerCase().includes(q))
    .sort((a, b) => (b.name.startsWith(q) ? 1 : 0) - (a.name.startsWith(q) ? 1 : 0));
  spState.sel = Math.min(spState.sel, Math.max(0, spState.matches.length - 1));
  spMenu.innerHTML = (spState.matches.length
    ? spState.matches.map((p, i) => `<div class="slash-item${i === spState.sel ? ' sel' : ''}" role="option" id="sp-${i}" data-i="${i}" aria-selected="${i === spState.sel}">` +
        `<b>/${esc(p.name)}</b><span>${esc(p.description || p.text.slice(0, 80))}</span>${p.who ? `<em>${esc(WHO_LABEL[p.who])}</em>` : ''}</div>`).join('')
    : `<div class="slash-empty">No saved prompt matches /${esc(q)}.</div>`) +
    '<div class="slash-foot"><button type="button" id="spManage">Manage saved prompts…</button><span>↑↓ to choose, Enter or Tab to use, Esc to close</span></div>';
  spMenu.classList.remove('hidden');
  spState.open = true;
  input.setAttribute('aria-activedescendant', `sp-${spState.sel}`);
  spMenu.querySelectorAll('.slash-item').forEach((el) => {
    el.onmousedown = (e) => { e.preventDefault(); spPick(spState.matches[el.dataset.i]); };
  });
  $('#spManage').onmousedown = (e) => { e.preventDefault(); spClose(); spOpenManager(); };
}

/** Puts a chosen prompt in the message box, with the cursor where {{input}} was (or at the end). */
function spPick(p) {
  if (!p) return;
  const at = p.text.indexOf('{{input}}');
  input.value = p.text.replace('{{input}}', '');
  autosize();
  input.focus();
  const pos = at >= 0 ? at : input.value.length;
  input.setSelectionRange(pos, pos);
  spApplyWho(p.who);
  api.prompts.used(p.name);
  spClose();
}

input.addEventListener('input', () => { spState.sel = 0; spRender(); });
input.addEventListener('blur', () => setTimeout(spClose, 120));
input.addEventListener('keydown', (e) => {
  if (spState.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      const n = spState.matches.length;
      if (n) { spState.sel = (spState.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; spRender(); }
      return;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      if (spState.matches.length) { e.preventDefault(); e.stopImmediatePropagation(); spPick(spState.matches[spState.sel]); }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); spClose(); return; }
  }
  // "/name some text" sent directly: expand it first.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) spExpandInPlace();
}, true);
$('#send').addEventListener('click', spExpandInPlace, true);
function spExpandInPlace() {
  const x = spExpand(input.value);
  if (!x) return;
  input.value = x.text;
  spApplyWho(x.prompt.who);
  api.prompts.used(x.prompt.name);
}

// ---------- manager ----------
function spFill(p) {
  spState.editing = p ? p.name : null;
  spForm.elements.name.value = p?.name || '';
  spForm.elements.description.value = p?.description || '';
  spForm.elements.text.value = p?.text || '';
  spForm.elements.who.value = p?.who || '';
  $('#promptDelete').classList.toggle('hidden', !p);
  $('#promptMsg').textContent = '';
  spRenderList();
}
function spRenderList() {
  const list = $('#promptsList');
  list.innerHTML = '';
  for (const p of spState.items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'prompt-row' + (p.name === spState.editing ? ' active' : '');
    b.innerHTML = `<b>/${esc(p.name)}</b><small>${esc(p.description || p.text.slice(0, 60))}</small>`;
    b.onclick = () => spFill(p);
    list.appendChild(b);
  }
}
async function spOpenManager(prefillText) {
  await spLoad();
  spFill(null);
  if (prefillText) spForm.elements.text.value = prefillText;
  spDlg.showModal();
  spForm.elements.name.focus();
}
spForm.onsubmit = async (e) => {
  e.preventDefault();
  try {
    const saved = await api.prompts.save({ name: spForm.elements.name.value, description: spForm.elements.description.value, text: spForm.elements.text.value, who: spForm.elements.who.value, previous: spState.editing });
    await spLoad();
    spFill(spState.items.find((p) => p.name === saved.name));
    $('#promptMsg').textContent = `Saved. Type /${saved.name} in the message box to use it.`;
    $('#promptMsg').className = 'prompt-msg ok';
  } catch (err) {
    $('#promptMsg').textContent = cleanErr(err);
    $('#promptMsg').className = 'prompt-msg err';
  }
};
$('#promptNew').onclick = () => { spFill(null); spForm.elements.name.focus(); };
$('#promptDelete').onclick = async () => {
  if (!spState.editing || !confirm(`Delete /${spState.editing}?`)) return;
  await api.prompts.remove(spState.editing);
  await spLoad();
  spFill(null);
};
$('#promptsClose').onclick = () => spDlg.close();
$('#openPrompts').onclick = () => spOpenManager();
