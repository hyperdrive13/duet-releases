/* Hardware: a live, animated map of this PC and its network (GPU gauges, network cards, links to compute nodes with
   packets flowing at the measured speed) and every tuning option, with apply / revert. */
import { $, $$, esc, icon, toast } from '../lib.js';

let liveTimer = null;

export function render() {
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// HARDWARE · SCAN & TUNE</div>
      <h1>Hardware</h1>
      <div class="sub">What this PC is made of, how fast every network path is, and every setting SERAVEX can tune. System changes ask for your admin password or approval first; every change can be reverted.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="hwScan">${icon('refresh', 13)} SCAN</button>
      <button class="btn cyan" id="hwLink">${icon('wave', 13)} TEST NETWORK LINKS</button>
      <button class="btn magenta" id="hwSx">${icon('play', 13)} LET SERAVEX OPTIMIZE</button>
    </div>
  </div>
  <div class="panel hw-map-panel"><div id="hwMap" class="hw-map"><div class="muted" style="padding:30px">Scanning…</div></div></div>
  <div class="hw-gpus" id="hwGpus"></div>
  <div class="hw-cols">
    <div class="panel"><div class="panel-head"><div class="ph-left"><h2>Tuning options</h2><span class="pill" id="hwCount">…</span></div></div><div class="panel-body" id="hwOpts"></div></div>
    <div class="side-stack">
      <div class="panel"><div class="panel-head"><div class="ph-left"><h2>Network cards</h2></div></div><div class="panel-body" id="hwNics"></div></div>
      <div class="panel"><div class="panel-head"><div class="ph-left"><h2>Changes</h2></div></div><div class="panel-body" id="hwChanges"></div></div>
    </div>
  </div>`;
}

const ring = (pct, label, sub, hue) => {
  const C = 2 * Math.PI * 34, v = Math.max(0, Math.min(100, pct || 0));
  return `<div class="hw-ring ${v > 50 ? 'hot' : ''}" style="--h:${hue}">
    <svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="34" class="bg"/><circle cx="40" cy="40" r="34" class="fg" stroke-dasharray="${(v / 100) * C} ${C}"/></svg>
    <b>${esc(label)}</b><small>${esc(sub)}</small></div>`;
};

/* The topology: this PC in the middle, its network cards, and a link to every compute node. Packets move along each
   link at a speed set by the measured throughput (faster link: faster, denser packets). */
function mapSvg(s, links) {
  const W = 1000, H = 300, cx = 500, cy = 150;
  const nics = (s.nics || []).filter((n) => n.status === 'Up' || n.mellanox).slice(0, 4);
  const nodes = s.nodes || [];
  let svg = `<svg viewBox="0 0 ${W} ${H}" class="hw-svg" preserveAspectRatio="xMidYMid meet"><defs>
    <radialGradient id="hwGlow"><stop offset="0" stop-color="var(--cyan)" stop-opacity=".55"/><stop offset="1" stop-color="var(--cyan)" stop-opacity="0"/></radialGradient></defs>
    <circle cx="${cx}" cy="${cy}" r="95" fill="url(#hwGlow)" class="hw-breathe"/>`;
  // network cards on the left, stacked
  nics.forEach((n, i) => {
    const y = 60 + i * (180 / Math.max(1, nics.length - 1 || 1));
    const x = 250;
    const up = n.status === 'Up';
    svg += `<path d="M ${cx - 70} ${cy} C ${cx - 140} ${cy}, ${x + 80} ${y}, ${x + 50} ${y}" class="hw-wire ${up ? 'up' : 'down'}"/>
      <g class="hw-chip ${n.mellanox ? 'cx' : ''}"><rect x="${x - 70}" y="${y - 20}" width="120" height="40" rx="9"/>
      <text x="${x - 10}" y="${y - 3}" text-anchor="middle">${esc(n.mellanox ? 'ConnectX ' + n.name : n.name)}</text>
      <text x="${x - 10}" y="${y + 12}" text-anchor="middle" class="t2">${up ? `${n.linkGbps} Gbit/s · MTU ${n.mtu}` : esc(n.status)}</text></g>`;
  });
  // compute nodes on the right
  nodes.slice(0, 4).forEach((n, i) => {
    const y = 60 + i * (180 / Math.max(1, Math.min(4, nodes.length) - 1 || 1));
    const x = 790;
    const lt = links[n.id]?.results || [];
    n.paths.forEach((pth, k) => {
      const r = lt.find((z) => z.host === pth.host);
      const mbps = r?.mbps || 0;
      const dur = mbps ? Math.max(0.35, 3.5 - Math.log10(mbps + 1)) : 3;   // faster link: faster packets
      const id = `hwp${i}_${k}`;
      const yo = y + (k - (n.paths.length - 1) / 2) * 12;
      svg += `<path id="${id}" d="M ${cx + 70} ${cy} C ${cx + 150} ${cy}, ${x - 120} ${yo}, ${x - 70} ${yo}" class="hw-wire ${pth.up ? 'up' : pth.up === false ? 'down' : ''}"/>`;
      if (pth.up) for (let q = 0; q < (mbps > 5000 ? 4 : mbps > 500 ? 3 : 2); q++) svg += `<circle r="3.2" class="hw-pkt"><animateMotion dur="${dur}s" begin="${(q * dur) / 3}s" repeatCount="indefinite"><mpath href="#${id}"/></animateMotion></circle>`;
      svg += `<text x="${(cx + x) / 2 + 20}" y="${yo - 6 + (k ? 18 : 0)}" class="hw-lbl">${esc(pth.host)} ${r?.mbps ? `· ${r.mbps} Mbit/s` : pth.rtt ? `· ${pth.rtt} ms` : ''}</text>`;
    });
    svg += `<g class="hw-chip node ${n.online ? 'on' : ''}"><rect x="${x - 70}" y="${y - 24}" width="150" height="48" rx="11"/>
      <text x="${x + 5}" y="${y - 5}" text-anchor="middle">${esc(n.name)}</text>
      <text x="${x + 5}" y="${y + 12}" text-anchor="middle" class="t2">${n.status ? esc(`${n.status.model || 'no model'} · ${n.status.tps || 0} tok/s`) : n.online ? 'online' : 'offline'}</text></g>`;
  });
  if (!nodes.length) svg += `<text x="790" y="${cy}" text-anchor="middle" class="hw-lbl">no compute node paired yet</text>`;
  // this PC
  const g = (s.gpus || [])[0];
  svg += `<g class="hw-core"><rect x="${cx - 70}" y="${cy - 52}" width="140" height="104" rx="16"/>
    <text x="${cx}" y="${cy - 26}" text-anchor="middle" class="t1">${esc(s.host || 'this PC')}</text>
    <text x="${cx}" y="${cy - 8}" text-anchor="middle" class="t2">${esc((s.cpu?.name || '').replace(/\(R\)|\(TM\)|CPU|@.*$/g, '').trim().slice(0, 22))}</text>
    <text x="${cx}" y="${cy + 8}" text-anchor="middle" class="t2">${s.ram?.gb || '?'} GB RAM</text>
    ${(s.gpus || []).map((x, i) => `<text x="${cx}" y="${cy + 24 + i * 14}" text-anchor="middle" class="t3">${esc(x.name.replace('NVIDIA GeForce ', ''))}</text>`).join('')}</g></svg>`;
  return svg;
}

export function mount(el, ctx) {
  let data = null;
  const paint = () => {
    if (!data?.scan) return;
    const s = data.scan;
    $('#hwMap').innerHTML = mapSvg(s, data.links || {});
    paintGpus(s.gpus || []);
    const opts = data.options || [];
    $('#hwCount').textContent = `${opts.filter((o) => o.status === 'available').length} to apply · ${opts.filter((o) => o.status === 'applied').length} applied`;
    const groups = [...new Set(opts.map((o) => o.group))];
    $('#hwOpts').innerHTML = groups.map((gname) => `<div class="hw-group">${esc(gname)}</div>` + opts.filter((o) => o.group === gname).map((o) => `
      <div class="hw-opt ${o.status}">
        <div class="hw-opt-main"><b>${esc(o.title)}</b><small>${esc(o.why || '')}</small>
          ${o.current != null || o.target != null ? `<span class="hw-val">${esc(String(o.current ?? '?'))} <i>→</i> ${esc(String(o.target ?? '?'))}</span>` : ''}</div>
        <div class="hw-opt-act"><span class="pill ${o.status === 'applied' ? 'cyan' : o.status === 'available' ? 'magenta' : ''}">${esc(o.status)}</span>
          ${o.status === 'available' ? `<button class="btn sm" data-apply="${esc(o.id)}" data-scope="${esc(String(o.scope ?? ''))}">${o.admin ? 'APPLY (ADMIN)' : 'APPLY'}</button>` : ''}</div>
      </div>`).join('')).join('') || '<div class="muted">No options found.</div>';
    $('#hwNics').innerHTML = (s.nics || []).map((n) => `<div class="hw-nic ${n.status === 'Up' ? 'up' : ''}"><span class="led"></span><b>${esc(n.name)}</b> ${n.mellanox ? '<span class="pill magenta">ConnectX</span>' : ''}<small>${esc(n.desc)} · ${n.status === 'Up' ? `${n.linkGbps} Gbit/s · MTU ${n.mtu}` : esc(n.status)}${n.ips?.length ? ` · ${esc(n.ips.join(', '))}` : ''}</small></div>`).join('') || '<div class="muted">none</div>';
    $('#hwChanges').innerHTML = (data.changes || []).map((c) => `<div class="hw-change"><b>${esc(c.title)}</b><small>${esc(c.from)} → ${esc(c.to)} · ${c.ok ? 'ok' : 'failed'}${c.reverted ? ' · reverted' : ''} · ${esc(c.at.slice(0, 16).replace('T', ' '))}</small>${c.ok && !c.reverted ? `<button class="btn sm ghost" data-revert="${esc(c.id)}">REVERT</button>` : ''}</div>`).join('') || '<div class="muted">No changes yet.</div>';
  };
  const paintGpus = (gpus) => {
    $('#hwGpus').innerHTML = gpus.map((g) => `<div class="panel hw-gpu"><div class="hw-gpu-name">${esc(g.name)} <small>PCIe ${g.pcieGen}.0 x${g.pcieWidth} · driver ${esc(g.driver || '')}</small></div>
      <div class="hw-rings">${ring(g.util, `${g.util}%`, 'load', 190)}${ring((g.memUsedMb / Math.max(1, g.memTotalMb)) * 100, `${(g.memUsedMb / 1024).toFixed(1)}G`, `of ${Math.round(g.memTotalMb / 1024)} GB`, 300)}${ring((g.powerW / Math.max(1, g.powerLimitW)) * 100, `${Math.round(g.powerW)}W`, `limit ${Math.round(g.powerLimitW)}`, 50)}${ring((g.temp / 90) * 100, `${Math.round(g.temp)}°`, 'temp', g.temp > 75 ? 0 : 140)}${ring((g.clock / Math.max(1, g.clockMax)) * 100, `${g.clock}`, 'MHz', 260)}</div></div>`).join('') || '<div class="panel pad muted">No NVIDIA GPU found.</div>';
  };
  const load = async () => { try { data = await ctx.api.get('/api/hardware'); if (!data.scan) data = await ctx.api.post('/api/hardware/scan', {}); paint(); } catch (err) { toast(err.message, { title: 'HARDWARE', err: true }); } };
  const busy = (b, on, text) => { b.disabled = on; if (text) b.dataset.label ||= b.innerHTML; b.innerHTML = on ? text : b.dataset.label || b.innerHTML; };
  $('#hwScan').onclick = async () => { const b = $('#hwScan'); busy(b, true, 'SCANNING…'); try { data = await ctx.api.post('/api/hardware/scan', {}); paint(); } catch (err) { toast(err.message, { err: true }); } busy(b, false); };
  $('#hwLink').onclick = async () => {
    const b = $('#hwLink'); busy(b, true, 'TESTING…');
    try { const r = await ctx.api.post('/api/hardware/linktest', { mb: 128 }); data = r.hardware; paint(); toast(r.text, { title: 'LINK TEST', ms: 8000 }); }
    catch (err) { toast(err.message, { title: 'LINK TEST', err: true }); }
    busy(b, false);
  };
  $('#hwSx').onclick = async () => {
    try {
      await ctx.api.post('/api/seravex/ask', { text: 'Hardware pass: hardware_scan, then link_test if a node is paired. Pick the hardware and engine options most likely to raise speed for this machine and network, apply them one at a time (hardware_apply / engine_tune), measure with engine_bench (and link_test for network changes), keep what helps, revert what does not, and write each result to the journal.' });
      toast('SERAVEX is optimizing · watch it on the SERAVEX screen', { title: 'HEAD AGENT' });
      ctx.go('seravex');
    } catch (err) { toast(err.message, { err: true }); }
  };
  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-apply]'), r = e.target.closest('[data-revert]');
    if (a) {
      a.disabled = true; a.textContent = 'APPLYING…'; a.closest('.hw-opt')?.classList.add('working');
      try { const res = await ctx.api.post('/api/hardware/apply', { option: a.dataset.apply, scope: a.dataset.scope || null }); data = res.hardware; paint(); toast(res.text.split('\n')[0], { title: 'APPLIED' }); }
      catch (err) { toast(err.message, { title: 'NOT APPLIED', err: true }); load(); }
    }
    if (r) {
      r.disabled = true;
      try { const res = await ctx.api.post('/api/hardware/revert', { change: r.dataset.revert }); data = res.hardware; paint(); toast(res.text.split('\n')[0], { title: 'REVERTED' }); }
      catch (err) { toast(err.message, { title: 'REVERT', err: true }); load(); }
    }
  });
  clearInterval(liveTimer);
  liveTimer = setInterval(async () => {
    if (!document.body.contains(el) || !$('#hwGpus')) return clearInterval(liveTimer);
    if (document.hidden) return;
    try { const l = await ctx.api.get('/api/hardware/live'); if (data?.scan) { data.scan.gpus = l.gpus; data.scan.nodes = l.nodes; paintGpus(l.gpus); } } catch {}
  }, 3000);
  ctx.state.cleanup.push(() => clearInterval(liveTimer));
  load();
}
