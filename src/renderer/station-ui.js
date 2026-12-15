// Station (left rail): a pixel space station where every model has a bay and every sub-agent a pod, so you can watch the
// crew work. It is driven only by real events: a lit desk is a live run (the activity list), the gear lights when that
// agent really uses the tool (turn "tool" events), and the memory core pulses on real memory activity. Nothing is
// scripted. Drawn on one small canvas scaled up with crisp pixels; the loop runs only while the Station is open.
(() => {
  const W = 320, H = 180;                                   // the station's own pixel grid
  const BAYS = [
    { id: 'claude', name: 'CLAUDE', color: '#f2b04a', suit: '#c98a2a' },
    { id: 'gemini', name: 'GEMINI', color: '#4fd2ff', suit: '#2a95c4' },
    { id: 'chatgpt', name: 'CHATGPT', color: '#5be39a', suit: '#2fa86a' },
    { id: 'grok', name: 'GROK', color: '#b49cff', suit: '#7d62d8' },
    { id: 'local', name: 'LOCAL', color: '#ff5c9a', suit: '#c4336d' },
  ];
  const PODS = 6;                                           // sub-agent pods on the lower deck
  const GEAR = (name) => /^(web_search|fetch_url|browse|web)/.test(name) ? 'dish'
    : /^(read_file|write_file|edit_file|list_dir|search_files|delete_file|move_file|copy_file)/.test(name) ? 'files'
    : /^(run_command|job|execute|shell|powershell)/.test(name) ? 'bench'
    : /memory|recall|remember/.test(name) ? 'core' : 'other';
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  // ---------- live state (kept up to date even while the Station is closed) ----------
  const crew = Object.fromEntries(BAYS.map((b) => [b.id, { working: false, label: '', since: 0, gear: {}, tool: '', toolAt: 0 }]));
  const pods = [];                                          // [{ name, working, label, since, gear, tool, toolAt, seen }]
  const entryModel = new Map();                             // turn entry id -> model
  const log = [];                                           // [{ at, who, color, text, kind }]
  let coreAt = 0, toolsSeen = 0, commsAt = 0, schedAt = 0, schedRunning = 0, rosterReady = false;
  const say = (who, color, text, kind = '') => { log.unshift({ at: Date.now(), who, color, text, kind }); if (log.length > 120) log.length = 120; logDirty = true; };
  let logDirty = true;

  // The crew roster: agents the model (or you) created with create_agent keep their own pod for good; one-off helpers
  // (spawn_agent) borrow a free pod while they work.
  let roster = [];                                          // [{ name, role, runs, tools }] from the brain's agent store
  const rosterNames = () => new Set(roster.map((a) => a.name));
  const podFor = (name) => {
    let p = pods.find((x) => x.name === name);
    if (!p) {
      const keep = rosterNames();
      if (pods.length >= 40) { const old = pods.filter((x) => !x.working && !keep.has(x.name)).sort((a, b) => a.seen - b.seen)[0]; if (old) pods.splice(pods.indexOf(old), 1); }
      p = { name, working: false, label: '', since: 0, gear: {}, tool: '', toolAt: 0, seen: Date.now() };
      pods.push(p);
    }
    p.seen = Date.now();
    return p;
  };
  /** The pods on screen: working agents first, then the saved crew, then helpers seen in the last minute. */
  function shownPods() {
    const keep = rosterNames(), now = Date.now();
    for (const a of roster) podFor(a.name).saved = true;
    const list = pods.filter((p) => p.working || keep.has(p.name) || now - p.seen < 60000);
    list.sort((a, b) => (b.working - a.working) || ((keep.has(b.name) ? 1 : 0) - (keep.has(a.name) ? 1 : 0)));
    return list;
  }
  async function loadRoster() { try { roster = (await api.brain.agents()) || []; } catch { roster = []; } if (dlg?.open && !q('[data-pane=roster]').hidden) renderRoster(); }

  function onActivity(list) {
    const now = Date.now();
    const busy = Object.fromEntries(BAYS.map((b) => [b.id, null]));
    const agentsNow = new Map();
    for (const a of list || []) {
      const m = /^Agent (.+?) is working/i.exec(a.label || '');
      if (m) { agentsNow.set(m[1], a); continue; }
      if (busy[a.model] === null) busy[a.model] = a;
    }
    for (const b of BAYS) {
      const c = crew[b.id], a = busy[b.id];
      if (a && !c.working) { c.since = a.startedAt || now; say(b.name, b.color, String(a.label || 'working'), 'start'); }
      if (!a && c.working) say(b.name, b.color, `run ended (${Math.max(1, Math.round((now - c.since) / 1000))} s)`, 'end');
      c.working = !!a; c.label = a ? String(a.label || '') : '';
    }
    for (const [name, a] of agentsNow) { const p = podFor(name); if (p && !p.working) { p.since = a.startedAt || now; say(`AGENT ${name.toUpperCase()}`, '#ffd166', 'started', 'start'); } if (p) { p.working = true; p.label = String(a.label || ''); } }
    for (const p of pods) if (p.working && !agentsNow.has(p.name)) { p.working = false; say(`AGENT ${p.name.toUpperCase()}`, '#ffd166', `finished (${Math.max(1, Math.round((now - p.since) / 1000))} s)`, 'end'); }
    wake();
  }

  function onTool(ev) {
    const t = ev.tool || {};
    if (!t.name) return;
    const g = GEAR(String(t.name));
    const target = t.agent ? podFor(String(t.agent)) : crew[entryModel.get(ev.entryId) || 'local'];
    if (!target) return;
    target.gear[g] = Date.now(); target.tool = String(t.name); target.toolAt = Date.now();
    if (g === 'core') coreAt = Date.now();
    if (t.status === 'running') {
      toolsSeen++;
      const bay = t.agent ? null : BAYS.find((b) => crew[b.id] === target);
      say(t.agent ? `AGENT ${String(t.agent).toUpperCase()}` : bay?.name || 'LOCAL', t.agent ? '#ffd166' : bay?.color || '#ff5c9a', `▸ ${t.name}`, 'tool');
    } else if (t.status === 'error' || t.status === 'denied') {
      say(t.agent ? `AGENT ${String(t.agent).toUpperCase()}` : 'LOCAL', '#ff4d6d', `✕ ${t.name} ${t.status}`, 'err');
    }
    wake();
  }

  const feed = (ev) => {
    if (!ev) return;
    if (ev.type === 'activity') return onActivity(ev.list);
    if (ev.type === 'entry-start' && ev.entry?.id) { entryModel.set(ev.entry.id, ev.entry.model || ev.entry.who || 'local'); if (entryModel.size > 500) entryModel.delete(entryModel.keys().next().value); return; }
    if (ev.type === 'tool') return onTool(ev);
    if (ev.type === 'governance-changed') { if (dlg?.open) loadGear(); return; }
    if (ev.type === 'agents-changed') {
      const before = rosterNames();
      loadRoster().then(() => {
        if (rosterReady) { for (const a of roster) if (!before.has(a.name)) say('CREW', '#ffd166', `recruited ${a.name}${a.role ? `: ${a.role}` : ''}`, 'start'); for (const n of before) if (!rosterNames().has(n)) say('CREW', '#ffd166', `${n} left the crew`, 'end'); }
        rosterReady = true; wake();
      });
      return;
    }
    if (ev.type === 'channel-event') {
      commsAt = Date.now();
      const who = String(ev.kind || 'channel').toUpperCase();
      if (ev.what === 'in') say(who, '#00f0ff', `◂ ${ev.name || ev.user}: ${ev.text || ''}`, 'chan');
      else if (ev.what === 'out') say(who, '#00f0ff', '▸ reply sent', 'chan');
      else if (ev.what === 'ignored') say(who, '#ff9f1c', `ignored a message from ID ${ev.user}${ev.name ? ` (${ev.name})` : ''}: not on the allow-list`, 'err');
      else if (ev.what === 'error') say(who, '#ff4d6d', String(ev.text || 'error'), 'err');
      // Refresh the forms only when you are not typing in them (an error every few seconds must not wipe a half-typed ID).
      wake(); if (dlg?.open && !q('[data-pane=chan]').hidden && !q('#stChanList').contains(document.activeElement)) loadChannels();
      return;
    }
    if (ev.type === 'schedule-event') {
      if (ev.what === 'start') { schedAt = Date.now(); schedRunning++; say('SCHEDULE', '#fcee0a', `${ev.name}: started`, 'sched'); }
      if (ev.what === 'end') { schedRunning = Math.max(0, schedRunning - 1); say('SCHEDULE', ev.status === 'error' ? '#ff4d6d' : '#fcee0a', `${ev.name}: ${ev.status || 'finished'}`, ev.status === 'error' ? 'err' : 'sched'); }
      wake(); if (dlg?.open && !q('[data-pane=sched]').hidden) loadSchedules();
      return;
    }
    if (ev.type === 'memory-activity') { coreAt = Date.now(); if (ev.event?.type && ['crossed', 'kept', 'merged', 'saved'].includes(ev.event.type)) say('CORE', '#00f0ff', `memory ${ev.event.type}`, 'mem'); wake(); }
  };
  api.onTurnEvent(feed);
  window.stationFeed = feed;   // the same handler, for the Station's tests and previews

  // ---------- window ----------
  const dlg = document.createElement('dialog');
  dlg.className = 'modal brain-modal galaxy-modal st-modal';
  dlg.id = 'stationDlg';
  dlg.innerHTML = `
    <div class="brain-wrap gx-wrap">
      <header class="brain-head">
        <h2>Station</h2>
        <p class="brain-sub">Your crew at work. Every bay is a model and every pod a sub-agent. <b>A lit desk is a live run</b>; the dish, cabinet and workbench light when that agent really uses the web, files or commands. Nothing here is scripted.</p>
        <button class="icon-btn brain-close" id="closeStation" title="Close">×</button>
      </header>
      <div class="st-body">
        <div class="st-view"><canvas id="stCanvas" width="${W}" height="${H}" aria-label="The station: each model's bay and the sub-agent pods"></canvas>
          <div class="st-hud"><span id="stLive">0 LIVE RUNS</span><span id="stTools">0 TOOL CALLS</span><span id="stClock"></span></div></div>
        <aside class="st-side">
          <div class="st-tabs" role="tablist"><button type="button" role="tab" class="st-tab on" data-tab="crew" aria-selected="true">Crew</button><button type="button" role="tab" class="st-tab" data-tab="roster" aria-selected="false">Roster</button><button type="button" role="tab" class="st-tab" data-tab="sched" aria-selected="false">Schedules</button><button type="button" role="tab" class="st-tab" data-tab="chan" aria-selected="false">Channels</button></div>
          <section class="st-pane" data-pane="crew">
            <h3>Comms</h3>
            <form class="st-comms" id="stComms"><input id="stTask" placeholder="Task for the crew…" autocomplete="off" aria-label="Task for the crew" /><button type="submit">Send</button></form>
            <p class="st-to" id="stTo"></p>
            <h3>Gear</h3>
            <div class="st-gear" id="stGear"></div>
            <p class="st-to" id="stBudget"></p>
            <h3>Harness log</h3>
            <ol class="st-log" id="stLog" aria-live="polite"></ol>
            <p class="st-legend"><i class="st-k st-k-desk"></i>lit desk = live run <i class="st-k st-k-dish"></i>web <i class="st-k st-k-files"></i>files <i class="st-k st-k-bench"></i>commands <i class="st-k st-k-core"></i>memory</p>
          </section>
          <section class="st-pane" data-pane="roster" hidden>
            <p class="st-to">Your crew: reusable specialists. Your local model recruits them when it delegates (create_agent), and Claude, Gemini, ChatGPT and Grok can recruit them too (duetctl agent create). Each agent runs on an engine: the local model with Duet's tools, or a cloud model through your subscription with its own tools. Each one keeps its own pod.</p>
            <ol class="st-list" id="stRoster"></ol>
            <h3>Recruit</h3>
            <form class="st-form" id="stRecruit">
              <input id="rcName" placeholder="Name (e.g. tester)" maxlength="60" required aria-label="Agent name" />
              <input id="rcRole" placeholder="Role: one line (e.g. Writes and runs tests, reports failures)" maxlength="200" aria-label="Role" />
              <textarea id="rcInstr" rows="3" placeholder="How it works: approach, standards, report format" required aria-label="Instructions"></textarea>
              <div class="st-row"><label class="st-lab">Runs on <select id="rcEngine" aria-label="Engine"></select></label></div>
              <div class="st-row st-models" id="rcTools" aria-label="Tools it may use (local engine)"></div>
              <div class="st-row"><button type="submit" class="st-go">Recruit</button><span class="st-to" id="rcMsg"></span></div>
            </form>
            <h3>Team run</h3>
            <form class="st-form" id="stTeam">
              <div class="st-row"><label class="st-lab">Pattern <select id="tmPattern" aria-label="Team pattern">
                <option value="parallel">Parallel: all at once, then merged</option>
                <option value="pipeline">Pipeline: each builds on the last</option>
                <option value="debate">Debate: critique each other, a judge decides</option>
                <option value="supervisor">Supervisor: a lead splits and checks the work</option></select></label></div>
              <div class="st-row st-models" id="tmMembers" aria-label="Team members"></div>
              <div class="st-row"><label class="st-lab">Judge / lead <select id="tmJudge" aria-label="Judge or lead"></select></label></div>
              <textarea id="tmTask" rows="3" placeholder="The task for the team" required aria-label="Team task"></textarea>
              <div class="st-row"><button type="submit" class="st-go" id="tmGo">Run team</button><span class="st-to" id="tmMsg"></span></div>
              <pre class="st-out" id="tmOut" hidden></pre>
            </form>
          </section>
          <section class="st-pane" data-pane="sched" hidden>
            <h3>New schedule</h3>
            <form class="st-form" id="stSchedForm">
              <input id="ssName" placeholder="Name (e.g. Morning briefing)" maxlength="80" aria-label="Schedule name" />
              <textarea id="ssPrompt" rows="3" placeholder="Task, e.g. Check my project folder for failing tests and fix them" aria-label="Task" required></textarea>
              <div class="st-row"><select id="ssKind" aria-label="How often"><option value="daily">At a time</option><option value="every">Every…</option></select>
                <input id="ssTime" type="time" value="09:00" aria-label="Time" /><input id="ssEvery" type="number" min="5" step="5" value="60" aria-label="Minutes" hidden /><span id="ssEveryU" hidden>min</span></div>
              <div class="st-days" id="ssDays" aria-label="Days">${['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => `<label><input type="checkbox" value="${i}" checked />${d}</label>`).join('')}</div>
              <div class="st-row st-models" id="ssModels" aria-label="Who works on it"></div>
              <div class="st-row"><label class="st-lab">Post the result to <select id="ssSend"><option value="">only Duet</option><option value="telegram">Telegram</option><option value="discord">Discord</option><option value="slack">Slack</option></select></label></div>
              <div class="st-row"><button type="submit" class="st-go">Add schedule</button><span class="st-to" id="ssMsg"></span></div>
            </form>
            <h3>Scheduled</h3>
            <ol class="st-list" id="stSchedList"></ol>
            <p class="st-to">Scheduled tasks run unattended: anything risky waits for an owner in Galaxy instead of running. The local model must be on (Power) for a schedule that uses it.</p>
          </section>
          <section class="st-pane" data-pane="chan" hidden>
            <p class="st-to">Message your crew from your phone. Duet asks the platform for new messages (no port is opened), answers only the people you allow, and keeps each bot token encrypted on this PC.</p>
            <div id="stChanList"></div>
            <h3>Options</h3>
            <div class="st-row st-models" id="chModels" aria-label="Who answers channel tasks"></div>
            <div class="st-row"><label class="st-lab">Send Duet's notifications to <select id="chNotify"><option value="">nowhere</option><option value="telegram">Telegram</option><option value="discord">Discord</option><option value="slack">Slack</option></select></label></div>
          </section>
        </aside>
      </div>
    </div>`;
  document.body.appendChild(dlg);
  // ---------- gear = real capability (governance holds) and comms (a real message) ----------
  // Each piece of gear stands for one kind of action. Powered: every agent may use it. Switched off: a governance hold,
  // so every agent is refused that kind of action until an owner switches it back on (Galaxy shows the same holds).
  const GEAR_KINDS = [
    { kind: 'network', gear: 'dish', name: 'Signal dish', what: 'web search and pages' },
    { kind: 'write', gear: 'files', name: 'File cabinet', what: 'writing and editing files' },
    { kind: 'exec', gear: 'bench', name: 'Workbench', what: 'running commands' },
    { kind: 'agents', gear: 'pods', name: 'Crew pods', what: 'starting sub-agents' },
  ];
  let held = new Set(), govOk = false;
  const actor = () => localStorage.getItem('duetActor') || 'creator-a';
  async function loadGear() {
    try { const gov = await api.governance.status(); held = new Set(Object.keys(gov?.holds || {}).filter((k) => (gov.holds[k] || []).length)); govOk = true; } catch { govOk = false; }
    renderGear();
  }
  function renderGear() {
    const box = dlg.querySelector('#stGear');
    if (!govOk) { box.innerHTML = '<p class="st-to">Governance is not available.</p>'; return; }
    box.innerHTML = GEAR_KINDS.map((k) => `<button type="button" class="st-g ${held.has(k.kind) ? 'off' : 'on'}" data-kind="${k.kind}" aria-pressed="${!held.has(k.kind)}" title="${held.has(k.kind) ? 'Switched off (on hold): no agent may' : 'Powered: every agent may'} use ${escH(k.what)}. Click to ${held.has(k.kind) ? 'power it on' : 'switch it off'}."><i></i>${escH(k.name)}<small>${held.has(k.kind) ? 'OFFLINE' : 'ONLINE'}</small></button>`).join('');
  }
  dlg.querySelector('#stGear').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-kind]'); if (!b) return;
    const kind = b.dataset.kind, k = GEAR_KINDS.find((x) => x.kind === kind);
    b.disabled = true;
    try {
      if (held.has(kind)) { const done = await api.governance.release(actor(), kind); if (!done && typeof toast === 'function') toast('Your agreement is recorded; the owner who placed the hold lifts it.'); }
      else await api.governance.hold(actor(), kind, `Switched off in the Station (${k.name})`);
      say('GEAR', '#00f0ff', `${k.name} ${held.has(kind) ? 'power on requested' : 'switched off'}`, 'gear');
    } catch (err) { say('GEAR', '#ff4d6d', `${k.name}: ${err.message || err}`, 'err'); }
    await loadGear(); hud();
  });
  const NAMES_ = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'Local' };
  function renderTo() {
    const parts = (typeof state !== 'undefined' && Array.isArray(state.participants)) ? state.participants.filter((m) => m !== 'local' || state.localReady) : [];
    dlg.querySelector('#stTo').textContent = parts.length ? `Goes to: ${parts.map((m) => NAMES_[m] || m).join(', ')} (the lit keys under the message box)` : 'Light a model key under the message box first.';
  }
  dlg.querySelector('#stComms').addEventListener('submit', (e) => {
    e.preventDefault();
    const box = dlg.querySelector('#stTask'), task = box.value.trim(), input = document.getElementById('input'), send = document.getElementById('send');
    if (!task || !input || !send) return;
    input.value = task; input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();   // the normal send: the same chat, keys, tools and approvals as typing it yourself
    box.value = '';
    say('COMMS', '#00f0ff', `task sent: ${task.slice(0, 80)}`, 'comms');
    hud();
  });

  // ---------- tabs ----------
  const q = (s) => dlg.querySelector(s);
  dlg.querySelector('.st-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]'); if (!b) return;
    dlg.querySelectorAll('.st-tab').forEach((t) => { const on = t === b; t.classList.toggle('on', on); t.setAttribute('aria-selected', String(on)); });
    dlg.querySelectorAll('.st-pane').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    if (b.dataset.tab === 'sched') loadSchedules();
    if (b.dataset.tab === 'roster') loadRoster().then(renderRoster);
    if (b.dataset.tab === 'chan') loadChannels();
  });
  const MODEL_IDS = ['local', 'claude', 'gemini', 'chatgpt', 'grok'];
  const enabledModels = () => { const on = (typeof state !== 'undefined' && state.settings?.enabledModels) || MODEL_IDS; return MODEL_IDS.filter((m) => on.includes(m)); };
  const modelBoxes = (el, picked, name) => { el.innerHTML = enabledModels().map((m) => `<label class="st-chip"><input type="checkbox" name="${name}" value="${m}" ${picked.includes(m) ? 'checked' : ''} />${escH(NAMES_[m] || m)}</label>`).join(''); };
  const picked = (el) => [...el.querySelectorAll('input:checked')].map((i) => i.value);
  const ago = (t) => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString(); };
  const at = (t) => (t ? new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

  // ---------- roster: the saved crew ----------
  const AGENT_TOOLS = [['run_command', 'Commands'], ['read_file', 'Read files'], ['write_file', 'Write files'], ['edit_file', 'Edit files'], ['list_dir', 'Folders'], ['web_search', 'Web search'], ['fetch_url', 'Web pages']];
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  // Run state lives here, not in the DOM: a roster redraw (any agents-changed event) keeps a running agent's Stop
  // button, its report and a half-typed task.
  const runs = {};   // name -> { busy, text, runId }
  const drafts = {}; // name -> task being typed
  let teamRunId = null;
  const newRunId = () => `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const engineOf = (a) => (MODEL_IDS.includes(a?.engine) ? a.engine : 'local');
  const engineName = (m) => (m === 'local' ? 'Local model' : NAMES_[m] || m);
  function renderRoster() {
    if (!q('#rcTools').children.length) q('#rcTools').innerHTML = AGENT_TOOLS.map(([v, l]) => `<label class="st-chip"><input type="checkbox" value="${v}" checked />${l}</label>`).join('');
    const eng = q('#rcEngine'), keep = eng.value || 'local';
    eng.innerHTML = enabledModels().map((m) => `<option value="${m}">${escH(engineName(m))}${m === 'local' ? ' (Duet\'s tools)' : ' (its own tools, your subscription)'}</option>`).join('');
    eng.value = enabledModels().includes(keep) ? keep : 'local';
    q('#rcTools').hidden = eng.value !== 'local';
    const live = new Set(pods.filter((p) => p.working).map((p) => p.name));
    q('#stRoster').innerHTML = roster.length ? roster.map((a) => `<li class="st-item">
      <div class="st-item-h"><b>${escH(a.name)}</b><span class="st-badge eng-${engineOf(a)}">${escH(engineName(engineOf(a)).toUpperCase())}</span><span class="st-badge ${live.has(a.name) ? 'live' : ''}">${live.has(a.name) ? 'WORKING' : `${Number(a.runs) || 0} RUN${Number(a.runs) === 1 ? '' : 'S'}`}</span></div>
      ${a.role ? `<p>${escH(a.role)}</p>` : ''}
      <p class="st-to">${engineOf(a) === 'local' ? escH((a.tools || []).join(', ')) : 'Uses its own app\'s tools'}${a.createdBy && a.createdBy !== 'local' ? ` · made by ${escH(a.createdBy === 'user' ? 'you' : NAMES_[a.createdBy] || a.createdBy)}` : ''}</p>
      <div class="st-row"><input class="st-runtask" data-n="${escH(a.name)}" placeholder="Task for ${escH(a.name)}…" aria-label="Task for ${escH(a.name)}" value="${escH(drafts[a.name] || '')}" ${runs[a.name]?.busy ? 'disabled' : ''} />${runs[a.name]?.busy ? `<button type="button" data-r="stop" data-n="${escH(a.name)}">Stop</button>` : `<button type="button" data-r="run" data-n="${escH(a.name)}">Run</button>`}</div>
      <pre class="st-out" data-out="${escH(a.name)}" ${runs[a.name]?.text ? '' : 'hidden'}>${escH(runs[a.name]?.text || '')}</pre>
      <div class="st-row"><button type="button" data-r="edit" data-n="${escH(a.name)}">Edit</button><button type="button" class="ghost-link" data-r="del" data-n="${escH(a.name)}">Dismiss</button></div></li>`).join('')
      : '<li class="st-empty">No crew yet. Ask your local model to build something big, and it recruits specialists as it delegates. Or recruit one below.</li>';
    renderTeam();
  }
  q('#rcEngine').addEventListener('change', () => { q('#rcTools').hidden = q('#rcEngine').value !== 'local'; });
  q('#stRoster').addEventListener('input', (e) => { const t = e.target.closest('.st-runtask'); if (t) drafts[t.dataset.n] = t.value; });
  q('#stRoster').addEventListener('keydown', (e) => { const t = e.target.closest('.st-runtask'); if (t && e.key === 'Enter') { e.preventDefault(); q(`[data-r="run"][data-n="${CSS.escape(t.dataset.n)}"]`)?.click(); } });
  // Team run: saved agents plus a plain helper on each engine that is switched on.
  function renderTeam() {
    const was = new Set(picked(q('#tmMembers')));
    const opts = [...roster.map((a) => [a.name, `${a.name} (${engineName(engineOf(a))})`]), ...enabledModels().map((m) => [m, `${engineName(m)} helper`])];
    q('#tmMembers').innerHTML = opts.map(([v, l]) => `<label class="st-chip"><input type="checkbox" value="${escH(v)}" ${was.has(v) ? 'checked' : ''} />${escH(l)}</label>`).join('');
    const j = q('#tmJudge'), jv = j.value;
    j.innerHTML = '<option value="">First member</option>' + opts.map(([v, l]) => `<option value="${escH(v)}">${escH(l)}</option>`).join('');
    j.value = opts.some(([v]) => v === jv) ? jv : '';
  }
  q('#stTeam').addEventListener('submit', async (e) => {
    e.preventDefault();
    // While a team runs, the button stops it.
    if (teamRunId) { await api.brain.stopRun(teamRunId); return; }
    const members = picked(q('#tmMembers')), task = q('#tmTask').value.trim();
    if (!members.length || !task) { q('#tmMsg').textContent = 'Tick at least one member and give a task.'; return; }
    teamRunId = newRunId();
    q('#tmGo').textContent = 'Stop team'; q('#tmMsg').textContent = `Running a ${q('#tmPattern').value} team of ${members.length}…`;
    say('CREW', '#00f0ff', `team (${q('#tmPattern').value}): ${members.join(', ')}`, 'comms');
    try {
      const r = await api.brain.runTeam({ pattern: q('#tmPattern').value, members, task, judge: q('#tmJudge').value || null, runId: teamRunId });
      const fails = r.steps.filter((s) => s.error);
      q('#tmMsg').textContent = `Done: ${r.steps.length - fails.length} of ${r.steps.length} steps worked.`;
      q('#tmOut').hidden = false; q('#tmOut').textContent = r.final + (fails.length ? `\n\nFailed: ${fails.map((s) => `${s.member} (${s.phase}): ${s.error}`).join('\n')}` : '');
    } catch (err) { q('#tmMsg').textContent = errText(err); }
    finally { teamRunId = null; q('#tmGo').textContent = 'Run team'; }
    await loadRoster(); renderRoster();
  });
  q('#stRecruit').addEventListener('submit', async (e) => {
    e.preventDefault();
    const engine = q('#rcEngine').value || 'local';
    // No tools ticked is not "all tools": say so instead (an empty list would give the agent every tool).
    if (engine === 'local' && !picked(q('#rcTools')).length) { q('#rcMsg').textContent = 'Tick at least one tool it may use.'; return; }
    try {
      const a = await api.brain.saveAgent({ name: q('#rcName').value, role: q('#rcRole').value, instructions: q('#rcInstr').value, tools: engine === 'local' ? picked(q('#rcTools')) : undefined, engine });
      q('#rcMsg').textContent = `${a.name} joined the crew.`;
      q('#rcName').value = ''; q('#rcRole').value = ''; q('#rcInstr').value = '';
    } catch (err) { q('#rcMsg').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
    await loadRoster(); renderRoster();
  });
  q('#stRoster').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-r]'); if (!b) return;
    const a = roster.find((x) => x.name === b.dataset.n); if (!a) return;
    if (b.dataset.r === 'stop') { if (runs[a.name]?.runId) await api.brain.stopRun(runs[a.name].runId); return; }
    if (b.dataset.r === 'run') {
      const box = q(`.st-runtask[data-n="${CSS.escape(a.name)}"]`);
      const task = box?.value.trim();
      if (!task) { box?.focus(); return; }
      if (runs[a.name]?.busy) return; // no second run of the same agent from here
      const runId = newRunId();
      runs[a.name] = { busy: true, runId, text: `${a.name} is working on ${engineName(engineOf(a))}…` };
      delete drafts[a.name];
      renderRoster();
      say('CREW', '#00f0ff', `${a.name}: ${task.slice(0, 80)}`, 'comms');
      try { runs[a.name].text = await api.brain.runAgent(a.name, task, runId); } catch (err) { runs[a.name].text = errText(err); }
      runs[a.name].busy = false;
      renderRoster();
      return;
    }
    if (b.dataset.r === 'del') { await api.brain.deleteAgent(a.name); }
    if (b.dataset.r === 'edit') { q('#rcName').value = a.name; q('#rcRole').value = a.role || ''; q('#rcInstr').value = a.instructions || ''; q('#rcEngine').value = enabledModels().includes(engineOf(a)) ? engineOf(a) : 'local'; q('#rcTools').hidden = q('#rcEngine').value !== 'local'; q('#rcTools').querySelectorAll('input').forEach((i) => { i.checked = (a.tools || []).includes(i.value); }); q('#rcName').focus(); }
    await loadRoster(); renderRoster();
  });

  // ---------- schedules ----------
  let schedList = [], schedEditing = null;
  q('#ssKind').addEventListener('change', () => { const ev = q('#ssKind').value === 'every'; q('#ssTime').hidden = ev; q('#ssDays').hidden = ev; q('#ssEvery').hidden = !ev; q('#ssEveryU').hidden = !ev; });
  async function loadSchedules() {
    try { schedList = await api.schedules.list(); } catch (e) { schedList = []; q('#ssMsg').textContent = e.message; }
    if (!q('#ssModels').children.length) modelBoxes(q('#ssModels'), ['local'], 'ssm');
    q('#stSchedList').innerHTML = schedList.length ? schedList.map((s) => `<li class="st-item ${s.enabled ? '' : 'off'}">
      <div class="st-item-h"><b>${escH(s.name)}</b><span class="st-badge ${s.running ? 'live' : s.lastStatus === 'error' ? 'bad' : ''}">${s.running ? 'RUNNING' : s.enabled ? escH(s.whenText) : 'PAUSED'}</span></div>
      <p>${escH(s.prompt.slice(0, 140))}</p>
      <p class="st-to">${escH(s.models.map((m) => NAMES_[m] || m).join(' + '))}${s.sendTo ? ` → ${escH(s.sendTo)}` : ''} · next ${escH(s.enabled ? at(s.nextRun) : 'paused')} · last ${escH(ago(s.lastRun))}${s.lastStatus ? ` (${escH(s.lastStatus)})` : ''}</p>
      ${s.lastText ? `<details><summary>Last result</summary><pre>${escH(s.lastText)}</pre></details>` : ''}
      <div class="st-row"><button type="button" data-s="run" data-id="${escH(s.id)}" ${s.running ? 'disabled' : ''}>Run now</button><button type="button" data-s="${s.enabled ? 'pause' : 'resume'}" data-id="${escH(s.id)}">${s.enabled ? 'Pause' : 'Resume'}</button><button type="button" data-s="edit" data-id="${escH(s.id)}">Edit</button><button type="button" class="ghost-link" data-s="del" data-id="${escH(s.id)}">Delete</button></div></li>`).join('')
      : '<li class="st-empty">No schedules yet. Add one above: the crew runs it by itself.</li>';
  }
  q('#stSchedForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = q('#ssKind').value;
    const s = { id: schedEditing, name: q('#ssName').value, prompt: q('#ssPrompt').value, models: picked(q('#ssModels')), sendTo: q('#ssSend').value,
      when: kind === 'every' ? { kind, minutes: Number(q('#ssEvery').value) } : { kind, time: q('#ssTime').value, days: picked(q('#ssDays')).map(Number) } };
    try { await api.schedules.save(s); q('#ssMsg').textContent = schedEditing ? 'Saved.' : 'Added.'; schedEditing = null; q('#stSchedForm').querySelector('.st-go').textContent = 'Add schedule'; q('#ssName').value = ''; q('#ssPrompt').value = ''; }
    catch (err) { q('#ssMsg').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
    loadSchedules();
  });
  q('#stSchedList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-s]'); if (!b) return;
    const id = b.dataset.id, s = schedList.find((x) => x.id === id); if (!s) return;
    if (b.dataset.s === 'run') { await api.schedules.runNow(id); say('SCHEDULE', '#fcee0a', `${s.name}: run now`, 'sched'); }
    if (b.dataset.s === 'pause' || b.dataset.s === 'resume') await api.schedules.enable(id, b.dataset.s === 'resume');
    if (b.dataset.s === 'del') await api.schedules.remove(id);
    if (b.dataset.s === 'edit') {
      schedEditing = id; q('#ssName').value = s.name; q('#ssPrompt').value = s.prompt; q('#ssSend').value = s.sendTo || ''; q('#ssKind').value = s.when.kind; q('#ssKind').dispatchEvent(new Event('change'));
      if (s.when.kind === 'every') q('#ssEvery').value = s.when.minutes; else { q('#ssTime').value = s.when.time; q('#ssDays').querySelectorAll('input').forEach((i) => { i.checked = !s.when.days.length || s.when.days.includes(Number(i.value)); }); }
      modelBoxes(q('#ssModels'), s.models, 'ssm'); q('#stSchedForm').querySelector('.st-go').textContent = 'Save schedule'; q('#ssName').focus();
    }
    loadSchedules();
  });

  // ---------- channels ----------
  const CH_HELP = {
    telegram: { title: 'Telegram', token: 'Bot token from @BotFather', allow: 'Your Telegram user ID (send the bot a message: your ID shows in the log)', target: 'Chat ID for results and notifications (your user ID for a private chat)' },
    discord: { title: 'Discord', token: 'Bot token (Developer Portal → Bot; switch on Message Content Intent)', allow: 'Discord user IDs allowed to give tasks', target: 'Channel ID to watch and post in' },
    slack: { title: 'Slack', token: 'Bot token xoxb-… (scopes: channels:history, chat:write)', allow: 'Slack member IDs allowed to give tasks', target: 'Channel ID to watch and post in (invite the bot there)' },
  };
  let chInfo = null;
  async function loadChannels() {
    try { chInfo = await api.channels.status(); } catch (e) { q('#stChanList').innerHTML = `<p class="st-to">${escH(e.message)}</p>`; return; }
    q('#stChanList').innerHTML = Object.keys(CH_HELP).map((k) => {
      const h = CH_HELP[k], s = chInfo.settings[k] || {}, st = chInfo.channels[k] || {};
      const state_ = !st.on ? 'OFF' : !st.hasToken ? 'NO TOKEN' : st.error ? 'ERROR' : st.running ? 'LISTENING' : 'STARTING';
      return `<form class="st-chan" data-k="${k}">
        <div class="st-item-h"><b>${h.title}</b><span class="st-badge ${state_ === 'LISTENING' ? 'live' : state_ === 'ERROR' ? 'bad' : ''}">${state_}</span></div>
        ${st.error ? `<p class="st-err">${escH(st.error)}</p>` : ''}
        <label class="st-lab"><input type="checkbox" name="on" ${s.on ? 'checked' : ''} /> On</label>
        <input name="token" type="password" autocomplete="off" placeholder="${escH(st.hasToken ? 'Token saved (type a new one to replace it)' : h.token)}" aria-label="${escH(h.token)}" />
        <input name="allow" value="${escH(s.allow || '')}" placeholder="${escH(h.allow)}" aria-label="${escH(h.allow)}" />
        <input name="target" value="${escH(s.target || '')}" placeholder="${escH(h.target)}" aria-label="${escH(h.target)}" />
        <div class="st-row"><button type="submit" class="st-go">Save</button><button type="button" data-c="test">Send a test</button>${st.hasToken ? '<button type="button" class="ghost-link" data-c="forget">Forget token</button>' : ''}<span class="st-to">${st.lastIn ? `last message ${escH(ago(st.lastIn))}` : ''}</span></div>
      </form>`;
    }).join('');
    modelBoxes(q('#chModels'), chInfo.models || ['local'], 'chm');
    q('#chNotify').value = chInfo.notify || '';
  }
  q('#stChanList').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.closest('form[data-k]'), k = f.dataset.k, tok = f.token.value.trim();
    try {
      if (tok) await api.channels.token(k, tok);
      await api.channels.save(k, { on: f.on.checked, allow: f.allow.value, target: f.target.value });
      say('CHANNEL', '#00f0ff', `${CH_HELP[k].title} settings saved${tok ? ' (token stored encrypted)' : ''}`, 'chan');
    } catch (err) { say('CHANNEL', '#ff4d6d', `${CH_HELP[k].title}: ${err.message}`, 'err'); }
    loadChannels();
  });
  q('#stChanList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-c]'); if (!b) return;
    const k = b.closest('form[data-k]').dataset.k;
    try {
      if (b.dataset.c === 'test') { await api.channels.test(k); say('CHANNEL', '#00f0ff', `${CH_HELP[k].title}: test message sent`, 'chan'); }
      if (b.dataset.c === 'forget') { await api.channels.token(k, ''); say('CHANNEL', '#00f0ff', `${CH_HELP[k].title}: token forgotten`, 'chan'); }
    } catch (err) { say('CHANNEL', '#ff4d6d', `${CH_HELP[k].title}: ${String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'err'); }
    loadChannels(); hud();
  });
  q('#chModels').addEventListener('change', () => api.channels.prefs({ models: picked(q('#chModels')) }).catch(() => {}));
  q('#chNotify').addEventListener('change', () => api.channels.prefs({ notify: q('#chNotify').value }).catch(() => {}));

  // ---------- budgets: today's tokens per model against its daily budget ----------
  async function loadBudget() {
    try {
      const u = await api.usage({ range: 'today', scope: 'all' });
      const s = (typeof state !== 'undefined' && state.settings) || {};
      const parts = MODEL_IDS.map((m) => {
        const t = u?.models?.[m]; const used = t ? (t.input || 0) + (t.output || 0) + (t.cacheWrite || 0) : 0;
        const cap = Number(s[`${m}DailyBudget`]) || 0;
        const b = BAYS.find((x) => x.id === m); if (b) b.budget = cap ? Math.min(1, used / cap) : null;
        return used || cap ? `${NAMES_[m] || m} ${Math.round(used / 1000)}k${cap ? ` / ${Math.round(cap / 1000)}k` : ''}` : null;
      }).filter(Boolean);
      q('#stBudget').textContent = parts.length ? `Today: ${parts.join(' · ')} tokens` : 'No tokens used today.';
    } catch { q('#stBudget').textContent = ''; }
  }

  const cv = dlg.querySelector('#stCanvas'), g = cv.getContext('2d');
  g.imageSmoothingEnabled = false;
  const logEl = dlg.querySelector('#stLog');

  // ---------- pixel helpers ----------
  const R = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(x | 0, y | 0, w | 0, h | 0); };
  const P = (x, y, c) => R(x, y, 1, 1, c);
  const FONT = { // 3x5 pixel font, enough for labels
    A: '010101111101101', B: '110101110101110', C: '011100100100011', D: '110101101101110', E: '111100110100111', F: '111100110100100',
    G: '011100101101011', H: '101101111101101', I: '111010010010111', K: '101101110101101', L: '100100100100111', M: '101111111101101',
    N: '110101101101101', O: '010101101101010', P: '110101110100100', R: '110101110101101', S: '011100010001110', T: '111010010010010',
    U: '101101101101111', V: '101101101101010', W: '101101111111101', X: '101101010101101', Y: '101101010010010', Z: '111001010100111',
    0: '111101101101111', 1: '010110010010111', 2: '110001010100111', 3: '110001010001110', 4: '101101111001001', 5: '111100110001110',
    6: '111100111101111', 7: '111001010010010', 8: '111101111101111', 9: '111101111001111', ' ': '000000000000000', '-': '000000111000000', '.': '000000000000010',
  };
  const text = (s, x, y, c) => { let cx = x; for (const ch of String(s).toUpperCase()) { const f = FONT[ch] || FONT[' ']; for (let i = 0; i < 15; i++) if (f[i] === '1') P(cx + (i % 3), y + ((i / 3) | 0), c); cx += 4; } };
  const textW = (s) => String(s).length * 4 - 1;

  // A fixed starfield (seeded, so it doesn't jump between frames).
  const stars = []; { let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647); for (let i = 0; i < 90; i++) stars.push({ x: rnd() * W, y: rnd() * H, b: rnd(), sp: 0.2 + rnd() * 0.8 }); }

  // ---------- drawing ----------
  function drawCrewSprite(x, y, suit, visor, t, working, phase) {
    const bob = working ? 0 : Math.round(Math.sin(t * 2 + phase) * 0.6);
    const yy = y + bob;
    R(x + 1, yy, 5, 5, '#e8eef5'); R(x + 2, yy + 1, 3, 2, visor); P(x + 2, yy + 1, '#ffffff');          // helmet + visor
    R(x, yy + 5, 7, 5, suit); R(x + 2, yy + 6, 3, 1, '#ffffff22');                                        // body
    if (working) { const k = Math.floor(t * 8 + phase) % 2; R(x - 1, yy + 6 + k, 2, 2, suit); R(x + 6, yy + 7 - k, 2, 2, suit); } // typing arms
    else { R(x - 1, yy + 6, 1, 3, suit); R(x + 7, yy + 6, 1, 3, suit); }
    R(x + 1, yy + 10, 2, 2, '#3a4458'); R(x + 4, yy + 10, 2, 2, '#3a4458');                                // legs
  }

  const GEAR_HOLD = { dish: 'network', files: 'write', bench: 'exec' };
  function drawGear(kind, x, y, color, lit, t) {
    if (held.has(GEAR_HOLD[kind])) {                       // switched off: dark, with a red lock light
      if (kind === 'dish') { R(x + 3, y + 4, 1, 4, '#3a4256'); R(x, y + 2, 7, 2, '#2a3040'); R(x + 1, y + 1, 5, 1, '#2a3040'); P(x + 3, y, (t * 2 | 0) % 2 ? '#ff2a6d' : '#5a1020'); }
      else if (kind === 'files') { R(x, y, 6, 9, '#1c2130'); for (let i = 0; i < 3; i++) R(x + 1, y + 1 + i * 3, 4, 2, '#262c3c'); P(x + 5, y, (t * 2 | 0) % 2 ? '#ff2a6d' : '#5a1020'); }
      else { R(x, y + 5, 10, 2, '#2e3446'); R(x + 1, y + 7, 1, 3, '#262c3c'); R(x + 8, y + 7, 1, 3, '#262c3c'); R(x + 2, y + 2, 5, 3, '#121620'); P(x + 9, y + 4, (t * 2 | 0) % 2 ? '#ff2a6d' : '#5a1020'); }
      return;
    }
    if (kind === 'dish') {
      R(x + 3, y + 4, 1, 4, '#5a6680'); R(x, y + 2, 7, 2, lit ? color : '#7a869e'); R(x + 1, y + 1, 5, 1, lit ? color : '#7a869e'); P(x + 3, y, lit ? '#ffffff' : '#9aa6be');
      if (lit) for (let i = 0; i < 3; i++) { const r = ((t * 14 + i * 4) % 12) | 0; g.globalAlpha = 1 - r / 12; R(x + 3 - r / 2, y - 2 - r / 2, r, 1, color); g.globalAlpha = 1; }
    } else if (kind === 'files') {
      R(x, y, 6, 9, '#2b3346'); for (let i = 0; i < 3; i++) { const on = lit && ((t * 6 + i) | 0) % 3 === 0; R(x + 1, y + 1 + i * 3, 4, 2, on ? color : '#3d475e'); P(x + 3, y + 2 + i * 3, '#9aa6be'); }
    } else if (kind === 'bench') {
      R(x, y + 5, 10, 2, '#4a5470'); R(x + 1, y + 7, 1, 3, '#3a4458'); R(x + 8, y + 7, 1, 3, '#3a4458'); R(x + 2, y + 2, 5, 3, '#1b2133'); R(x + 3, y + 3, 3, 1, lit ? color : '#2e3850');
      if (lit) for (let i = 0; i < 3; i++) { const sx = x + 4 + Math.round(Math.sin(t * 20 + i * 2) * 3), sy = y + 1 - (((t * 10 + i) % 3) | 0); P(sx, sy, i % 2 ? '#ffe28a' : '#ffffff'); }
    }
  }

  function drawBay(b, c, x, y, w, h, t, i) {
    const live = c.working, now = Date.now();
    R(x, y, w, h, live ? '#0e1424' : '#0a0e19');                                          // room
    R(x, y, w, 1, live ? b.color : '#22304a'); R(x, y + h - 1, w, 1, '#22304a');           // trims
    R(x, y, 1, h, '#1a2338'); R(x + w - 1, y, 1, h, '#1a2338');
    for (let k = 6; k < w - 4; k += 8) R(x + k, y + 3, 4, 1, live && ((t * 3 + k) | 0) % 5 === 0 ? b.color : '#1d2740'); // wall lights
    // window to space
    R(x + 4, y + 6, w - 8, 12, '#04060d'); for (const s of stars) { const sx = x + 4 + ((s.x + t * s.sp * 3 + i * 40) % (w - 8)), sy = y + 6 + (s.y % 12); if (s.b > 0.55) P(sx, sy, s.b > 0.85 ? '#ffffff' : '#7f8fb0'); }
    // desk, lamp, monitor
    const dx = x + 4, dy = y + h - 16;                                                   // desk top at dy + 6
    if (live) { g.globalAlpha = 0.16 + 0.06 * Math.sin(t * 4); R(dx - 2, dy - 6, 30, 14, b.color); g.globalAlpha = 1; } // desk light
    R(dx, dy + 6, 26, 2, '#3b4660'); R(dx + 1, dy + 8, 1, 6, '#2b3346'); R(dx + 24, dy + 8, 1, 6, '#2b3346');
    R(dx + 12, dy - 3, 11, 8, '#1a2030'); R(dx + 13, dy - 2, 9, 6, live ? '#03140f' : '#06080f'); R(dx + 17, dy + 5, 1, 1, '#2b3346');
    if (live) { for (let r = 0; r < 3; r++) { const len = 2 + ((Math.sin(t * 5 + r * 1.7 + i) + 1) * 3) | 0; R(dx + 14, dy - 1 + r * 2, Math.min(7, len), 1, b.color); } }
    R(dx + 25, dy + 1, 1, 5, '#4a5470'); R(dx + 24, dy, 3, 1, live ? '#fff2b0' : '#4a5470');                 // lamp
    // crew member: seated at the desk facing the monitor while working, else by the window
    if (live) drawCrewSprite(dx + 3, dy - 6, b.suit, b.color, t, true, i);
    else drawCrewSprite(x + w - 15, y + h - 15, b.suit, '#26324a', t, false, i);
    // gear
    const gl = (k) => now - (c.gear[k] || 0) < 2500;
    drawGear('dish', x + w - 11, y - 9, b.color, gl('dish'), t);
    drawGear('files', x + w - 9, y + 22, b.color, gl('files'), t);
    drawGear('bench', x + 32, y + h - 12, b.color, gl('bench'), t);
    // today's tokens against the daily budget (only when a budget is set)
    if (b.budget != null) { R(x + 2, y + h - 3, w - 4, 1, '#1d2740'); R(x + 2, y + h - 3, Math.max(1, Math.round((w - 4) * b.budget)), 1, b.budget > 0.9 ? '#ff2a6d' : b.color); }
    // name plate and the tool it just used
    text(b.name, x + Math.max(2, ((w - textW(b.name)) / 2) | 0), y + h + 3, live ? b.color : '#5d6b88');
    if (now - c.toolAt < 2500 && c.tool) { const s = c.tool.replace(/_/g, ' ').slice(0, 12); const tw = textW(s) + 4; R(x + 2, y + 20, tw, 7, '#000000cc'); text(s, x + 4, y + 21, '#ffffff'); }
  }

  function drawPod(p, x, y, t, i) {
    const live = !!p?.working, now = Date.now();
    R(x, y, 26, 22, live ? '#13121f' : '#0a0c15'); R(x, y, 26, 1, live ? '#ffd166' : '#22304a');
    R(x + 2, y + 3, 22, 14, '#05070e'); g.globalAlpha = live ? 0.25 + 0.1 * Math.sin(t * 5 + i) : 0.08; R(x + 2, y + 3, 22, 14, '#ffd166'); g.globalAlpha = 1;
    if (p) {
      // Saved crew members have their own suit colour (from their name); one-off helpers wear gold.
      const saved = rosterNames().has(p.name);
      const hue = saved ? [...p.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7) : 42;
      const suit = `hsl(${hue} ${live ? 62 : 18}% ${live ? 48 : 30}%)`, visor = live ? `hsl(${hue} 90% 66%)` : '#26324a';
      drawCrewSprite(x + 9, y + 5, suit, visor, t, live, i + 3);
      if (saved) R(x + 1, y + 1, 2, 2, live ? '#39ff9c' : '#2a6a52');                                   // crew badge
      const nm = p.name.replace(/^helper \((.*)\)$/, '$1').slice(0, 6);
      text(nm, x + Math.max(1, ((26 - textW(nm)) / 2) | 0), y + 24, live ? (saved ? `hsl(${hue} 90% 66%)` : '#ffd166') : '#5d6b88');
      for (const k of ['dish', 'files', 'bench']) if (now - (p.gear[k] || 0) < 2500) R(x + 2 + ['dish', 'files', 'bench'].indexOf(k) * 8, y + 18, 6, 2, k === 'dish' ? '#4fd2ff' : k === 'files' ? '#5be39a' : '#ffe28a');
    } else text('POD', x + 7, y + 8, '#2a3550');
    if (held.has('agents') && !live) { g.globalAlpha = 0.35; R(x, y, 26, 22, '#ff2a6d'); g.globalAlpha = 1; text('LOCK', x + 5, y + 8, '#ff2a6d'); }
  }

  // Delegation: the local lead dispatches every sub-agent, so a live pod gets a beam from the LOCAL bay.
  function drawBeams(fromX, fromY, t) {
    shownPods().slice(0, PODS).forEach((p, i) => {
      if (!p?.working) return;
      const tx = (i < 3 ? 74 + i * 28 : 164 + (i - 3) * 28) + 13, ty = 92;
      const steps = 40;
      for (let s = 0; s <= steps; s++) {
        const k = s / steps, x = fromX + (tx - fromX) * k, y = fromY + (ty - fromY) * k + Math.sin(k * Math.PI) * -4;
        const on = ((s + Math.floor(t * 24)) % 6) < 2;
        P(x, y, on ? '#ffd166' : '#5a4a1e');
      }
    });
  }

  function drawCore(x, y, t) {
    const hot = Date.now() - coreAt < 3000;
    const r = 7 + Math.sin(t * (hot ? 6 : 1.5)) * (hot ? 2 : 0.6);
    for (let k = 3; k >= 0; k--) { g.globalAlpha = (hot ? 0.18 : 0.08) * (4 - k); g.fillStyle = '#00f0ff'; g.beginPath(); g.arc(x, y, r + k * 3, 0, Math.PI * 2); g.fill(); }
    g.globalAlpha = 1; g.fillStyle = hot ? '#bffcff' : '#3fb6c8'; g.beginPath(); g.arc(x, y, 4, 0, Math.PI * 2); g.fill();
    for (let k = 0; k < 6; k++) { const a = t * (hot ? 2.4 : 0.6) + k * Math.PI / 3; P(x + Math.cos(a) * 11, y + Math.sin(a) * 5, '#ff5c9a'); }
    text('CORE', x - 7, y + 12, hot ? '#00f0ff' : '#3c5a78');
  }

  function draw(now) {
    const t = now / 1000;
    R(0, 0, W, H, '#02030a');
    for (const s of stars) { const tw = 0.5 + 0.5 * Math.sin(t * 2 * s.sp + s.x); P((s.x - t * s.sp * 2 + W) % W, s.y, tw * s.b > 0.5 ? '#c8d4ff' : '#45506e'); }
    // hull
    R(6, 10, W - 12, 64, '#121a2c'); R(6, 10, W - 12, 1, '#2a3a5c'); R(6, 73, W - 12, 1, '#2a3a5c');
    R(70, 86, 180, 66, '#121a2c'); R(70, 86, 180, 1, '#2a3a5c'); R(159, 74, 2, 12, '#2a3a5c');            // lower deck + spine
    // bays
    const bw = 58, bh = 52, gap = 3, bx0 = ((W - (bw * 5 + gap * 4)) / 2) | 0;
    BAYS.forEach((b, i) => drawBay(b, crew[b.id], bx0 + i * (bw + gap), 16, bw, bh, t, i));
    // pods and core
    const shown = shownPods();
    for (let i = 0; i < PODS; i++) drawPod(shown[i], i < 3 ? 74 + i * 28 : 164 + (i - 3) * 28, 92, t, i);
    if (shown.length > PODS) text(`${shown.length - PODS} MORE`, 206, 122, '#ffd166');
    drawBeams(bx0 + 4 * (bw + gap) + (bw >> 1), 16 + bh + 10, t);   // from under the LOCAL name plate
    drawCore(160, 126, t);
    // Comms array (channels): flashes when a message comes in or a reply goes out.
    { const hot = Date.now() - commsAt < 2500, c = hot ? '#00f0ff' : '#5a6680', ax = 78;     // on the lower deck's roof, left
      R(ax, 78, 1, 8, '#5a6680'); R(ax - 3, 78, 7, 1, c); R(ax - 2, 76, 5, 1, c); text('COMMS', ax + 6, 79, hot ? '#00f0ff' : '#3c4a68');
      if (hot) for (let i = 0; i < 3; i++) { const r = ((t * 16 + i * 5) % 14) | 0; g.globalAlpha = 1 - r / 14; R(ax - r / 2, 74 - r / 3, r, 1, '#00f0ff'); g.globalAlpha = 1; } }
    // Schedule clock (lower deck's roof, right): its hand turns while a scheduled task runs.
    { const live = schedRunning > 0 || Date.now() - schedAt < 2500, cx = 242, cy = 80, c = live ? '#fcee0a' : '#5a6680';
      for (let a = 0; a < 16; a++) P(cx + Math.round(Math.cos(a * Math.PI / 8) * 4), cy + Math.round(Math.sin(a * Math.PI / 8) * 4), c);
      const ang = live ? t * 3 : -Math.PI / 2; for (let r = 0; r < 4; r++) P(cx + Math.round(Math.cos(ang) * r), cy + Math.round(Math.sin(ang) * r), c);
      text('SCHED', cx - 26, 79, live ? '#fcee0a' : '#3c4a68'); }
    text('SUB-AGENT PODS', 72, 145, '#3c4a68');
    text('LOWER DECK', 208, 145, '#3c4a68');
    // scanline
    g.globalAlpha = 0.06; for (let y = 0; y < H; y += 2) R(0, y, W, 1, '#000000'); g.globalAlpha = 1;
    const sy = ((t * 30) % (H + 20)) - 10; g.globalAlpha = 0.05; R(0, sy, W, 6, '#00f0ff'); g.globalAlpha = 1;
  }

  // ---------- HUD + log ----------
  function hud() {
    const live = BAYS.filter((b) => crew[b.id].working).length + pods.filter((p) => p.working).length;
    dlg.querySelector('#stLive').textContent = `${live} LIVE RUN${live === 1 ? '' : 'S'}`;
    dlg.querySelector('#stTools').textContent = `${toolsSeen} TOOL CALL${toolsSeen === 1 ? '' : 'S'}`;
    dlg.querySelector('#stClock').textContent = clock(Date.now());
    if (!logDirty) return;
    logDirty = false;
    logEl.innerHTML = log.length
      ? log.slice(0, 60).map((l) => `<li class="st-${escH(l.kind)}"><time>${escH(clock(l.at))}</time><b style="color:${escH(l.color)}">${escH(l.who)}</b><span>${escH(l.text)}</span></li>`).join('')
      : '<li class="st-empty">Quiet on deck. Send a message and watch the crew work.</li>';
  }

  // ---------- loop: only while open ----------
  let raf = 0, last = 0;
  function frame(now) {
    if (!dlg.open) { raf = 0; return; }
    if (now - last > 1000 / 30) { draw(now); last = now; }
    if (now % 500 < 40 || logDirty) { hud(); renderTo(); }
    raf = requestAnimationFrame(frame);
  }
  function wake() { if (dlg.open && !raf) raf = requestAnimationFrame(frame); }
  // The bays take the theme's own model colours (the same ones as the top channels).
  function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    for (const b of BAYS) { const c = cs.getPropertyValue(`--${b.id}-hi`).trim(); if (/^#[0-9a-f]{6}$/i.test(c)) { b.color = c; b.suit = shade(c, 0.72); } }
  }
  const shade = (hex, k) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * k).toString(16).padStart(2, '0')).join('');
  async function open() {
    themeColors();
    try { const list = await api.activity?.(); if (Array.isArray(list)) onActivity(list); } catch { /* the live events will fill it */ }
    if (!dlg.open) dlg.showModal();
    renderTo(); loadGear(); loadBudget(); loadRoster().then(() => { rosterReady = true; });
    logDirty = true; hud(); wake();
  }
  dlg.querySelector('#closeStation').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { cancelAnimationFrame(raf); raf = 0; });
  window.openStation = open;
  document.getElementById('openStation')?.addEventListener('click', open);
})();
