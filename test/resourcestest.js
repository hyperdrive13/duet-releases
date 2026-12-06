// Resource economics (directive section 21): a background budget (about 10% while a creator is active, up to 100%
// idle), backpressure on low memory, heat and CPU, and measured cost per job. Run: node test/resourcestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { Resources, defaultSample } = require(S + 'resources.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const MIN = 60000;

(async () => {
  let t = 1e9, active = true;
  let sample = { cpu: 0.2, freeRamGB: 20, totalRamGB: 64, gpuTempC: 60, vramFreeMB: 8000 };
  const settings = { bgTargetActive: 10, bgTargetIdle: 100, bgMinFreeRamGB: 4, bgMaxGpuTempC: 85 };
  const r = new Resources({ now: () => t, sample: async () => sample, getSettings: () => settings, isActive: () => active, cacheMs: 0 });

  let a = await r.admit('evaluator');
  ok(a.ok && a.target === 0.1, 'active creator, nothing running in the background: admitted against a 10% target');

  // 2 minutes of background work in a 10-minute window while active = 20% > 10%
  let end = r.track('evaluator'); t += 2 * MIN; end();
  a = await r.admit('objective');
  ok(!a.ok && /budget/.test(a.reason) && Math.abs(r.duty() - 0.2) < 1e-9, `over the active budget: refused (${a.reason})`);
  active = false;
  a = await r.admit('objective');
  ok(a.ok && a.target === 1, 'idle: up to 100%, admitted');
  active = true;
  t += 10 * MIN;
  ok(Math.abs(r.duty()) < 1e-9 && (await r.admit('objective')).ok, 'the window slides: old work no longer counts');

  // a job still running counts too
  end = r.track('memory loop'); t += 1.5 * MIN;
  ok(Math.abs(r.duty() - 0.15) < 1e-9 && !(await r.admit('evolve')).ok, 'a job still running counts toward the budget');
  end();

  // backpressure
  active = false; t += 20 * MIN;
  sample = { ...sample, freeRamGB: 2 };
  a = await r.admit('objective');
  ok(!a.ok && /memory/.test(a.reason), `low memory: refused even when idle (${a.reason})`);
  sample = { ...sample, freeRamGB: 20, gpuTempC: 90 };
  a = await r.admit('objective');
  ok(!a.ok && /GPU/.test(a.reason), 'GPU too hot: refused');
  sample = { ...sample, gpuTempC: null, cpu: 0.97 };
  active = true;
  a = await r.admit('objective');
  ok(!a.ok && /CPU/.test(a.reason), 'CPU saturated while a creator is active: refused');
  sample = { ...sample, cpu: 0.2 };
  ok((await r.admit('objective')).ok, 'no GPU sensor (null) does not block');

  // measured cost per job kind
  const st = r.status();
  ok(st.jobs.some((j) => j.kind === 'evaluator' && j.ms === 2 * MIN) && st.byKind.evaluator.n === 1 && st.byKind.evaluator.ms === 2 * MIN, 'every job is measured (time per kind)');
  ok(st.target === 0.1 && st.active === true && typeof st.duty === 'number' && st.sample.freeRamGB === 20, 'status for the panel: target, duty, last sample');

  // settings change the targets
  settings.bgTargetActive = 50;
  ok((await r.admit('x')).target === 0.5, 'the active target comes from settings');

  // a sampler failure never blocks Duet
  const r2 = new Resources({ now: () => t, sample: async () => { throw new Error('no wmi'); }, getSettings: () => ({}), isActive: () => false, cacheMs: 0 });
  ok((await r2.admit('x')).ok, 'a sampler failure does not block background work');

  // the real sampler returns numbers on this machine
  const real = await defaultSample();
  ok(real.freeRamGB > 0 && real.totalRamGB > 0 && real.cpu >= 0 && real.cpu <= 1, `real sample: ${real.freeRamGB.toFixed(1)}/${real.totalRamGB.toFixed(1)} GB free, CPU ${(real.cpu * 100).toFixed(0)}%, GPU ${real.gpuTempC ?? 'n/a'} °C`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
