/* Engine reactor: live telemetry from Duet Core in the top bar (decode speed ring, prompt speed, draft
   acceptance, VRAM, experts in VRAM). Click cycles UI effects: full -> balanced -> minimal. Polls only while
   the window is visible. */
const FX = ['balanced', 'full', 'minimal'];
const R = 15, CIRC = 2 * Math.PI * R;

export function mountHud(api) {
  const host = document.querySelector('.topbar .tb-right');
  if (!host || document.getElementById('reactor')) return;
  const fx = localStorage.getItem('duet.fx') || 'balanced';
  document.documentElement.dataset.fx = fx;
  const el = document.createElement('button');
  el.id = 'reactor';
  el.className = 'reactor mono';
  el.title = 'Duet Core telemetry · click: UI effects';
  el.innerHTML = `
    <svg viewBox="0 0 40 40" class="rx-ring" aria-hidden="true">
      <circle cx="20" cy="20" r="${R}" class="rx-track"/>
      <circle cx="20" cy="20" r="${R}" class="rx-val" stroke-dasharray="0 ${CIRC}"/>
      <circle cx="20" cy="20" r="4" class="rx-core"/>
    </svg>
    <span class="rx-main"><b id="rxTps">—</b><small>tok/s</small></span>
    <span class="rx-cols">
      <span><i>PROMPT</i><b id="rxPp">—</b></span>
      <span><i>DRAFT</i><b id="rxAcc">—</b></span>
      <span><i>VRAM</i><b id="rxVram">—</b></span>
      <span><i>FX</i><b id="rxFx">${fx}</b></span>
    </span>`;
  host.prepend(el);
  el.onclick = () => {
    const next = FX[(FX.indexOf(document.documentElement.dataset.fx || 'balanced') + 1) % FX.length];
    document.documentElement.dataset.fx = next;
    localStorage.setItem('duet.fx', next);
    el.querySelector('#rxFx').textContent = next;
  };
  const ring = el.querySelector('.rx-val');
  let busyUntil = 0, shown = null;
  const tick = async () => {
    if (document.hidden) return;
    try {
      const t = await api.get('/api/engine/telemetry');
      const ready = t.state === 'ready';
      el.dataset.state = t.state || 'idle';
      const last = t.core?.last;
      if (last && (last.out_tokens ?? 99) >= 16) shown = last.decode_tps;          // a reply of a few words says nothing about the speed
      const tps = shown ?? last?.decode_tps ?? 0;
      el.querySelector('#rxTps').textContent = ready && last ? String(Math.round(tps)) : (ready ? '0' : t.state === 'loading' ? '…' : 'off');
      el.querySelector('#rxPp').textContent = last ? `${Math.round(last.prompt_tps)}/s` : '—';
      el.querySelector('#rxAcc').textContent = last?.draft_accept != null ? `${Math.round(last.draft_accept * 100)}%` : '—';
      const c = t.core;
      el.querySelector('#rxVram').textContent = c ? `${c.vram_used_gb}/${Math.round(c.vram_total_gb)}G` : '—';
      const frac = Math.max(0, Math.min(1, tps / 300));
      ring.setAttribute('stroke-dasharray', `${(frac * CIRC).toFixed(1)} ${CIRC.toFixed(1)}`);
      el.title = c ? `${c.engine || 'Duet Core'} · ${c.name}\nexperts in VRAM ${c.expert_slots}/${c.experts_total} · swapped ${c.swapped ?? 0}\n${c.notes || ''}\nclick: UI effects (${document.documentElement.dataset.fx})` : 'no model loaded';
      if (last && Date.now() / 1000 - last.at < 2) busyUntil = Date.now() + 1500;
      el.classList.toggle('hot', Date.now() < busyUntil || document.body.classList.contains('gen'));
    } catch { el.dataset.state = 'down'; }
  };
  tick();
  setInterval(() => { if (!document.hidden) tick(); }, 2000);
  document.addEventListener('visibilitychange', tick);
}
