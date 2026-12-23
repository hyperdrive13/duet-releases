import { $, $$, esc, icon, toast, modal, copy, renderMarkdown, relTime, streamTerm, every } from '../lib.js';

/* Workbench: a real shell in the agents' workspace, the files they wrote,
   and the hand-off queue (finished tasks + owner approvals). */

let wsRoot = '';
const shortCwd = (cwd) => {
  if (!cwd) return '~/workspace';
  if (wsRoot && cwd.toLowerCase().startsWith(wsRoot.toLowerCase())) return '~/workspace' + cwd.slice(wsRoot.length).replace(/\\/g, '/');
  return cwd.replace(/\\/g, '/');
};

function codeHTML(text) {
  return String(text ?? '').split('\n').map((l, i) => {
    const escLine = esc(l)
      .replace(/(\/\/.*|#.*)$/g, '<span class="cm">$1</span>')
      .replace(/&#39;(.*?)&#39;/g, '<span class="str">&#39;$1&#39;</span>')
      .replace(/\b(const|let|var|function|return|if|else|import|from|for|while|in|of|module|def|class|async|await|export)\b/g, '<span class="kw">$1</span>');
    return `<div><span class="ln">${String(i + 1).padStart(3, ' ')}</span>${escLine}</div>`;
  }).join('');
}

const GLYPH = (name) => String(name || '??').replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '··';

export function render(ctx) {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// WORKBENCH · HANDS</div>
      <h1>The same files<br>the agents touch.</h1>
      <div class="sub">A terminal that runs where the crew runs, a viewer for what it wrote, and the hand-off queue between agents. Nothing is hidden behind a chat bubble.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="wbCopy">${icon('copy', 13)} COPY PATH</button>
      <button class="btn cyan" id="wbOpen">${icon('folder', 13)} OPEN FOLDER</button>
    </div>
  </div>

  <div class="tabs" id="wbTabs">
    <button class="tab active" data-tab="terminal">TERMINAL</button>
    <button class="tab" data-tab="code">CODE</button>
    <button class="tab" data-tab="handoff">HAND-OFF <span id="wbWaitTab"></span></button>
  </div>

  <div data-panel="terminal">
    <div class="panel glow-cyan">
      <div class="panel-head"><div class="ph-left"><h2>pty · local</h2><span class="pill green"><i class="dot"></i>ATTACHED</span></div><div class="ph-right" id="termCwd">~/workspace</div></div>
      <div class="panel-body" style="padding:10px">
        <div class="term-shell" id="term">
          <div><span class="prompt">duet@local:~/workspace$</span> <span class="di">${/Win/.test(navigator.platform) ? 'PowerShell' : 'Shell'} attached · ${esc(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))} · type help</span></div>
        </div>
        <div style="display:flex;gap:8px;margin-top:8px" class="mono">
          <span class="prompt" style="color:var(--magenta);font-size:10.5px">$</span>
          <input id="termInput" placeholder="type a command… (help · clear · Ctrl+C stops)" autocomplete="off" spellcheck="false" />
          <button class="btn sm" id="termGo">RUN</button>
          <button class="btn sm ghost" id="termStop" disabled>STOP</button>
        </div>
      </div>
    </div>
  </div>

  <div data-panel="code" class="hidden">
    <div class="split">
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Workspace</h2></div><div class="ph-right"><span id="treeCount">…</span> · <button class="btn sm ghost" id="treeRefresh">${icon('refresh', 11)}</button></div></div>
        <div class="panel-body" style="padding:10px">
          <div class="file-tree" id="tree"><div class="mono-sm">loading…</div></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2 id="codeName">no file</h2></div><div class="ph-right" id="codeMeta">read-only view</div></div>
        <div class="panel-body" style="padding:10px"><div class="code-view" id="codeView" style="max-height:520px"><span class="cm">// pick a file on the left</span></div></div>
      </div>
    </div>
  </div>

  <div data-panel="handoff" class="hidden">
    <div class="panel">
      <div class="panel-head"><div class="ph-left"><h2>Hand-off queue</h2><span class="pill yellow" id="hoPill">… WAITING</span></div><div class="ph-right">crew → owner</div></div>
      <div class="panel-body" id="hoList"><div class="mono-sm">loading…</div></div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  const st = ctx.state;
  if (!st.termSession) st.termSession = 't_' + Math.random().toString(36).slice(2, 10);
  if (!st.termHistory) st.termHistory = [];
  const session = st.termSession;

  /* ------------------------------------------------------------- tabs */
  const showTab = (name) => {
    $$('#wbTabs .tab', el).forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
    $$('[data-panel]', el).forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== name));
    if (name === 'code') loadTree();
    if (name === 'handoff') loadHandoff();
  };
  $$('#wbTabs .tab', el).forEach((t) => t.onclick = () => showTab(t.dataset.tab));

  ctx.api.get('/api/workspace').then((w) => { wsRoot = w.path || ''; }).catch(() => {});

  /* ---------------------------------------------------------- terminal */
  const term = $('#term', el);
  const input = $('#termInput', el);
  const stopBtn = $('#termStop', el);
  const goBtn = $('#termGo', el);
  let cwd = st.termCwd || '';
  let busy = false;
  let hIdx = st.termHistory.length;
  const print = (html) => {
    const row = document.createElement('div');
    row.innerHTML = html;
    term.appendChild(row);
    term.scrollTop = term.scrollHeight;
    return row;
  };
  const setCwd = (c) => { if (c) { cwd = c; st.termCwd = c; } const t = $('#termCwd', el); if (t) t.textContent = shortCwd(cwd); };
  setCwd(cwd);

  const run = async (raw) => {
    const c = raw.trim();
    if (!c || busy) return;
    st.termHistory.push(c);
    if (st.termHistory.length > 100) st.termHistory.shift();
    hIdx = st.termHistory.length;
    print(`<span class="prompt">duet@local:${esc(shortCwd(cwd))}$</span> <span class="in">${esc(c)}</span>`);
    if (c === 'clear' || c === 'cls') { term.innerHTML = ''; return; }
    if (c === 'help') {
      print(`<span class="di">This is a real ${/Win/.test(navigator.platform) ? 'PowerShell' : 'shell'} on this PC, started in the agents' workspace. Every command is written to the audit chain.\ncd &lt;folder&gt; sticks between commands · clear · Ctrl+C or STOP ends a running command · ↑/↓ history</span>`.replace(/\n/g, '<br>'));
      return;
    }
    busy = true;
    stopBtn.disabled = false;
    goBtn.disabled = true;
    const out = document.createElement('pre');
    out.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-word;color:#b9c8d8;font:inherit';
    term.appendChild(out);
    try {
      const done = await streamTerm(session, c, (text) => {
        out.textContent += text;
        if (out.textContent.length > 300000) out.textContent = out.textContent.slice(-200000);
        term.scrollTop = term.scrollHeight;
      });
      setCwd(done.cwd);
      if (done.code && done.code !== 0) print(`<span class="di">exit ${esc(done.code)}</span>`);
    } catch (err) {
      print(`<span class="re">${esc(err.message)}</span>`);
    } finally {
      if (!out.textContent) out.remove();
      busy = false;
      stopBtn.disabled = true;
      goBtn.disabled = false;
      term.scrollTop = term.scrollHeight;
    }
  };
  const stop = () => { if (busy) ctx.api.post('/api/term/stop', { session }).catch(() => {}); };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const v = input.value; input.value = ''; run(v); }
    else if (e.key === 'ArrowUp') { if (hIdx > 0) { hIdx--; input.value = st.termHistory[hIdx] || ''; } e.preventDefault(); }
    else if (e.key === 'ArrowDown') { if (hIdx < st.termHistory.length) { hIdx++; input.value = st.termHistory[hIdx] || ''; } e.preventDefault(); }
    else if (e.key === 'c' && e.ctrlKey && !window.getSelection()?.toString()) { if (busy) { e.preventDefault(); stop(); print('<span class="di">^C</span>'); } }
  });
  goBtn.onclick = () => { const v = input.value; input.value = ''; run(v); input.focus(); };
  stopBtn.onclick = stop;

  /* --------------------------------------------------------- code tab */
  let currentFile = null;
  const openFile = async (rel) => {
    currentFile = rel;
    $$('#tree .f', el).forEach((x) => x.classList.toggle('on', x.dataset.file === rel));
    $('#codeName', el).textContent = rel.split(/[\\/]/).pop();
    $('#codeMeta', el).textContent = 'loading…';
    try {
      const f = await ctx.api.get(`/api/workspace/file?path=${encodeURIComponent(rel)}`);
      $('#codeView', el).innerHTML = codeHTML(f.text);
      $('#codeMeta', el).textContent = `${rel.replace(/\\/g, '/')} · ${f.size} bytes · read-only`;
    } catch (err) {
      $('#codeView', el).innerHTML = `<span class="cm">// ${esc(err.message)}</span>`;
      $('#codeMeta', el).textContent = 'read-only view';
    }
  };
  const loadTree = async () => {
    const box = $('#tree', el);
    try {
      const t = await ctx.api.get('/api/workspace/tree');
      const files = t.items.filter((i) => !i.dir);
      $('#treeCount', el).textContent = `${files.length} file${files.length === 1 ? '' : 's'}`;
      box.innerHTML = t.items.length ? t.items.map((i) => i.dir
        ? `<div class="f" style="padding-left:${8 + i.depth * 12}px;cursor:default;color:var(--dim)">${icon('folder', 11)} ${esc(i.path.split(/[\\/]/).pop())}/</div>`
        : `<div class="f ${i.path === currentFile ? 'on' : ''}" data-file="${esc(i.path)}" style="padding-left:${8 + i.depth * 12}px" title="${esc(i.path)} · ${i.size} bytes">${icon('file', 11)} ${esc(i.path.split(/[\\/]/).pop())}</div>`).join('')
        : '<div class="mono-sm">the workspace is empty · dispatch a task in Station or use the terminal</div>';
      $$('#tree [data-file]', el).forEach((f) => f.onclick = () => openFile(f.dataset.file));
    } catch (err) {
      box.innerHTML = `<div class="mono-sm re">${esc(err.message)}</div>`;
    }
  };
  $('#treeRefresh', el).onclick = loadTree;

  /* ---------------------------------------------------------- hand-off */
  const loadHandoff = async () => {
    const list = $('#hoList', el);
    if (!list) return;
    let tasks = [], approvals = [];
    try { tasks = (await ctx.api.get('/api/tasks')).tasks || []; } catch {}
    try { approvals = (await ctx.api.get('/api/governance')).approvals || []; } catch {}
    const waiting = tasks.filter((t) => ['done', 'unfinished', 'failed', 'stopped'].includes(t.status) && !t.accepted);
    const n = waiting.length + approvals.length;
    const pill = $('#hoPill', el);
    if (pill) { pill.textContent = `${n} WAITING`; pill.className = `pill ${n ? 'yellow' : 'green'}`; }
    const tab = $('#wbWaitTab', el);
    if (tab) tab.textContent = n ? `· ${n}` : '';
    const rows = [
      ...approvals.map((a) => `<div class="handoff-row" data-ap="${esc(a.id)}"><span class="ri" style="--rc:var(--yellow);width:30px;height:30px;border-radius:8px;display:grid;place-items:center">${esc(GLYPH(a.actor))}</span><div style="flex:1;min-width:0"><div class="pname" style="font-family:var(--mono);font-size:10px">${esc(a.actor)} → owner · ${esc(a.tool)}${a.risk ? ` · <span class="red">${esc(a.risk)}</span>` : ''}</div><div class="mono-sm" style="font-size:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.detail)} · ${esc(relTime(a.at))}</div></div><span class="pill yellow">ASKS</span><button class="btn sm cyan" data-approve="1">APPROVE</button><button class="btn sm ghost" data-approve="0">DENY</button></div>`),
      ...waiting.map((t) => {
        const col = t.status === 'done' ? 'green' : t.status === 'failed' ? 'red' : 'yellow';
        const who = t.pod || t.bay || 'local';
        return `<div class="handoff-row" data-task="${esc(t.id)}"><span class="ri" style="--rc:var(--cyan);width:30px;height:30px;border-radius:8px;display:grid;place-items:center">${esc(GLYPH(who))}</span><div style="flex:1;min-width:0"><div class="pname" style="font-family:var(--mono);font-size:10px">${esc(who)} → owner · ${esc(t.mode || 'supervised')}</div><div class="mono-sm" style="font-size:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.text.slice(0, 120))} · ${t.toolCalls || 0} tool calls · ${esc(relTime(t.finishedAt || t.createdAt))}</div></div><span class="pill ${col}">${esc(t.status.toUpperCase())}</span><button class="btn sm ghost" data-view>VIEW</button><button class="btn sm cyan" data-accept>ACCEPT</button></div>`;
      })
    ];
    list.innerHTML = rows.join('') || '<div class="empty" style="padding:24px">Nothing waiting. Finished crew tasks and approval requests land here.</div>';
    $$('[data-ap]', list).forEach((row) => $$('[data-approve]', row).forEach((b) => b.onclick = async () => {
      const ok = b.dataset.approve === '1';
      try {
        await ctx.api.post(`/api/approvals/${row.dataset.ap}`, { ok });
        toast(ok ? 'approved · the agent continues' : 'denied · the agent is told', { title: 'HAND-OFF' });
      } catch (err) { toast(err.message, { title: 'HAND-OFF', err: true }); }
      loadHandoff();
    }));
    $$('[data-task]', list).forEach((row) => {
      const t = waiting.find((x) => x.id === row.dataset.task);
      $('[data-view]', row).onclick = () => modal(`
        <div class="kicker">// HAND-OFF · ${esc(t.status.toUpperCase())} · ${esc(t.id)}</div>
        <h2 style="margin-top:4px">${esc(t.text.slice(0, 90))}</h2>
        <p>${esc(t.bay || 'local')} · ${esc(t.mode || 'supervised')} · ${t.toolCalls || 0} tool calls${t.error ? ` · <span class="red">${esc(t.error)}</span>` : ''}</p>
        ${(t.steps || []).map((s) => `<div class="mono-sm" style="margin-top:10px;color:var(--pink)">// ${esc(s.who)}</div><div class="md" style="font-size:12px">${renderMarkdown(s.text)}</div>`).join('')}
        <div class="mono-sm" style="margin-top:10px;color:var(--pink)">// RESULT</div>
        <div class="md" style="font-size:12px;max-height:340px;overflow:auto">${renderMarkdown(t.output || '(no output)')}</div>
        <div class="m-actions"><button class="btn ghost" data-close>CLOSE</button><button class="btn cyan" id="hoAccept">${icon('check', 12)} ACCEPT</button></div>`, {
        onMount(card, close) {
          $('[data-close]', card).onclick = close;
          $('#hoAccept', card).onclick = () => { close(); $('[data-accept]', row).click(); };
        }
      });
      $('[data-accept]', row).onclick = async () => {
        try {
          await ctx.api.post(`/api/tasks/${t.id}/accept`);
          toast('accepted', { title: 'HAND-OFF' });
        } catch (err) { toast(err.message, { title: 'HAND-OFF', err: true }); }
        loadHandoff();
      };
    });
  };
  // keep the waiting count fresh while the view is open
  ctx.state.cleanup.push(every(5000, loadHandoff));

  /* ----------------------------------------------------------- header */
  $('#wbCopy', el).onclick = async () => {
    try {
      const w = await ctx.api.get('/api/workspace');
      toast((await copy(w.path)) ? `copied · ${w.path}` : 'clipboard unavailable', { title: 'WORKBENCH' });
    } catch (err) { toast(err.message, { title: 'WORKBENCH', err: true }); }
  };
  $('#wbOpen', el).onclick = async () => {
    try {
      const r = await ctx.api.post('/api/workspace/open', { which: 'workspace' });
      toast(`opened · ${r.path}`, { title: 'WORKBENCH' });
    } catch (err) { toast(err.message, { title: 'WORKBENCH', err: true }); }
  };

  /* ---------------------------------------- opened from Artifacts → OPEN */
  if (st.openFile) {
    const f = st.openFile;
    st.openFile = null;
    showTab('code');
    openFile(f);
  } else {
    input.focus();
  }
}
