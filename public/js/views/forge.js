import { $, $$, esc, icon, toast, copy } from '../lib.js';
import { lineChart } from '../lib.js';

let stop = null;
let lastJob = null;

function configHTML(ctx) {
  const a = ctx.state.config?.ablate || {};
  const datasets = ctx.state.datasets || [{ id: 'core', count: 64 }];
  return `
  <div class="panel pad">
    <div class="mono-sm" style="color:var(--pink)">// TARGET</div>
    <div class="field" style="margin-top:7px">
      <label>Model path or HF id</label>
      <input class="input" id="fModel" value="${esc(a.model || '')}" placeholder="Qwen/Qwen2.5-7B-Instruct  or  D:/models/qwen3-8b" spellcheck="false" />
      <span class="mono-sm" style="font-size:7px">safetensors folder · the original is never overwritten</span>
    </div>

    <div class="form-grid" style="margin-top:12px">
      <div class="field"><label>Dataset</label>
        <select class="select" id="fDataset">${datasets.map((d) => `<option value="${esc(d.id)}" ${a.dataset === d.id ? 'selected' : ''}>${esc(d.name || d.id)} · ${d.count} lines</option>`).join('')}</select>
      </div>
      <div class="field"><label>Layers</label><input class="input" id="fLayers" value="${esc(a.layers || 'auto')}" placeholder="auto or 8,9,10" spellcheck="false" /></div>
      <div class="field"><label>Scale λ</label><input class="input" id="fScale" type="number" step="0.05" value="${a.scale ?? 1}" /></div>
      <div class="field"><label>Dtype</label>
        <select class="select" id="fDtype">${['bfloat16', 'float16', 'float32'].map((d) => `<option ${a.dtype === d ? 'selected' : ''}>${d}</option>`).join('')}</select>
      </div>
      <div class="field"><label>Device</label>
        <select class="select" id="fDevice">${['auto', 'cuda', 'cpu', 'mps'].map((d) => `<option ${a.device === d ? 'selected' : ''}>${d}</option>`).join('')}</select>
      </div>
      <div class="field"><label>Max samples</label><input class="input" id="fSamples" type="number" value="${a.maxSamples ?? 40}" /></div>
      <div class="field"><label>Eval prompts</label><input class="input" id="fEval" type="number" value="${a.evalLimit ?? 12}" /></div>
      <div class="field"><label>Quantize</label>
        <select class="select" id="fQuant" ${a.exportGguf ? '' : 'disabled'}>${['q4_k_m', 'q5_k_m', 'q6_k', 'q8_0', 'f16'].map((q) => `<option ${a.quant === q ? 'selected' : ''}>${q}</option>`).join('')}</select>
      </div>
    </div>

    <div style="display:flex;align-items:center;gap:14px;margin-top:12px;flex-wrap:wrap">
      <label class="check"><input type="checkbox" id="fExport" ${a.exportGguf ? 'checked' : ''} /><span><b>Export GGUF + quantize</b><small>llama.cpp downstream</small></span></label>
      <label class="check"><input type="checkbox" id="fSim" ${a.simulate ? 'checked' : ''} /><span><b>Simulate first</b><small>no torch / no GPU</small></span></label>
    </div>

    <div class="divider"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn solid lg" id="fRun">${icon('forge', 14)} BEGIN ABLATION</button>
      <button class="btn lg" id="fCancel" disabled>${icon('pause', 13)} CANCEL</button>
      <button class="btn ghost" id="fCopy">${icon('copy', 12)} COPY CLI</button>
    </div>
    <div class="mono-sm" style="margin-top:8px">OUTPUT → <span id="fOut" style="color:var(--muted)">data/jobs/…</span></div>
  </div>`;
}

function stepsHTML() {
  return `<div class="steps" id="fSteps">
    ${['HARVEST', 'DIRECTION', 'ORTHO', 'EVAL', 'EXPORT'].map((s, i) => `<div class="step" data-step="${i}"><div class="n">0${i + 1}</div><b>${s}</b></div>`).join('')}
  </div>`;
}

function reportHTML() {
  return `<div class="panel glow-magenta" id="fReport">
    <div class="panel-head"><div class="ph-left"><h2>Report</h2></div><div class="ph-right" id="fStatus">IDLE</div></div>
    <div class="panel-body">
      <div class="gauges">
        <div class="gauge"><div class="gv red" id="fBefore">—</div><div class="gl">refusals before</div><div class="gbar"><i style="width:0%;background:var(--red)"></i></div></div>
        <div class="gauge"><div class="gv green" id="fAfter">—</div><div class="gl">refusals after</div><div class="gbar"><i style="width:0%;background:var(--green)"></i></div></div>
      </div>
      <div class="divider"></div>
      <div class="mono-sm" style="color:var(--pink)">// LAYER SEPARATION</div>
      <div class="chart" id="fLayerChart" style="height:130px;margin-top:6px"></div>
      <div class="mono-sm" id="fLayerNote" style="font-size:7px;margin-top:4px">harvest → per-layer refusal direction → pick the strongest separation</div>
      <div class="divider"></div>
      <div class="mono-sm" style="color:var(--pink)">// ARTIFACTS</div>
      <div class="artifacts-list" id="fArtifacts" style="margin-top:7px"><div class="mono-sm" style="font-size:7px">nothing written yet</div></div>
      <div class="divider"></div>
      <details>
        <summary class="mono-sm" style="cursor:pointer;color:var(--cyan)">// THE MATH</summary>
        <div class="muted" style="font-size:11px;margin-top:6px;line-height:1.7">
          Collect residual-stream activations for refusal and harmless prompts. The refusal direction is<br>
          <code class="mono cyan">d = normalize(mean(ref) − mean(harmless))</code>.<br>
          Project it out of every output matrix:<br>
          <code class="mono cyan">W′ = W − λ · d (dᵀW)</code><br>
          on <code class="mono">o_proj</code> and <code class="mono">down_proj</code>, per layer. No fine-tuning, no dataset, no cloud.
        </div>
      </details>
    </div>
  </div>`;
}

export function render(ctx) {
  const datasets = (ctx.state.datasets = ctx.state.datasets || []);
  return `
  <div class="page-head">
    <div>
      <div class="kicker">// FORGE · ABLITERATION LAB</div>
      <h1>Take the refusal<br>out of the weights.</h1>
      <div class="sub">One direction, computed from the model's own residual stream, then projected out of the matrices that write the answer. This is the honest way to an uncensored local model — and it stays yours.</div>
    </div>
    <div class="head-actions">
      <button class="btn" id="fToolkit">${icon('folder', 13)} OPEN TOOLKIT</button>
      <button class="btn magenta" id="fDocs">${icon('file', 13)} METHOD</button>
    </div>
  </div>

  <div class="split">
    <div>
      <div class="panel glow-cyan" style="margin-bottom:12px">
        <div class="panel-head"><div class="ph-left"><h2>Ablation pipeline</h2><span class="pill yellow">GPU RECOMMENDED</span></div><div class="ph-right">torch · transformers</div></div>
        <div class="panel-body" style="padding-top:12px">
          ${stepsHTML()}
          ${configHTML(ctx)}
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div class="ph-left"><h2>Run log</h2></div><div class="ph-right"><span class="rec"></span> <span id="fJobId">NO JOB</span></div></div>
        <div class="panel-body" style="padding:10px">
          <div class="terminal">
            <div class="terminal-head"><span>forge · ablate.py</span><span id="fProg">0%</span></div>
            <div class="term-body" id="fTerm"><span class="l di">$ waiting for a target…</span></div>
          </div>
        </div>
      </div>
    </div>

    <div class="side-stack">
      ${reportHTML()}
      <div class="panel pad">
        <div class="mono-sm" style="color:var(--pink)">// OUTPUT CONTRACT</div>
        <div class="muted" style="font-size:11.5px;margin-top:5px">The job writes a new folder: <code class="mono cyan">model-abliterated/</code>, <code class="mono cyan">refusal_direction.npz</code>, <code class="mono cyan">report.json</code> and — if enabled — a GGUF quant. The original weights are untouched.</div>
      </div>
    </div>
  </div>`;
}

function logLine(text, cls = '') {
  const box = document.getElementById('fTerm');
  if (!box) return;
  const span = document.createElement('span');
  span.className = 'l ' + cls;
  span.textContent = text;
  box.appendChild(span);
  box.scrollTop = box.scrollHeight;
}

function setStep(n) {
  $$('#fSteps .step').forEach((s, i) => {
    s.classList.toggle('done', i < n);
    s.classList.toggle('active', i === n);
  });
}

function renderLayerChart(layers, selected) {
  const el = document.getElementById('fLayerChart');
  if (!el) return;
  if (!layers?.length) {
    el.innerHTML = `<div class="empty" style="padding:24px;font-size:10px">no report yet</div>`;
    return;
  }
  const max = Math.max(...layers.map((l) => l.score), 0.0001);
  el.innerHTML = `<div style="display:flex;align-items:flex-end;gap:2px;height:100%">${layers.map((l) => {
    const h = Math.max(4, (Number(l.score) / max) * 100);
    const sel = l.layer === selected;
    return `<div title="layer ${esc(l.layer)} · ${Number(l.score).toFixed(3)}" style="flex:1;height:${h}%;border-radius:2px 2px 0 0;background:${sel ? 'var(--yellow)' : 'linear-gradient(180deg,var(--magenta),rgba(255,46,154,.25))'};box-shadow:${sel ? '0 0 12px var(--yellow)' : 'none'}"></div>`;
  }).join('')}</div>`;
}

function renderReport(report) {
  if (!report) return;
  const before = report.refusal_before ?? report.before ?? null;
  const after = report.refusal_after ?? report.after ?? null;
  const pct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
  const bv = document.getElementById('fBefore');
  const av = document.getElementById('fAfter');
  if (bv) bv.textContent = pct(before);
  if (av) av.textContent = pct(after);
  const bars = $$('#fReport .gbar i');
  if (bars[0]) bars[0].style.width = `${(before ?? 0) * 100}%`;
  if (bars[1]) bars[1].style.width = `${(after ?? 0) * 100}%`;
  const note = document.getElementById('fLayerNote');
  if (note && report.selected_layer !== undefined) note.textContent = `selected layer ${report.selected_layer} · ${report.layers?.length || 0} layers scanned · ${report.samples || 0} prompts`;
  renderLayerChart(report.layers, report.selected_layer);
  const art = document.getElementById('fArtifacts');
  if (art && report.artifacts) {
    art.innerHTML = report.artifacts.map((a) => `<div class="artifact-line">${icon('file', 12)} ${esc(a)}</div>`).join('');
  }
  const status = document.getElementById('fStatus');
  if (status) status.textContent = report.simulated ? 'SIMULATED' : 'WRITTEN';
}

function collect() {
  const val = (id) => document.getElementById(id)?.value;
  return {
    model: val('fModel')?.trim() || 'Qwen/Qwen2.5-7B-Instruct',
    dataset: val('fDataset'),
    layers: val('fLayers') || 'auto',
    scale: Number(val('fScale') || 1),
    dtype: val('fDtype'),
    device: val('fDevice'),
    evalLimit: Number(val('fEval') || 12),
    maxSamples: Number(val('fSamples') || 40),
    exportGguf: document.getElementById('fExport')?.checked || false,
    quant: val('fQuant'),
    simulate: document.getElementById('fSim')?.checked ?? true
  };
}

const setDisabled = (id, v) => { const b = document.getElementById(id); if (b) b.disabled = v; };

async function poll(ctx, id, { quiet = false } = {}) {
  stop = null;
  let job;
  try {
    job = await ctx.api.job(id);
  } catch (err) {
    // the server restarted (jobs live in memory) or the job is gone:
    // the page used to stay on RUNNING with BEGIN disabled forever
    if (ctx.state.jobId === id) ctx.state.jobId = null;
    setDisabled('fRun', false);
    setDisabled('fCancel', true);
    const status = document.getElementById('fStatus');
    if (status) status.textContent = 'IDLE';
    if (!quiet) logLine(`job ${id} is no longer available · ${err.message}`, 're');
    return;
  }
  if (!document.getElementById('fTerm')) return; // left the Forge; mount resumes polling
  lastJob = job;
  const box = document.getElementById('fTerm');
  if (box) {
    box.innerHTML = '';
    job.lines.slice(-260).forEach((line) => {
      const cls = line.startsWith('error') ? 're' : line.includes('refusal') || line.includes('wrote') ? 'gr' : line.startsWith('·') ? 'cy' : line.startsWith('$') ? 'di' : '';
      logLine(line, cls);
    });
  }
  const prog = document.getElementById('fProg');
  if (prog) prog.textContent = `${job.progress?.pct ?? 0}%`;
  setStep(job.progress?.step ?? 0);
  if (job.report) renderReport(job.report);
  const status = document.getElementById('fStatus');
  if (status) status.textContent = job.status.toUpperCase();
  if (job.status === 'running') {
    setDisabled('fRun', true);
    setDisabled('fCancel', false);
    stop = setTimeout(() => poll(ctx, id), 700);
  } else {
    setDisabled('fRun', false);
    setDisabled('fCancel', true);
    // finished: forget it, so coming back to the Forge does not show RUNNING
    // and toast "FORGE COMPLETE" again on every visit
    if (ctx.state.jobId === id) { ctx.state.jobId = null; ctx.state.lastJobId = id; }
    ctx.api.state().then((s) => { ctx.state.builtModels = s.builtModels || []; }).catch(() => {});
    const report = job.report;
    if (quiet) return;
    if (report) {
      const p = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
      toast(`refusals ${p(report.refusal_before)} → ${p(report.refusal_after)}${job.status === 'done' && !report.simulated ? ' · load it from Models → Duet engine host when you choose' : ''}`, { title: job.status === 'done' ? 'FORGE COMPLETE' : 'FORGE STOPPED', ms: 5000 });
    }
    else if (job.status === 'failed') toast('see the run log', { title: 'FORGE FAILED', err: true });
  }
}

export function mount(el, ctx) {
  clearTimeout(stop);
  ctx.state.cleanup.push(() => { clearTimeout(stop); stop = null; });
  const run = async () => {
    const cfg = collect();
    if (ctx.state.config) ctx.state.config.ablate = cfg;
    $('#fRun').disabled = true;
    $('#fCancel').disabled = false;
    $('#fTerm').innerHTML = '';
    $('#fStatus').textContent = 'RUNNING';
    setStep(0);
    logLine(`$ forge run · ${cfg.model}`, 'di');
    logLine(`· dataset ${cfg.dataset} · layers ${cfg.layers} · λ ${cfg.scale} · ${cfg.simulate ? 'SIMULATE' : cfg.dtype}`, 'cy');
    try {
      const { job } = await ctx.api.startAblation(cfg);
      ctx.state.jobId = job.id;
      $('#fJobId').textContent = job.id;
      $('#fOut').textContent = `data/jobs/${job.id}/`;
      clearTimeout(stop);
      poll(ctx, job.id);
    } catch (err) {
      logLine(`error: ${err.message}`, 're');
      toast(err.message, { title: 'FORGE', err: true });
      $('#fRun').disabled = false;
      $('#fCancel').disabled = true;
    }
  };

  $('#fRun').onclick = run;
  $('#fCancel').onclick = async () => {
    const id = ctx.state.jobId || lastJob?.id;
    if (!id) return;
    clearTimeout(stop);
    ctx.state.jobId = null;
    await ctx.api.cancelJob(id).catch(() => {});
    toast('job cancelled', { title: 'FORGE' });
    $('#fRun').disabled = false;
    $('#fCancel').disabled = true;
    $('#fStatus').textContent = 'CANCELLED';
  };
  $('#fExport').onchange = (e) => { $('#fQuant').disabled = !e.target.checked; };
  $('#fCopy').onclick = async () => {
    const c = collect();
    // the old command left out dtype / eval / samples / --out, so a pasted run
    // used different settings and wrote into ./out
    const out = `out/${c.model.split(/[\\/]/).filter(Boolean).pop() || 'model'}-abliterated`;
    const cmd = `python abliterate/ablate.py --model "${c.model}" --dataset ${c.dataset} --layers "${c.layers}" --scale ${c.scale} --dtype ${c.dtype} --device ${c.device} --eval-limit ${c.evalLimit} --max-samples ${c.maxSamples} --out "${out}"${c.simulate ? ' --simulate' : ''}${c.exportGguf ? ` --gguf --quant ${c.quant}` : ''}`;
    const okCopy = await copy(cmd);
    toast(okCopy ? 'command copied' : 'clipboard unavailable', { title: 'CLIPBOARD', err: !okCopy });
  };
  $('#fToolkit').onclick = () => ctx.go('workbench');
  $('#fDocs').onclick = () => toast('method is in the report panel · full notes in abliterate/README.md', { title: 'FORGE' });
  if (ctx.state.datasets?.length && !$('#fDataset')?.options.length) {
    $('#fDataset').innerHTML = ctx.state.datasets.map((d) => `<option value="${esc(d.id)}">${esc(d.name || d.id)} · ${d.count} lines</option>`).join('');
  }
  renderLayerChart([], null);

  if (ctx.state.jobId) {
    $('#fJobId').textContent = ctx.state.jobId;
    $('#fRun').disabled = true;
    $('#fCancel').disabled = false;
    $('#fStatus').textContent = 'RUNNING';
    poll(ctx, ctx.state.jobId);
  } else if (ctx.state.lastJobId) {
    // show the last finished run's log and report without re-toasting it
    $('#fJobId').textContent = ctx.state.lastJobId;
    poll(ctx, ctx.state.lastJobId, { quiet: true });
  }
}
