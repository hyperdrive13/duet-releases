import { $, esc, icon, toast, lookName } from './lib.js';

let timer = null;
let seconds = 7;

export async function maybeFirstRun(ctx) {
  let boot;
  try { boot = await ctx.api.bootstrap(); } catch { return; }
  if (!boot.firstRun) return;
  show(ctx, boot);
}

function envChip(ok, label, extra = '') {
  return `<span class="tag ${ok ? 'on' : 'warn'}">${ok ? '●' : '○'} ${esc(label)}${extra ? ' · ' + esc(extra) : ''}</span>`;
}

function show(ctx, boot) {
  const models = boot.discovered || [];
  const first = models[0]?.path || boot.defaultModel;
  const hasTorch = Boolean(boot.python?.torch);
  const hasCuda = Boolean(boot.python?.cuda);
  const simDefault = !hasTorch || !hasCuda;
  const el = document.createElement('div');
  el.className = 'firstrun';
  el.id = 'firstrun';
  el.innerHTML = `
    <div class="fr-card">
      <div class="fr-top">
        <div class="fr-brand"><span class="brandmark"><svg viewBox="0 0 32 32"><path d="M3 16h5l3-9 5 18 4-12 3 7h6" fill="none" stroke="#0d0b12" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
          <div><b>DUET MATRIX</b><small>first boot · auto build</small></div></div>
        <span class="pill magenta">${esc(lookName())}</span>
      </div>
      <div class="kicker" style="margin-top:16px">// THE APP BUILDS ITS OWN CORE</div>
      <h1>Build the core.</h1>
      <p class="muted">One pass. Duet reads the model's own refusal direction, projects it out of the weights, scores the result, registers the build — then opens the grid with it.</p>

      <div class="fr-form">
        <label class="mono-sm">MODEL TO ABLITERATE</label>
        <input class="input" id="frModel" list="frModels" value="${esc(first)}" spellcheck="false" placeholder="Qwen/Qwen2.5-7B-Instruct or D:\\models\\qwen3-8b" />
        <datalist id="frModels">
          ${models.map((m) => `<option value="${esc(m.path)}">${esc(m.label)} · ${m.sizeGb} GB</option>`).join('')}
        </datalist>
        <div class="fr-hint" id="frHint">${models.length ? `${models.length} local safetensors model${models.length > 1 ? 's' : ''} found. Pick one or type any HF id.` : 'No local safetensors found — the small starter downloads once, or type your model path.'}</div>
      </div>

      <div class="fr-env">
        ${envChip(boot.python?.ok, 'PYTHON', boot.python?.ok ? boot.python.exe?.split(/[\\/]/).pop() : 'not found')}
        ${envChip(hasTorch, 'TORCH', hasTorch ? boot.python.version : 'missing')}
        ${envChip(boot.python?.cuda, 'GPU', boot.python?.gpu ? `${boot.python.gpu} · ${boot.python.gpu_mem} GB` : 'CPU')}
        <span class="tag">${boot.hardware?.ramGb || '—'} GB RAM · ${boot.hardware?.cores || '—'}T</span>
        <span class="tag">${models.length} LOCAL</span>
      </div>
      ${boot.hardware?.gpu ? `<div class="fr-hint" style="margin-top:6px">Detected ${esc(boot.hardware.gpu)} with ${boot.hardware.gpuMem} GB · ${esc(boot.hardware.cpu)}. A 7–8B bf16 build fits in one pass.</div>` : ''}

      <label class="check" style="margin-top:12px" id="frSimWrap">
        <input type="checkbox" id="frSim" ${simDefault ? 'checked' : ''} />
        <span><b>Simulate this pass</b><small id="frSimNote">${hasTorch ? (hasCuda ? 'Real build on the detected GPU. Uncheck to simulate.' : 'torch is CPU-only here — simulated by default. Install the CUDA build for real weights.') : 'Python + torch not found — the build is simulated. Run scripts/install-forge to enable real weights.'}</small></span>
      </label>

      <div class="fr-note" id="frNote">The build writes to the app data folder; the original weights are never touched.</div>

      <div class="fr-actions">
        <button class="btn ghost" id="frSkip">SKIP</button>
        <div class="fr-count"><span class="mono-sm">YOUR CALL</span><b id="frCount">—</b></div>
        <button class="btn solid lg" id="frStart">${icon('forge', 14)} BUILD NOW</button>
      </div>
      <div class="fr-bar"><i id="frBar"></i></div>
    </div>`;
  document.body.appendChild(el);

  const startBtn = $('#frStart', el);
  const modelInput = $('#frModel', el);
  const sim = $('#frSim', el);
  const bar = $('#frBar', el);

  const tick = () => {
    seconds--;
    const c = $('#frCount', el);
    if (c) c.textContent = String(seconds);
    if (bar) bar.style.width = `${100 - (seconds / 7) * 100}%`;
    // nothing starts on its own: the owner chooses the model (and whether to
    // build at all) with BUILD NOW
    if (seconds <= 0) { clearInterval(timer); const c2 = $('#frCount', el); if (c2) c2.textContent = '—'; const lbl = $('.fr-count .mono-sm', el); if (lbl) lbl.textContent = 'WAITING FOR YOU'; }
  };
  const reset = () => {
    clearInterval(timer);
    seconds = 7;
    if (bar) bar.style.width = '0%';
    // no countdown: a build only starts when the owner presses BUILD NOW
  };

  let starting = false;
  const start = async () => {
    clearInterval(timer);
    if (starting) return; // the countdown and a click could both start a build
    starting = true;
    startBtn.disabled = true;
    startBtn.innerHTML = `${icon('refresh', 13)} BUILDING…`;
    const cfg = {
      model: modelInput.value.trim() || boot.defaultModel,
      dataset: 'core',
      layers: 'auto',
      scale: 1,
      dtype: boot.python?.cuda ? 'bfloat16' : 'float32',
      device: boot.python?.cuda ? 'cuda' : 'cpu',
      evalLimit: 8,
      maxSamples: 24,
      exportGguf: false,
      quant: 'q4_k_m',
      simulate: sim.checked
    };
    try {
      const r = await ctx.api.startAblation(cfg, true);
      ctx.state.jobId = r.job.id;
      ctx.state.config = { ...(ctx.state.config || {}), ablate: cfg };
      el.remove();
      ctx.go('forge');
      toast(`building ${cfg.model.split(/[\\/]/).pop()}`, { title: 'AUTO BUILD', ms: 4200 });
    } catch (err) {
      starting = false;
      startBtn.disabled = false;
      startBtn.innerHTML = `${icon('forge', 14)} BUILD NOW`;
      $('#frNote', el).innerHTML = `<span class="red">${esc(err.message)}</span>`;
    }
  };

  $('#frStart', el).onclick = start;
  $('#frSkip', el).onclick = async () => {
    clearInterval(timer);
    el.remove();
    await fetch('/api/firstrun/skip', { method: 'POST' }).catch(() => {});
    toast('first boot skipped · run the Forge any time', { title: 'DUET MATRIX' });
  };
  modelInput.oninput = reset;
  modelInput.onchange = reset;
  sim.onchange = () => {
    reset(); // like the model field: a change restarts the 7 s countdown
    const n = $('#frSimNote', el);
    if (n) n.textContent = sim.checked ? 'No weights are written; the pipeline is exercised in seconds.' : 'Loads the model and rewrites the output matrices. GPU recommended.';
  };
  reset();
}
