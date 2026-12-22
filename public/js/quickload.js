/* One-click model loader: lists the models on this PC (recent first), loads the
   chosen one on the Duet engine host and shows progress until it is ready.
   Loading only ever happens on the owner's click. */
import { $, $$, esc, icon, toast, modal } from './lib.js';

const short = (p) => {
  const s = String(p || '');
  const hf = s.split(/[\\/]/).find((x) => x.startsWith('models--'));   // HF cache: show the repo, not the snapshot hash
  if (hf && !/\.gguf$/i.test(s)) return hf.slice(8).replace('--', '/');
  return s.split(/[\\/]/).filter(Boolean).pop()?.replace(/(-\d+-of-\d+)?\.(gguf|safetensors)$/i, '') || s;
};

export async function openQuickLoad(ctx) {
  modal(`<div class="kicker">// LOAD A MODEL</div>
    <h2 style="margin:4px 0 2px">Pick a model to run</h2>
    <p class="muted" style="margin:0 0 10px">Runs on Duet Core on this PC. Memory is kept.</p>
    <input class="input" id="qlFilter" placeholder="Filter, or paste a file / folder path…" spellcheck="false" style="width:100%;margin-bottom:8px" />
    <div id="qlList" class="ql-list"><div class="muted" style="padding:14px">Looking for models…</div></div>
    <div id="qlState" class="mono-sm" style="margin-top:8px;min-height:14px"></div>
    <div class="m-actions"><button class="btn ghost" id="qlUnload">${icon('pause', 11)} Unload</button><button class="btn ghost" id="qlClose">Close</button></div>`, {
    onMount(card, close) {
      let rows = [];
      const paint = (q = '') => {
        const term = q.trim().toLowerCase();
        const list = rows.filter((r) => !term || (r.label + r.path).toLowerCase().includes(term));
        const custom = /[\\/]/.test(q) ? `<button class="ql-row" data-path="${esc(q.trim())}"><b>${esc(short(q.trim()))}</b><small>${esc(q.trim())}</small><span class="pill cyan">LOAD PATH</span></button>` : '';
        $('#qlList', card).innerHTML = custom + (list.map((r) => `<button class="ql-row" data-path="${esc(r.path)}">
            <b>${esc(r.label)}</b><small>${esc(r.path)}</small>
            <span class="ql-tags">${r.recent ? '<span class="pill cyan">recent</span>' : ''}${r.quant ? `<span class="pill">${esc(r.quant)}</span>` : ''}${r.sizeGb ? `<span class="pill">${r.sizeGb} GB</span>` : ''}</span>
          </button>`).join('') || (custom ? '' : '<div class="muted" style="padding:14px">No models found. Paste a path above.</div>'));
      };
      const load = async (pathv) => {
        $$('.ql-row', card).forEach((b) => b.disabled = true);
        const st = $('#qlState', card);
        st.textContent = `loading ${short(pathv)}…`;
        try {
          if (ctx.state.config?.provider !== 'host') await ctx.api.config({ provider: 'host' }).then((r) => { ctx.state.config = r.state; }).catch(() => {});
          await ctx.api.post('/api/engine/load', { model: pathv, kind: 'auto' });
          const t0 = Date.now();
          for (;;) {
            await new Promise((r) => setTimeout(r, 1000));
            const s = await ctx.api.get('/api/engine');
            const secs = Math.round((Date.now() - t0) / 1000);
            if (s.state === 'ready') { st.textContent = `ready in ${secs}s`; break; }
            if (s.state === 'failed' || s.state === 'idle') throw new Error(s.why || 'the engine stopped');
            const last = (s.log || []).slice(-1)[0] || '';
            st.textContent = `loading ${short(pathv)} · ${secs}s ${last ? '· ' + String(last).slice(0, 90) : ''}`;
            if (secs > 900) throw new Error('still loading after 15 minutes');
          }
          await ctx.refreshHealth?.();
          close();
          toast(`${short(pathv)} is ready`, { title: 'MODEL LOADED' });
          if (ctx.state.view === 'chat') ctx.go('chat');
        } catch (err) {
          st.innerHTML = `<span style="color:var(--red)">load failed: ${esc(err.message)}</span>`;
          $$('.ql-row', card).forEach((b) => b.disabled = false);
        }
      };
      $('#qlList', card).onclick = (e) => { const b = e.target.closest('[data-path]'); if (b && !b.disabled) load(b.dataset.path); };
      $('#qlFilter', card).oninput = (e) => paint(e.target.value);
      $('#qlFilter', card).onkeydown = (e) => { if (e.key === 'Enter') { const b = $('.ql-row', card); if (b) load(b.dataset.path); } };
      $('#qlClose', card).onclick = close;
      $('#qlUnload', card).onclick = async () => { await ctx.api.post('/api/engine/unload', {}).catch(() => {}); await ctx.refreshHealth?.(); toast('model unloaded'); close(); };
      Promise.all([ctx.api.get('/api/engine').catch(() => ({})), ctx.api.get('/api/models/scan').catch(() => ({}))]).then(([eng, scan]) => {
        const seen = new Set();
        for (const r of eng.recent || []) if (r.model && !seen.has(r.model)) { seen.add(r.model); rows.push({ path: r.model, label: short(r.model), quant: r.kind, recent: true }); }
        for (const d of scan.discovered || []) if (!seen.has(d.path)) { seen.add(d.path); rows.push(d); }
        paint($('#qlFilter', card).value);
        $('#qlFilter', card).focus();
      });
    }
  });
}
