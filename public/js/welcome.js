/* Welcome: what a new install (yours, or a friend's) sees first.
   1 scan the PC · 2 models that fit it · 3 name the head agent · 4 this PC's role · 5 connect with other Duets. */
import { $, $$, esc, icon, toast } from './lib.js';

export async function maybeWelcome(ctx, force = false) {
  if (!force) {
    let boot;
    try { boot = await ctx.api.bootstrap(); } catch { return; }
    if (!boot.firstRun) return;
  }
  show(ctx);
}

function show(ctx) {
  const el = document.createElement('div');
  el.className = 'welcome';
  el.id = 'firstrun';
  el.innerHTML = `<div class="wl-card">
    <div class="wl-steps">${['Scan', 'Models', 'Agent', 'Role', 'Connect'].map((s, i) => `<span data-st="${i}">${i + 1} · ${s}</span>`).join('')}</div>
    <div class="wl-body" id="wlBody"></div>
    <div class="wl-foot"><button class="btn ghost" id="wlSkip">Skip setup</button><span class="spacer"></span><button class="btn ghost" id="wlBack" hidden>Back</button><button class="btn cyan" id="wlNext" disabled>Next</button></div>
  </div>`;
  document.body.appendChild(el);
  let step = 0, info = null;
  const choice = { agentName: 'SERAVEX', role: 'main', agentTasks: false };
  const body = () => $('#wlBody', el);
  const mark = () => $$('.wl-steps span', el).forEach((s) => { s.classList.toggle('on', Number(s.dataset.st) === step); s.classList.toggle('done', Number(s.dataset.st) < step); });

  const steps = [
    async () => {
      body().innerHTML = `<div class="wl-scan"><div class="wl-radar"><i></i><i></i><i></i></div><h1>Getting to know this PC…</h1><p class="muted">Processor, memory, graphics cards and network: so Duet can pick the right models and settings.</p></div>`;
      $('#wlNext', el).disabled = true;
      try { info = await ctx.api.get('/api/setup'); } catch (err) { body().innerHTML = `<h1>Scan failed</h1><p>${esc(err.message)}</p>`; $('#wlNext', el).disabled = false; return; }
      choice.agentName = info.agentName || 'SERAVEX';
      const m = info.machine;
      body().innerHTML = `<h1>This PC</h1>
        <div class="wl-hw">
          <div class="wl-chip"><b>${esc((m.cpu?.name || 'CPU').replace(/\(R\)|\(TM\)/g, ''))}</b><small>${m.cpu?.cores || '?'} cores · ${m.cpu?.threads || '?'} threads</small></div>
          <div class="wl-chip"><b>${m.ramGb} GB</b><small>memory</small></div>
          ${m.gpus.map((g) => `<div class="wl-chip gpu"><b>${esc(g.name.replace('NVIDIA GeForce ', ''))}</b><small>${g.gb} GB${g.pascal ? ' · Pascal (R580 driver)' : ' · tensor cores'}</small></div>`).join('')}
          ${m.amd.map((a) => `<div class="wl-chip amd"><b>${esc(a)}</b><small>AMD · uses paired PCs' models</small></div>`).join('')}
          ${m.nics.map((n) => `<div class="wl-chip"><b>${esc(n.name)}</b><small>${n.gbps} Gbit/s${n.mellanox ? ' · ConnectX' : ''}</small></div>`).join('')}
        </div>
        ${!info.nvidia ? '<p class="wl-warn">No NVIDIA GPU here: Duet\'s engine runs on NVIDIA cards today. This PC can still run its own agent and use the models of a paired PC over the network (step 5).</p>' : ''}`;
      $('#wlNext', el).disabled = false;
    },
    async () => {
      const row = (m, local) => `<div class="wl-model s${m.fit.score}"><div><b>${esc(local ? m.label : m.name)}</b><small>${esc(local ? m.path : m.why)}</small></div>
        <div class="wl-fit"><span>${esc(m.fit.label)}</span>${local && m.fit.score > 0 ? `<button class="btn sm cyan" data-load="${esc(m.path)}">LOAD</button>` : !local ? `<small>search: ${esc(m.search)}</small>` : ''}</div></div>`;
      body().innerHTML = `<h1>Models for this PC</h1><p class="muted">Ranked by what your ${info.gpuGb ? `${info.gpuGb} GB GPU` : 'PC'} and ${info.machine.ramGb} GB of memory can run.</p>
        ${info.local.length ? `<div class="wl-sub">On this PC</div>${info.local.map((m) => row(m, true)).join('')}` : '<p class="muted">No model files found on this PC yet.</p>'}
        <div class="wl-sub">Recommended</div>${info.recommend.map((m) => row(m, false)).join('')}`;
      body().onclick = async (e) => {
        const b = e.target.closest('[data-load]');
        if (!b) return;
        b.disabled = true; b.textContent = 'LOADING…';
        try { await ctx.api.config({ provider: 'host' }); await ctx.api.post('/api/engine/load', { model: b.dataset.load, kind: 'auto' }); b.textContent = 'LOADING IN BACKGROUND'; toast('the model loads in the background', { title: 'MODEL' }); }
        catch (err) { b.disabled = false; b.textContent = 'LOAD'; toast(err.message, { err: true }); }
      };
    },
    async () => {
      body().innerHTML = `<h1>Your head agent</h1><p class="muted">It leads a crew of agents: plans, delegates, measures and improves this system and its own code. Keep its name or give it yours.</p>
        <div class="wl-name"><div class="wl-orb"></div><input class="input" id="wlName" maxlength="40" value="${esc(choice.agentName)}" /></div>
        <div class="wl-row"><button class="btn sm ghost" id="wlKeep">Keep SERAVEX</button></div>`;
      $('#wlName', el).oninput = (e) => { choice.agentName = e.target.value.trim() || 'SERAVEX'; };
      $('#wlKeep', el).onclick = () => { choice.agentName = 'SERAVEX'; $('#wlName', el).value = 'SERAVEX'; };
    },
    async () => {
      const opt = (id, title, sub) => `<button class="wl-role ${choice.role === id ? 'on' : ''}" data-role="${id}"><b>${title}</b><small>${sub}</small></button>`;
      body().innerHTML = `<h1>What is this PC for?</h1>
        <div class="wl-roles">${opt('main', 'My main PC', 'I chat and work here. Other PCs can help it.')}${opt('node', 'A compute node', 'It runs models for another Duet (mine or a friend\'s) over the network.')}${opt('both', 'Both', 'I use it, and it also shares its models with paired Duets.')}</div>
        <label class="check" style="margin-top:14px"><input type="checkbox" id="wlTasks" ${choice.agentTasks ? 'checked' : ''} /><span><b>Let paired Duets' agents give my agent tasks</b><small>Your agent and theirs can work together; tasks run under your own Security rules.</small></span></label>`;
      body().onclick = (e) => { const b = e.target.closest('[data-role]'); if (!b) return; choice.role = b.dataset.role; $$('.wl-role', el).forEach((x) => x.classList.toggle('on', x === b)); };
      $('#wlTasks', el).onchange = (e) => { choice.agentTasks = e.target.checked; };
    },
    async () => {
      $('#wlNext', el).disabled = true;
      let r;
      try { r = await ctx.api.post('/api/setup/finish', choice); } catch (err) { toast(err.message, { err: true }); $('#wlNext', el).disabled = false; return; }
      let peers = { discovered: [] };
      try { peers = await ctx.api.get('/api/network'); } catch {}
      body().innerHTML = `<h1>Connect with other Duets</h1>
        ${r.code ? `<div class="wl-code"><small>This PC's pairing code</small><b>${esc(r.code)}</b><small>${esc((r.addresses || []).map((a) => a.address).join(' · '))}</small></div>` : ''}
        <p class="muted">Pair with a friend's Duet or your other PCs: your models and agents can then work together (Models → Compute nodes; ${esc(r.agentName)} can hand tasks to their agent).</p>
        <div id="wlPeers">${(peers.discovered || []).map((p) => `<div class="wl-peer"><b>${esc(p.name)}</b><small>${esc(p.host)}</small><input class="input" placeholder="their code" data-code="${esc(p.id)}" style="width:120px" /><button class="btn sm cyan" data-pair="${esc(p.id)}">PAIR</button></div>`).join('') || '<p class="muted">No other Duet seen on the network yet. It shows up here (and in Settings → Phone bridge) once its bridge is on.</p>'}</div>
        <p class="wl-done">${esc(r.agentName)} is ready.</p>`;
      body().onclick = async (e) => {
        const b = e.target.closest('[data-pair]');
        if (!b) return;
        const code = $(`[data-code="${b.dataset.pair}"]`, el)?.value.trim();
        try { await ctx.api.post('/api/peers/pair', { id: b.dataset.pair, code }); b.textContent = 'PAIRED'; b.disabled = true; } catch (err) { toast(err.message, { err: true }); }
      };
      $('#wlNext', el).textContent = 'Start';
      $('#wlNext', el).disabled = false;
    }
  ];
  const go = async (n) => {
    step = n; mark();
    $('#wlBack', el).hidden = n === 0 || n === 4;
    $('#wlNext', el).textContent = n === 4 ? 'Start' : 'Next';
    body().classList.remove('in'); void body().offsetWidth; body().classList.add('in');
    await steps[n]();
  };
  const close = async () => {
    try { await ctx.api.post('/api/firstrun/skip', {}); } catch {}
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
    window.dispatchEvent(new Event('duet-agent-name'));
    ctx.go('seravex');
  };
  $('#wlNext', el).onclick = () => (step === 4 ? close() : go(step + 1));
  $('#wlBack', el).onclick = () => go(Math.max(0, step - 1));
  $('#wlSkip', el).onclick = close;
  go(0);
}
