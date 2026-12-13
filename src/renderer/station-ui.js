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
  let coreAt = 0, toolsSeen = 0;
  const say = (who, color, text, kind = '') => { log.unshift({ at: Date.now(), who, color, text, kind }); if (log.length > 120) log.length = 120; logDirty = true; };
  let logDirty = true;

  const podFor = (name) => {
    let p = pods.find((x) => x.name === name);
    if (!p) {
      if (pods.length >= PODS) { const old = pods.filter((x) => !x.working).sort((a, b) => a.seen - b.seen)[0]; if (old) pods.splice(pods.indexOf(old), 1); else return null; }
      p = { name, working: false, label: '', since: 0, gear: {}, tool: '', toolAt: 0, seen: Date.now() };
      pods.push(p);
    }
    p.seen = Date.now();
    return p;
  };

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
          <h3>Comms</h3>
          <form class="st-comms" id="stComms"><input id="stTask" placeholder="Task for the crew…" autocomplete="off" aria-label="Task for the crew" /><button type="submit">Send</button></form>
          <p class="st-to" id="stTo"></p>
          <h3>Gear</h3>
          <div class="st-gear" id="stGear"></div>
          <h3>Harness log</h3>
          <ol class="st-log" id="stLog" aria-live="polite"></ol>
          <p class="st-legend"><i class="st-k st-k-desk"></i>lit desk = live run <i class="st-k st-k-dish"></i>web <i class="st-k st-k-files"></i>files <i class="st-k st-k-bench"></i>commands <i class="st-k st-k-core"></i>memory</p>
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
    // name plate and the tool it just used
    text(b.name, x + Math.max(2, ((w - textW(b.name)) / 2) | 0), y + h + 3, live ? b.color : '#5d6b88');
    if (now - c.toolAt < 2500 && c.tool) { const s = c.tool.replace(/_/g, ' ').slice(0, 12); const tw = textW(s) + 4; R(x + 2, y + 20, tw, 7, '#000000cc'); text(s, x + 4, y + 21, '#ffffff'); }
  }

  function drawPod(p, x, y, t, i) {
    const live = !!p?.working, now = Date.now();
    R(x, y, 26, 22, live ? '#13121f' : '#0a0c15'); R(x, y, 26, 1, live ? '#ffd166' : '#22304a');
    R(x + 2, y + 3, 22, 14, '#05070e'); g.globalAlpha = live ? 0.25 + 0.1 * Math.sin(t * 5 + i) : 0.08; R(x + 2, y + 3, 22, 14, '#ffd166'); g.globalAlpha = 1;
    if (p) {
      drawCrewSprite(x + 9, y + 5, live ? '#c79b2c' : '#4b4a5a', live ? '#ffd166' : '#26324a', t, live, i + 3);
      const nm = p.name.slice(0, 6);
      text(nm, x + Math.max(1, ((26 - textW(nm)) / 2) | 0), y + 24, live ? '#ffd166' : '#5d6b88');
      for (const k of ['dish', 'files', 'bench']) if (now - (p.gear[k] || 0) < 2500) R(x + 2 + ['dish', 'files', 'bench'].indexOf(k) * 8, y + 18, 6, 2, k === 'dish' ? '#4fd2ff' : k === 'files' ? '#5be39a' : '#ffe28a');
    } else text('POD', x + 7, y + 8, '#2a3550');
    if (held.has('agents') && !live) { g.globalAlpha = 0.35; R(x, y, 26, 22, '#ff2a6d'); g.globalAlpha = 1; text('LOCK', x + 5, y + 8, '#ff2a6d'); }
  }

  // Delegation: the local lead dispatches every sub-agent, so a live pod gets a beam from the LOCAL bay.
  function drawBeams(fromX, fromY, t) {
    pods.forEach((p, i) => {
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
    for (let i = 0; i < PODS; i++) drawPod(pods[i], i < 3 ? 74 + i * 28 : 164 + (i - 3) * 28, 92, t, i);
    drawBeams(bx0 + 4 * (bw + gap) + (bw >> 1), 16 + bh + 10, t);   // from under the LOCAL name plate
    drawCore(160, 126, t);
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
    renderTo(); loadGear();
    logDirty = true; hud(); wake();
  }
  dlg.querySelector('#closeStation').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { cancelAnimationFrame(raf); raf = 0; });
  window.openStation = open;
  document.getElementById('openStation')?.addEventListener('click', open);
})();
