import { $, $$, esc, icon, toast, modal, every, relTime } from '../lib.js';

const MODES = ['Development', 'Assistant', 'Autonomous', 'Read-only'];
const MODE_NOTE = {
  Development: 'everything allowed · risky actions ask',
  Assistant: 'commands and file writes ask first',
  Autonomous: 'everything allowed · risky actions ask',
  'Read-only': 'no commands, writes or spawning'
};
const CAPS = [
  ['commands', 'Commands', 'run_command, pty'],
  ['writes', 'File writes', 'write, edit, artifacts'],
  ['network', 'Network', 'fetch, search, messages'],
  ['spawning', 'Agent spawning', 'sub-agent pods'],
  ['selfUpdate', 'Self-update', 'Duet edits itself'],
  ['outside', 'Outside access', 'phone over internet']
];
const hms = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });

function auditRow(a) {
  return `<div class="row"><span class="h">#${esc(String(a.h).slice(0, 4))}</span><span class="a">${esc(a.actor)} · ${esc(a.action)}${a.detail ? ` · ${esc(a.detail)}` : ''}</span><span class="hsh">${esc(hms(a.t))}</span></div>`;
}

function grantsHTML(g) {
  const ap = g?.approvals || [];
  const pending = ap.map((p) => `<div class="roster-row" style="align-items:flex-start;gap:8px"><div style="min-width:0"><div class="pname" style="font-family:var(--mono);font-size:9px;color:var(--yellow)">${esc(p.tool)}${p.risk ? ` · ${esc(p.risk)}` : ''}</div><div class="mono-sm" style="font-size:7px;word-break:break-all">${esc(p.actor)} · ${esc(String(p.detail).slice(0, 160))}</div></div><span style="display:flex;gap:4px;flex-shrink:0"><button class="btn sm cyan" data-approve="${esc(p.id)}">APPROVE</button><button class="btn sm ghost" data-deny="${esc(p.id)}">DENY</button></span></div>`).join('');
  const perms = g?.perms || {};
  const capRows = [['run_command', 'commands'], ['write_file', 'writes'], ['network', 'network']].map(([name, k]) => {
    const ask = g?.mode === 'Assistant' && (k === 'commands' || k === 'writes');
    const off = perms[k] === false || (g?.mode === 'Read-only' && k !== 'network');
    return `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${name}</div><div class="mono-sm" style="font-size:7px">${off ? 'switched off' : ask ? 'ask each time' : 'allowed · risky actions ask'}</div></div><span class="pill ${off ? '' : ask ? 'yellow' : 'cyan'}">${off ? 'OFF' : ask ? 'ASK' : 'ON'}</span></div>`;
  }).join('');
  const recent = (g?.grants || []).slice(0, 4).map((x) => `<div class="roster-row"><div><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(x.tool)}</div><div class="mono-sm" style="font-size:7px">granted ${esc(hms(x.at))} · ${esc(x.scope)}</div></div><span class="pill green">ONCE</span></div>`).join('');
  return (pending ? `<div class="mono-sm" style="color:var(--yellow);margin-bottom:4px">WAITING FOR YOU · ${ap.length}</div>${pending}<div class="divider"></div>` : '') + capRows + recent;
}

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// SECURITY · GOVERNANCE</div>
      <h1>Autonomy with a leash<br>you can see.</h1>
      <div class="sub">Every action is checked, every change is chained into the audit log, and one button stops the whole crew. Owners are equal; a PIN is optional.</div>
    </div>
    <div class="head-actions">
      <button class="btn magenta" id="estop">${icon('power', 13)} EMERGENCY STOP</button>
      <button class="btn" id="verify">${icon('check', 13)} VERIFY CHAIN</button>
    </div>
  </div>

  <div class="split">
    <div>
      <div class="panel glow-yellow">
        <div class="panel-head"><div class="ph-left"><h2>Autonomy</h2><span class="pill yellow" id="modePill">—</span></div><div class="ph-right" id="modeNote">from the old switch</div></div>
        <div class="panel-body">
          <div class="field"><label>Mode</label><select class="select" id="mode">${MODES.map((m) => `<option>${m}</option>`).join('')}</select></div>
          <div class="divider"></div>
          <div class="grid-2" id="caps">
            ${CAPS.map(([k, b, s]) => `<label class="check"><input type="checkbox" data-cap="${k}" /><span><b>${b}</b><small>${s}</small></span></label>`).join('')}
          </div>
          <div class="divider"></div>
          <div class="mono-sm">ALWAYS ASK THE OWNER: disk wipe · shutdown · push. ALSO ASK, UNLESS HAZARD MODE OR THE OWNER ALLOWS THEM: admin · install · permissions · recursive delete</div>
        </div>
      </div>

      <div class="panel" style="margin-top:12px">
        <div class="panel-head"><div class="ph-left"><h2>Audit chain</h2><span class="pill green" id="auditPill"><i class="dot"></i>— ENTRIES</span></div><div class="ph-right">hash-linked</div></div>
        <div class="panel-body">
          <div class="audit" id="audit"><div class="empty">reading the chain…</div></div>
        </div>
      </div>
    </div>

    <div class="side-stack">
      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Owners</h2></div><div class="ph-right">equal</div></div>
        <div class="panel-body">
          <div class="roster-row"><div class="who"><span class="ri" style="--rc:var(--cyan)">A</span><div><div class="pname" style="font-family:var(--mono);font-size:9px">CREATOR A · THIS PC</div><div class="mono-sm" style="font-size:7px">signed in · local</div></div></div><span class="pill green">ON</span></div>
          <div class="roster-row"><div class="who"><span class="ri" style="--rc:var(--magenta)">B</span><div><div class="pname" style="font-family:var(--mono);font-size:9px">PAIRED DEVICES</div><div class="mono-sm" style="font-size:7px" id="ownerB">—</div></div></div><span class="pill" id="ownerBPill">—</span></div>
          <div class="mono-sm" style="margin-top:8px" id="pinState">—</div>
          <button class="btn sm ghost" id="pin" style="margin-top:9px">${icon('security', 11)} SET OWNER PIN</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Grants</h2></div><div class="ph-right">live</div></div>
        <div class="panel-body" id="grants"></div>
      </div>

      <div class="panel" id="labPanel" hidden>
        <div class="panel-head"><div class="ph-left"><h2>Changes to Duet</h2><span class="pill" id="labPill">—</span></div><div class="ph-right">nothing goes live without you</div></div>
        <div class="panel-body" id="labList"></div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Overseer</h2><span class="pill green" id="ovPill">—</span></div><div class="ph-right"><label class="mono-sm"><input type="checkbox" id="ovOn"> watching</label></div></div>
        <div class="panel-body">
          <div class="mono-sm" id="ovLimits">—</div>
          <div id="ovHeld" style="margin-top:6px"></div>
          <div class="audit" id="ovInc" style="max-height:180px;overflow:auto;margin-top:6px"></div>
          <div class="mono-sm" style="margin-top:6px;font-size:8px">Plain code, not a model: stops runaway loops and overlong tasks, blocks data leaks and every agent change to governance, audit, backups, the evaluator and itself.</div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Blind evaluator</h2><span class="pill" id="evPill">—</span></div><div class="ph-right"><button class="btn sm ghost" id="evRun">RUN NOW</button></div></div>
        <div class="panel-body">
          <div class="mono-sm" id="evLatest">no evaluation yet</div>
          <div class="mono-sm" id="evHist" style="margin-top:6px;font-size:8px"></div>
          <div class="mono-sm" style="margin-top:6px;font-size:8px">Fresh hidden tests each run, straight through the engine (no memory). Keys are stored only as hashes, out of every agent's reach. A leaked secret blocks self-evolution from keeping changes.</div>
        </div>
      </div>

      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// FORGED TOOLS</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">Every tool call an agent makes passes this check first, and lands in the audit chain whether it ran or was blocked.</div>
      </div>
    </div>
  </div>`;
}

export function mount(el, ctx) {
  let g = null;
  const label = $('#estop').innerHTML;

  const paintGov = () => {
    if (!g || !document.getElementById('mode')) return;
    const mode = $('#mode');
    if (document.activeElement !== mode) mode.value = g.mode;
    $('#modePill').textContent = g.mode.toUpperCase();
    $('#modeNote').textContent = MODE_NOTE[g.mode] || '';
    $$('[data-cap]').forEach((c) => { c.checked = Boolean(g.perms[c.dataset.cap]); });
    $('#grants').innerHTML = grantsHTML(g);
    $('#pinState').textContent = g.hasPin ? 'PIN SET · outside pairing needs it' : 'No PIN set. Anyone at this PC can act as owner.';
    $('#pin').innerHTML = `${icon('security', 11)} ${g.hasPin ? 'CHANGE OWNER PIN' : 'SET OWNER PIN'}`;
    document.body.classList.toggle('estop', Boolean(g.estop));
    $('#estop').innerHTML = g.estop ? `${icon('play', 13)} RESUME CREW` : label;
  };
  const refreshGov = async () => { g = await ctx.api.get('/api/governance'); paintGov(); };
  const refreshAudit = async () => {
    const a = await ctx.api.get('/api/audit?limit=40');
    const box = document.getElementById('audit');
    if (!box) return;
    box.innerHTML = a.items.length ? a.items.map(auditRow).join('') : '<div class="empty">no entries yet</div>';
    $('#auditPill').innerHTML = `<i class="dot"></i>${a.total.toLocaleString('en-US')} ENTRIES`;
  };
  const refreshNet = async () => {
    const n = await ctx.api.get('/api/network');
    const devices = (n.sessions || []).filter((s) => s.kind === 'device');
    const b = document.getElementById('ownerB');
    if (!b) return;
    b.textContent = devices.length ? devices.map((d) => `${d.name} · ${relTime(d.seen)}`).join(', ').slice(0, 80) : n.lan.enabled ? 'bridge on · none paired' : 'phone bridge off';
    $('#ownerBPill').textContent = String(devices.length);
  };

  // Overseer: limits, held agents (release), incidents with their evidence
  let ov = null;
  const withPin = (title, run) => {
    if (!g?.hasPin) return run('');
    modal(`<div class="kicker">// OVERSEER</div><h2 style="margin-top:4px">${esc(title)}</h2><p>This needs the owner PIN.</p>
      <div class="field"><label>PIN</label><input class="input" id="ovPin" type="password" inputmode="numeric" maxlength="8"/></div>
      <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="ovPinGo">${icon('check', 12)} OK</button></div>`, {
      onMount(card, close) { $('[data-close]', card).onclick = close; $('#ovPinGo', card).onclick = () => { const p = $('#ovPin', card).value; close(); run(p); }; }
    });
  };
  const refreshOv = async () => {
    try { ov = await ctx.api.get('/api/overseer'); } catch { return; }
    if (!document.getElementById('ovInc')) return;
    const s = ov.settings;
    $('#ovOn').checked = Boolean(s.enabled);
    $('#ovPill').textContent = s.enabled ? (ov.chain?.ok ? 'WATCHING' : 'CHAIN BROKEN') : 'CHECKS OFF';
    $('#ovLimits').textContent = `${s.max_tools_per_min} tool calls/min · ${s.max_commands_per_min} commands/min · ${s.max_task_minutes} min a task · ${s.max_spawns_per_hour} new agents/h · leak guard ${s.block_exfil ? 'on' : 'off'}`;
    $('#ovHeld').innerHTML = (ov.held || []).map((h) => `<div class="roster-row"><div class="mono-sm">HELD · ${esc(h.actor || '')} ${esc(h.task || '')} · ${esc(h.why || '')}</div><button class="btn sm ghost" data-ovrel-a="${esc(h.actor || '')}" data-ovrel-t="${esc(h.task || '')}">RELEASE</button></div>`).join('');
    $('#ovInc').innerHTML = (ov.incidents || []).slice(0, 30).map((i) => `<div class="row" title="${esc((i.evidence || []).join('\n').slice(0, 1500))}"><span class="h">#${esc(String(i.hash).slice(0, 4))}</span><span class="a">${esc(i.kind)} · ${esc(i.action)} · ${esc(i.actor || '')} ${esc(String(i.detail || '').slice(0, 90))}</span><span class="t">${esc(relTime(i.at))}</span></div>`).join('') || '<div class="empty">no incidents</div>';
  };
  ctx.state.cleanup.push(every(4000, refreshOv));

  // changes to Duet itself: made and checked in the copy, shown here with their diff, live only after a yes
  const LAB_CLS = { waiting: 'yellow', applying: 'yellow', starting: 'yellow', stuck: 'red', live: 'green', refused: 'red', 'rolled back': 'red', replaced: '' };
  const refreshLab = async () => {
    let l; try { l = await ctx.api.get('/api/lab'); } catch { return; }
    if (!document.getElementById('labPanel')) return;
    const wait = l.proposals.filter((p) => p.state === 'waiting').length;
    $('#labPanel').hidden = !l.proposals.length;
    $('#labPill').textContent = wait ? `${wait} WAITING` : 'NOTHING WAITING'; $('#labPill').className = `pill ${wait ? 'yellow' : 'green'}`;
    $('#labList').innerHTML = l.proposals.slice(0, 6).map((p) => `<div class="roster-row"><div style="min-width:0"><div class="pname" style="font-family:var(--mono);font-size:9px">${esc(p.title)}</div><div class="mono-sm" style="font-size:7px">${esc(p.by)} · ${p.files.length} file${p.files.length === 1 ? '' : 's'} · +${p.files.reduce((a, x) => a + x.add, 0)} −${p.files.reduce((a, x) => a + x.del, 0)} · ${esc(relTime(p.at))}${p.note ? ` · ${esc(p.note.slice(0, 120))}` : ''}</div></div><span style="display:flex;gap:5px;align-items:center"><span class="pill ${LAB_CLS[p.state] || ''}">${esc(p.state.toUpperCase())}</span><button class="btn sm ghost" data-lab="${esc(p.id)}">VIEW</button></span></div>`).join('');
  };
  ctx.state.cleanup.push(every(5000, refreshLab));
  $('#labList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-lab]'); if (!b) return;
    let p; try { p = (await ctx.api.get(`/api/lab/${b.dataset.lab}`)).proposal; } catch (err) { return toast(err.message, { title: 'CHANGE TO DUET', err: true }); }
    const tint = (l) => (/^(\+\+\+|---|diff |index )/.test(l) ? 'var(--muted)' : l[0] === '+' ? 'var(--green)' : l[0] === '-' ? 'var(--red)' : l.startsWith('@@') ? 'var(--cyan)' : 'inherit');
    modal(`<div class="kicker">// CHANGE TO DUET · ${esc(p.state.toUpperCase())} · ${esc(p.id)}</div>
      <h2 style="margin-top:4px">${esc(p.title)}</h2><p>${esc(p.why)}</p>
      ${p.note ? `<p class="mono-sm">${esc(p.note)}</p>` : ''}${p.tests?.length ? `<p class="mono-sm" style="color:var(--yellow)">It also changes tests that were there before: ${esc(p.tests.join(', '))}</p>` : ''}
      <div class="mono-sm">${p.files.map((x) => `${esc(x.path)} +${x.add} −${x.del}`).join('<br>')}</div>
      <details style="margin-top:8px"><summary class="mono-sm">checks in the copy (${p.checks.length})</summary><pre style="max-height:160px;overflow:auto;font-size:10px;white-space:pre-wrap">${esc(p.checks.join('\n'))}</pre></details>
      <pre style="max-height:42vh;overflow:auto;font-size:10.5px;margin-top:8px">${p.diff.split('\n').map((l) => `<span style="color:${tint(l)}">${esc(l)}</span>`).join('\n')}</pre>
      ${p.state === 'waiting' ? '<div class="field"><label>Why not (optional, the agents learn from it)</label><input class="input" id="labWhy" maxlength="300"/></div>' : ''}
      <div class="m-actions"><button class="btn ghost" data-close>Close</button>${p.state === 'waiting' ? `<button class="btn magenta" id="labNo">NO</button><button class="btn cyan" id="labYes">${icon('check', 12)} YES, PUT IT IN AND RESTART</button>` : ''}</div>`, {
      onMount(card, close) {
        $('[data-close]', card).onclick = close;
        const say = (ok) => { const reason = $('#labWhy', card).value; close(); withPin(ok ? 'Put this change into Duet' : 'Refuse this change', async (pin) => {
          toast(ok ? 'putting it in, with a snapshot first · Duet restarts in a moment' : 'refused', { title: 'CHANGE TO DUET' });
          try { const r = await ctx.api.post(`/api/lab/${p.id}`, { ok, pin, sha: p.sha, reason }); if (r.proposal.state === 'rolled back') toast(r.proposal.note, { title: 'TAKEN OUT AGAIN', err: true, ms: 9000 }); }
          catch (err) { toast(err.message, { title: 'CHANGE TO DUET', err: true }); }
          refreshLab();
        }); };
        if ($('#labYes', card)) { $('#labYes', card).onclick = () => say(true); $('#labNo', card).onclick = () => say(false); }
      }
    });
  });
  const refreshEv = async () => {
    let e; try { e = await ctx.api.get('/api/evaluator'); } catch { return; }
    if (!document.getElementById('evLatest')) return;
    const l = e.latest;
    $('#evPill').textContent = e.busy ? 'RUNNING' : !l ? '—' : l.blockers.length ? 'BLOCKED' : `${Math.round(l.score * 100)}%`;
    $('#evLatest').innerHTML = l ? `${esc(l.model)} · level ${l.level} · ${Math.round(l.score * 100)}% of ${l.n} · ${Object.entries(l.categories).map(([k, v]) => `${esc(k)} ${v.pass}/${v.total}`).join(' · ')}${l.blockers.length ? ` · <span class="red">${esc(l.blockers.join(', '))}</span>` : ''} · ${esc(relTime(l.at))}` : 'no evaluation yet';
    $('#evHist').textContent = (e.history || []).slice(1, 8).map((h) => `${Math.round(h.score * 100)}%${h.blockers.length ? '!' : ''}`).join('  ') + (e.chain && !e.chain.ok ? '  · RESULT LOG TAMPERED' : '');
  };
  ctx.state.cleanup.push(every(6000, refreshEv));
  $('#evRun').onclick = async () => {
    $('#evRun').disabled = true; $('#evPill').textContent = 'RUNNING';
    try { const r = await ctx.api.post('/api/evaluator/run', {}); toast(`${Math.round(r.score * 100)}% · ${r.blockers.length ? 'BLOCKED: ' + r.blockers.join(', ') : 'no blockers'}`, { title: 'BLIND EVALUATION', err: r.blockers.length > 0, ms: 6000 }); }
    catch (err) { toast(err.message, { title: 'BLIND EVALUATION', err: true }); }
    $('#evRun').disabled = false; refreshEv();
  };
  $('#ovOn').onchange = (e) => {
    const on = e.target.checked; e.target.checked = !on;
    withPin(on ? 'Turn the Overseer checks on' : 'Turn the Overseer checks off', async (pin) => {
      try { await ctx.api.post('/api/overseer/settings', { pin, settings: { enabled: on } }); refreshOv(); toast(on ? 'Overseer watching' : 'Overseer checks off · protection of the supervisors stays on', { title: 'OVERSEER' }); }
      catch (err) { toast(err.message, { title: 'OVERSEER', err: true }); }
    });
  };
  $('#ovHeld').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ovrel-a]');
    if (!b) return;
    withPin('Release a held agent', async (pin) => {
      try { await ctx.api.post('/api/overseer/release', { pin, actor: b.dataset.ovrelA, task: b.dataset.ovrelT }); refreshOv(); toast('released', { title: 'OVERSEER' }); }
      catch (err) { toast(err.message, { title: 'OVERSEER', err: true }); }
    });
  });

  ctx.state.cleanup.push(every(2000, refreshGov));
  ctx.state.cleanup.push(every(5000, refreshAudit));
  ctx.state.cleanup.push(every(10000, refreshNet));

  $('#estop').onclick = async () => {
    const on = !g?.estop;
    try {
      g = await ctx.api.post('/api/estop', { on });
      // also halt this window's chat streams (the server stops agents, trials and the Forge)
      const st = window.__duetCtx?.state;
      if (on && st) { ['A', 'B'].forEach((k) => { st.chat.abort[k]?.abort(); st.chat.busy[k] = false; }); st.jobId = null; }
      paintGov();
      refreshAudit();
      toast(on ? 'all runs halted · engines keep their files' : 'crew resumed', { title: 'EMERGENCY STOP', ms: 4000 });
    } catch (err) { toast(err.message, { title: 'EMERGENCY STOP', err: true }); }
  };

  $('#verify').onclick = async () => {
    try {
      const v = await ctx.api.get('/api/audit/verify');
      toast(v.ok ? `chain verified · ${v.entries.toLocaleString('en-US')} entries intact` : `chain broken at entry ${v.brokenAt} · ${v.reason}`, { title: 'AUDIT', err: !v.ok, ms: 5000 });
    } catch (err) { toast(err.message, { title: 'AUDIT', err: true }); }
  };

  $('#mode').onchange = async (e) => {
    try { g = await ctx.api.post('/api/governance', { mode: e.target.value }); paintGov(); toast(`mode · ${g.mode}`, { title: 'GOVERNANCE' }); } catch (err) { toast(err.message, { title: 'GOVERNANCE', err: true }); }
  };

  $('#caps').addEventListener('change', async (e) => {
    const box = e.target.closest('[data-cap]');
    if (!box) return;
    const k = box.dataset.cap;
    const on = box.checked;
    if (k === 'outside') {
      box.checked = !on; // flips only after the server confirms
      const apply = async () => {
        try {
          const r = await ctx.api.post('/api/network/outside', { enabled: on });
          toast(on ? (r.outside.mapped ? `open on ${r.outside.externalIp || 'the router'}:${r.lan.port}` : `bridge on · ${r.outside.lastError || 'the router did not map the port'}`) : 'outside access closed', { title: 'OUTSIDE ACCESS', err: on && !r.outside.mapped, ms: 6000 });
          refreshGov();
        } catch (err) { toast(err.message, { title: 'OUTSIDE ACCESS', err: true }); }
      };
      if (!on) return apply();
      modal(`
        <div class="kicker">// SECURITY · OUTSIDE ACCESS</div>
        <h2 style="margin-top:4px">Open Duet to the internet?</h2>
        <p>This turns the phone bridge on, asks the router (UPnP) to forward its port and adds a Windows firewall rule. Anyone on the internet can then reach the pair page. Only the six-digit pair code${g?.hasPin ? ' plus your owner PIN' : ''} lets them in; five wrong codes lock an address out and repeated failures rotate the code. Agents here can run any command, so a paired device has that power too.</p>
        ${g?.hasPin ? '' : '<p style="color:var(--yellow)">Set an owner PIN first for a second lock on outside pairing.</p>'}
        <div class="m-actions"><button class="btn ghost" data-close>Cancel</button><button class="btn magenta" id="outGo">OPEN TO THE INTERNET</button></div>`, {
        onMount(card, close) {
          $('[data-close]', card).onclick = close;
          $('#outGo', card).onclick = () => { close(); apply(); };
        }
      });
      return;
    }
    try { g = await ctx.api.post('/api/governance', { perms: { [k]: on } }); paintGov(); toast(`${k} ${on ? 'on' : 'off'}`, { title: 'GRANTS' }); } catch (err) { box.checked = !on; toast(err.message, { title: 'GRANTS', err: true }); }
  });

  $('#grants').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-approve]');
    const d = e.target.closest('[data-deny]');
    const id = a?.dataset.approve || d?.dataset.deny;
    if (!id) return;
    try {
      await ctx.api.post(`/api/approvals/${id}`, { ok: Boolean(a) });
      toast(a ? 'approved once' : 'denied', { title: 'GRANTS' });
      refreshGov();
      refreshAudit();
    } catch (err) { toast(err.message, { title: 'GRANTS', err: true }); }
  });

  $('#pin').onclick = () => modal(`
    <div class="kicker">// SECURITY · OWNER PIN</div>
    <h2 style="margin-top:4px">${g?.hasPin ? 'Change the owner PIN' : 'Set an owner PIN'}</h2>
    <p>4 to 8 digits, stored as a salted hash. With outside access on, pairing a device needs the code and this PIN.</p>
    ${g?.hasPin ? '<div class="field" style="margin-top:10px"><label>Current PIN</label><input class="input" id="pinCur" type="password" inputmode="numeric" maxlength="8"/></div>' : ''}
    <div class="field" style="margin-top:8px"><label>New PIN</label><input class="input" id="pinNew" type="password" inputmode="numeric" maxlength="8"/></div>
    <div class="m-actions">${g?.hasPin ? '<button class="btn ghost" id="pinClear" style="margin-right:auto">CLEAR PIN</button>' : ''}<button class="btn ghost" data-close>Cancel</button><button class="btn cyan" id="pinGo">${icon('check', 12)} SAVE</button></div>`, {
    onMount(card, close) {
      $('[data-close]', card).onclick = close;
      const cur = () => $('#pinCur', card)?.value || '';
      $('#pinGo', card).onclick = async () => {
        try { g = await ctx.api.post('/api/pin', { pin: $('#pinNew', card).value, current: cur() }); close(); paintGov(); toast('owner PIN saved', { title: 'OWNER' }); } catch (err) { toast(err.message, { title: 'OWNER', err: true }); }
      };
      const clear = $('#pinClear', card);
      if (clear) clear.onclick = async () => {
        try { g = await ctx.api.post('/api/pin', { pin: '', current: cur() }); close(); paintGov(); toast('owner PIN cleared', { title: 'OWNER' }); } catch (err) { toast(err.message, { title: 'OWNER', err: true }); }
      };
    }
  });
}
