/* The live strip: one line under the title of Memory, Matrix and Evolution that shows, while the panel is open,
   what the engine is doing right now, how the memory strands are growing and how evolution is scoring.
   A segment flashes when its value changes. Polls only while one of those panels is open and the window is visible.
   Uses app.js globals ($, esc, api, state) and models-ui.js (shortModel). Names start with "ls". */
'use strict';

const LS_DIALOGS = ['brain', 'matrixDlg', 'evolveDlg'];
const lsLast = {};
let lsBusy = false;

function lsMount() {
  for (const id of LS_DIALOGS) {
    const head = document.querySelector(`#${id} .brain-head`);
    if (!head || head.querySelector('.live-strip')) continue;
    const el = document.createElement('div');
    el.className = 'live-strip';
    el.setAttribute('aria-live', 'off');
    el.innerHTML = '<span class="lss" data-seg="engine"><i class="lsd"></i><b>Engine</b><em>…</em></span>'
      + '<span class="lss" data-seg="memory"><i class="lsd"></i><b>Memory</b><em>…</em></span>'
      + '<span class="lss" data-seg="evolve"><i class="lsd"></i><b>Evolution</b><em>…</em></span>';
    head.querySelector('h2')?.after(el);
  }
}

function lsSet(seg, text, mode) {
  const changed = lsLast[seg] !== undefined && lsLast[seg] !== text;
  lsLast[seg] = text;
  document.querySelectorAll(`.live-strip [data-seg="${seg}"]`).forEach((s) => {
    s.querySelector('em').innerHTML = text;
    s.dataset.mode = mode || '';
    if (changed) { s.classList.remove('flash'); void s.offsetWidth; s.classList.add('flash'); }
  });
}

// force: a panel was just opened, so fill it in even if Windows reports the window as covered (it is in use).
async function lsTick(force = false) {
  if (lsBusy || (document.hidden && !force) || !LS_DIALOGS.some((id) => document.getElementById(id)?.open)) return;
  lsBusy = true;
  try {
    const [eng, mem, ev] = await Promise.all([
      api.control.live().catch(() => null), api.strand.stats().catch(() => null), api.evolve.status().catch(() => null)]);
    // Engine: PolyStrata or llama-server.
    if (eng?.running) {
      const name = esc(shortModel(eng.model || ''));
      const tok = eng.kind === 'polystrata' ? eng.tokS : Number(/llamacpp:predicted_tokens_seconds\s+([\d.]+)/.exec(eng.metrics || '')?.[1]) || null;
      const busy = eng.kind === 'polystrata' ? eng.busy > 0 : (eng.slots || []).some?.((x) => x.is_processing);
      lsSet('engine', `${name}${busy ? ` · ${esc(eng.phase || 'working')}${tok ? ` · ${Math.round(tok)} tok/s` : ''}` : ' · ready'}${eng.reuse != null ? ` · cache ${Math.round(eng.reuse * 100)}%` : ''}`, busy ? 'busy' : 'on');
    } else lsSet('engine', eng?.starting ? 'loading the model…' : 'off', eng?.starting ? 'busy' : 'off');
    // Memory: the two strands.
    if (mem) {
      const h = mem.helix || {};
      lsSet('memory', `${mem.memories} memories · ${h.episodes || 0} episodes · ${h.pairs || 0} pairs${mem.passes ? ` · ${mem.passes} passes` : ''}`, 'on');
    }
    // Evolution: score, live trials, what is running.
    if (ev) {
      const sc = ev.score == null ? '–' : Math.round(ev.score * 100);
      const trials = [...(ev.rules || []), ...(ev.tunes || [])].filter((x) => x.status === 'trial').length;
      const run = ev.busy || ev.teachersRunning;
      lsSet('evolve', `${ev.mode === 'off' ? 'off' : `score ${sc}`} · ${trials} on trial · ${ev.active?.rules || 0} rules${run ? ' · running' : ''}`, run ? 'busy' : ev.mode === 'off' ? 'off' : 'on');
    }
  } finally { lsBusy = false; }
}

lsMount();
setInterval(lsTick, 2500);
for (const id of LS_DIALOGS) {
  const d = document.getElementById(id);
  if (!d) continue;
  new MutationObserver(() => { if (d.open) lsTick(true); }).observe(d, { attributes: true, attributeFilter: ['open'] });
}
api.onTurnEvent((ev) => { if (['brain-changed', 'evolve-changed', 'local-state', 'memory-activity', 'turn-done'].includes(ev.type)) lsTick(); });
