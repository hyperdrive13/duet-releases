/* Duet friend page: sign in, chat with the host's model. Chats are kept in this browser only (localStorage). */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let me = null;
  let chats = [];          // [{ id, title, messages: [{ role, content }] }]
  let cur = null;
  let mode = 'fast';
  let ctrl = null;

  const key = () => `duet-friend-chats:${me.username}`;
  const load = () => { try { chats = JSON.parse(localStorage.getItem(key()) || '[]'); } catch { chats = []; } };
  const save = () => { try { localStorage.setItem(key(), JSON.stringify(chats.slice(0, 100))); } catch { /* full */ } };

  async function api(path, body) {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin' } : {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `error ${r.status}`); e.status = r.status; throw e; }
    return j;
  }

  /* ---------------------------------------------------------------- render */
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function md(text) {
    // code fences, inline code, bold; everything else escaped (no HTML from the model ever reaches the page)
    const out = [];
    const parts = text.split(/```/);
    parts.forEach((part, i) => {
      if (i % 2) {
        const nl = part.indexOf('\n');
        const code = nl >= 0 ? part.slice(nl + 1) : part;
        out.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
      } else {
        const html = esc(part).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
        html.split(/\n{2,}/).forEach((para) => { if (para.trim()) out.push(`<p>${para.replace(/\n/g, '<br>')}</p>`); });
      }
    });
    return out.join('');
  }
  function splitThink(text) {
    const m = text.match(/^\s*<think>([\s\S]*?)(<\/think>|$)([\s\S]*)$/);
    return m ? { think: m[1].trim(), answer: m[3], open: !m[2] } : { think: '', answer: text, open: false };
  }
  function msgEl(role, text, extra = '') {
    const d = document.createElement('div');
    d.className = `msg ${role === 'user' ? 'user' : 'bot'}${extra}`;
    d.innerHTML = `<div class="tag">${role === 'user' ? 'YOU' : 'DUET'}</div><div class="body"></div>`;
    fill(d, role, text);
    return d;
  }
  function fill(d, role, text, streaming = false) {
    const b = d.querySelector('.body');
    if (role === 'user') { b.innerHTML = `<p>${esc(text).replace(/\n/g, '<br>')}</p>`; return; }
    const { think, answer, open } = splitThink(text);
    b.innerHTML = (think ? `<div class="think">${esc(think)}</div>` : '') + md(answer || (open ? '' : ''));
    b.classList.toggle('cursor', streaming);
  }
  function renderChats() {
    const nav = $('chats');
    nav.innerHTML = '';
    for (const c of chats) {
      const a = document.createElement('a');
      a.className = c.id === cur?.id ? 'on' : '';
      a.innerHTML = `<span>${esc(c.title || 'New chat')}</span><button class="x" title="Delete" aria-label="Delete chat">×</button>`;
      a.onclick = (ev) => {
        if (ev.target.classList.contains('x')) { chats = chats.filter((x) => x !== c); if (cur === c) cur = null; save(); renderChats(); renderLog(); return; }
        cur = c; renderChats(); renderLog(); $('side').classList.remove('open');
      };
      nav.appendChild(a);
    }
  }
  function renderLog() {
    const log = $('log');
    log.innerHTML = '';
    if (!cur || !cur.messages.length) { log.innerHTML = '<div class="empty">Ask anything.</div>'; return; }
    for (const m of cur.messages) log.appendChild(msgEl(m.role, m.content));
    log.scrollTop = log.scrollHeight;
  }
  async function refreshMe() {
    try {
      me = await api('/f/api/me');
      $('who').textContent = me.username;
      $('quota').textContent = `${me.used} of ${me.per_hour} messages this hour`;
      $('status').textContent = me.ready ? (me.active + me.waiting > 0 ? `online · ${me.active + me.waiting} answering now` : 'online') : 'the host has no model loaded right now';
      return true;
    } catch (e) { if (e.status === 401) { showLogin(); } return false; }
  }

  /* ------------------------------------------------------------------ chat */
  async function ask(text) {
    if (!cur) { cur = { id: Date.now().toString(36), title: '', messages: [] }; chats.unshift(cur); }
    if (!cur.title) cur.title = text.slice(0, 60);
    cur.messages.push({ role: 'user', content: text });
    save(); renderChats(); renderLog();
    const log = $('log');
    const d = msgEl('assistant', '');
    log.appendChild(d);
    const body = d.querySelector('.body');
    body.classList.add('cursor');
    let text2 = '';
    const t0 = performance.now();
    busy(true);
    ctrl = new AbortController();
    try {
      const r = await fetch('/f/api/chat', {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ messages: cur.messages, mode: mode === 'think' ? 'think' : 'fast' })
      });
      if (!r.ok) { const j = await r.json().catch(() => ({})); if (r.status === 401) return showLogin(); throw new Error(j.error || `error ${r.status}`); }
      const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!line.startsWith('data: ')) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.type === 'queue') body.innerHTML = `<p class="meta">waiting in line · ${ev.place} ahead of you</p>`;
          if (ev.type === 'delta') { text2 += ev.text; fill(d, 'assistant', text2, true); stick(); }
          if (ev.type === 'error') throw new Error(ev.message);
        }
      }
      fill(d, 'assistant', text2);
      const s = (performance.now() - t0) / 1000;
      const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = `${s.toFixed(1)} s`;
      body.appendChild(meta);
    } catch (e) {
      if (e.name === 'AbortError') { fill(d, 'assistant', text2 + (text2 ? '\n\n' : '') + '_(stopped)_'); }
      else { d.classList.add('err'); body.classList.remove('cursor'); body.textContent = e.message; }
    } finally {
      ctrl = null; busy(false);
      if (text2) { cur.messages.push({ role: 'assistant', content: text2 }); save(); }
      else if (cur.messages.at(-1)?.role === 'user') { /* keep the question so it can be resent */ }
      refreshMe();
    }
  }
  function stick() { const log = $('log'); if (log.scrollHeight - log.scrollTop - log.clientHeight < 140) log.scrollTop = log.scrollHeight; }
  function busy(b) { $('send').hidden = b; $('stop').hidden = !b; $('q').disabled = b; }

  /* ---------------------------------------------------------------- wiring */
  function showLogin() { $('app').hidden = true; $('login').hidden = false; $('user').focus(); }
  async function showApp() {
    $('login').hidden = true; $('app').hidden = false;
    load(); cur = chats[0] || null; renderChats(); renderLog(); $('q').focus();
  }
  $('loginForm').onsubmit = async (ev) => {
    ev.preventDefault(); $('loginErr').textContent = ''; $('loginBtn').disabled = true;
    try { await api('/f/api/login', { username: $('user').value.trim(), password: $('pass').value }); $('pass').value = ''; if (await refreshMe()) showApp(); }
    catch (e) { $('loginErr').textContent = e.message; }
    finally { $('loginBtn').disabled = false; }
  };
  $('logout').onclick = async () => { try { await api('/f/api/logout', {}); } catch { /* signed out anyway */ } me = null; showLogin(); };
  $('newChat').onclick = () => { cur = null; renderChats(); renderLog(); $('q').focus(); $('side').classList.remove('open'); };
  $('menu').onclick = () => $('side').classList.toggle('open');
  $('stop').onclick = () => ctrl?.abort();
  const setMode = (m) => { mode = m; $('modeFast').classList.toggle('on', m === 'fast'); $('modeThink').classList.toggle('on', m === 'think'); $('modeFast').setAttribute('aria-checked', String(m === 'fast')); $('modeThink').setAttribute('aria-checked', String(m === 'think')); };
  $('modeFast').onclick = () => setMode('fast');
  $('modeThink').onclick = () => setMode('think');
  const q = $('q');
  q.addEventListener('input', () => { q.style.height = 'auto'; q.style.height = `${Math.min(200, q.scrollHeight)}px`; });
  q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $('ask').requestSubmit(); } });
  $('ask').onsubmit = (ev) => { ev.preventDefault(); const t = q.value.trim(); if (!t || ctrl) return; q.value = ''; q.style.height = 'auto'; ask(t); };
  /* ---------------------------------------------------------------- memory */
  async function openMemory() {
    $('memView').hidden = false;
    $('memList').innerHTML = '<div class="muted">loading…</div>';
    try {
      const m = await api('/f/api/memory');
      $('memOn').checked = m.on;
      $('memList').innerHTML = m.items.length ? '' : '<div class="muted">Nothing yet. Duet reviews your chats at the end of each day.</div>';
      for (const it of m.items) {
        const row = document.createElement('div'); row.className = 'm';
        row.innerHTML = `<small>${esc(it.kind)}</small><span>${esc(it.content)}</span><button class="ghost" aria-label="Forget this">Forget</button>`;
        row.querySelector('button').onclick = async () => { await api('/f/api/memory/delete', { id: it.id }); row.remove(); };
        $('memList').appendChild(row);
      }
      $('memGuide').textContent = m.guidance || 'No notes yet.';
      $('memJournal').innerHTML = m.journal.length ? m.journal.map((d) => `<div class="d"><b>${esc(d.day)}</b><p>${esc(d.summary || '')}</p><p>${esc(d.reflection || '')}</p></div>`).join('') : '<div class="muted">The first reflection appears after your first day of chats.</div>';
    } catch (e) { $('memList').innerHTML = `<div class="muted">${esc(e.message)}</div>`; }
  }
  $('memBtn').onclick = () => { $('side').classList.remove('open'); openMemory(); };
  $('memClose').onclick = () => { $('memView').hidden = true; };
  $('memView').onclick = (ev) => { if (ev.target === $('memView')) $('memView').hidden = true; };
  $('memOn').onchange = async (ev) => { try { await api('/f/api/memory/settings', { on: ev.target.checked }); } catch { ev.target.checked = !ev.target.checked; } };
  $('memForget').onclick = async () => {
    const b = $('memForget');
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Press again to erase everything for good'; setTimeout(() => { b.dataset.sure = ''; b.textContent = 'Erase everything Duet remembers about me'; }, 5000); return; }
    await api('/f/api/memory/forget', {}); b.dataset.sure = ''; b.textContent = 'Erased'; openMemory();
  };
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') $('memView').hidden = true; });
  setInterval(() => { if (me && !ctrl) refreshMe(); }, 30000);
  refreshMe().then((ok) => (ok ? showApp() : showLogin()));
})();
