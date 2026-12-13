// Hardware-aware first-run model choice (src/renderer/hwfit.js). Run: node test/hwfittest.js
const { recommend, firstRunText } = require('../src/renderer/hwfit.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const G = 1024;
const r24 = recommend({ gpu: 'NVIDIA GeForce RTX 3090', vramMiB: 24 * G, ramMiB: 64 * G, threads: 20 });
ok(r24.tier === 'dual' && r24.mode === 'gpu' && r24.helper === true && r24.quant === 'Q4_K_M', '24 GB GPU + 64 GB RAM: 35B on GPU plus CPU helper');
ok(r24.threads === 10, 'threads capped at 10');
ok(recommend({ vramMiB: 12 * G, ramMiB: 32 * G }).tier === 'moe-split', '12 GB GPU + 32 GB RAM: 35B split GPU/RAM, helper off');
ok(recommend({ vramMiB: 12 * G, ramMiB: 16 * G }).tier === 'gpu-mid', '12 GB GPU + 16 GB RAM: 8-9B');
ok(recommend({ vramMiB: 8 * G, ramMiB: 16 * G }).tier === 'gpu-mid', '8 GB GPU: 8-9B');
ok(recommend({ vramMiB: 6 * G, ramMiB: 16 * G }).tier === 'gpu-small', '6 GB GPU: 4B');
const cpu = recommend({ gpu: 'Intel(R) UHD Graphics', vramMiB: 0, ramMiB: 16 * G, threads: 8 });
ok(cpu.tier === 'cpu' && cpu.mode === 'cpu' && cpu.gpuLayers === 0 && cpu.helper === false, 'integrated GPU + 16 GB: CPU fallback, 0 GPU layers, helper off');
ok(cpu.threads === 6, 'CPU threads = cores - 2');
ok(recommend({ ramMiB: 4 * G }).tier === 'none', 'under 8 GB RAM: no local model recommended');
for (const bad of [null, undefined, 42, 'x', {}, { vramMiB: 'NaN', ramMiB: -5 }, { vramMiB: Infinity }, []]) {
  let r; try { r = recommend(bad); } catch (e) { r = null; }
  ok(r && typeof r.message === 'string' && r.message.length > 10, 'never throws on ' + JSON.stringify(bad));
}
ok(/couldn't read/.test(recommend({}).message), 'unknown hardware says so');
ok(/No model is installed yet/.test(firstRunText(cpu)) && /Models/.test(firstRunText(cpu)), 'first-run text says how to download or choose a model');
ok(typeof firstRunText(undefined) === 'string', 'first-run text never throws');
ok(!/[<>]/.test(firstRunText(recommend({ gpu: '<img src=x onerror=alert(1)>', vramMiB: 8 * G, ramMiB: 16 * G }))), 'GPU name is not echoed into the text (no HTML)');
console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
