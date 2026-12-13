// Hardware tiers: detection with injected hardware (every tier, no GPU, nvidia-smi missing/timing out, old drivers
// without compute_cap), the result's shape, hidden child processes, and tiered defaults that never beat your own
// settings. Run: node test/hardwaretierstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const hw = require(S + 'hardware.js');
const tiers = require(S + 'tiers.js');
const { Store } = require(S + 'store.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hwtier-'));
const GB = 2 ** 30;
const wmiJson = (list, reg = []) => JSON.stringify({ v: list, r: reg });
// A fake runner: answers by command; records every call.
function fakeRun({ smi = null, smiNoCap = null, wmi = null } = {}) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'nvidia-smi') {
      const cap = args[0].includes('compute_cap');
      const ans = cap ? smi : (smiNoCap ?? smi);
      if (ans == null) return { code: -1, stdout: '', error: 'ENOENT' };
      if (typeof ans === 'object') return ans;
      return { code: 0, stdout: ans };
    }
    if (cmd === 'powershell.exe') return wmi == null ? { code: 1, stdout: '' } : { code: 0, stdout: wmi };
    return { code: -1, stdout: '', error: 'ENOENT' };
  };
  return { run, calls };
}
const det = (ram, fr, cpus = 20, platform = 'win32') => hw.createDetector({ run: fr.run, totalmem: () => ram * GB, cpus: () => cpus, platform, now: () => Date.parse('2026-12-12T00:00:00Z') });

(async () => {
  // ---- tiers from numbers ----
  ok(hw.tierOf(63.9, 24) === 'high', 'tier: 24 GB GPU + 64 GB RAM (Windows shows 63.9) is high');
  ok(hw.tierOf(32, 24) === 'mid', 'tier: 24 GB GPU with 32 GB RAM is mid');
  ok(hw.tierOf(16, 8) === 'mid' && hw.tierOf(16, 6) === 'low' && hw.tierOf(16, 2) === 'cpu' && hw.tierOf(8, 0) === 'cpu', 'tier: mid / low / cpu lines');
  ok(hw.vendorOf('NVIDIA GeForce RTX 3090') === 'nvidia' && hw.vendorOf('AMD Radeon RX 7900 XTX') === 'amd' && hw.vendorOf('Intel(R) UHD Graphics 770') === 'intel' && hw.vendorOf('Foo', 'Advanced Micro Devices, Inc.') === 'amd' && hw.vendorOf('Matrox G200') === 'other', 'vendor from the name or AdapterCompatibility');

  // ---- high: a 3090 through nvidia-smi ----
  let fr = fakeRun({ smi: 'NVIDIA GeForce RTX 3090, 24576, 8.6\n', wmi: wmiJson([{ name: 'NVIDIA GeForce RTX 3090', company: 'NVIDIA', ram: 4293918720 }]) });
  let r = await det(63.9, fr).detect();
  ok(r.tier === 'high' && r.bestVramGB === 24 && r.vramGB === 24 && r.gpuVendor === 'nvidia', 'high: 3090 + 64 GB');
  ok(r.gpus.length === 1 && r.gpus[0].source === 'nvidia-smi' && r.gpus[0].computeCap === '8.6', 'high: nvidia-smi wins over WMI for the same card, with compute capability');
  const keys = Object.keys(r).sort().join();
  ok(keys === 'bestVramGB,cpuCores,detectedAt,gpuVendor,gpus,ramGB,tier,vramGB', 'shape: exactly the agreed top-level fields');
  ok(Object.keys(r.gpus[0]).sort().join() === 'computeCap,name,source,vendor,vramGB', 'shape: each GPU has name, vendor, vramGB, computeCap, source');
  ok(r.ramGB === 63.9 && r.cpuCores === 20 && r.detectedAt === '2026-12-12T00:00:00.000Z', 'shape: RAM, cores, time');
  ok(fr.calls.every((c) => c.opts && typeof c.opts.timeout === 'number'), 'every probe has a timeout');

  // ---- old driver: compute_cap unknown → asked again without it ----
  fr = fakeRun({ smi: { code: 2, stdout: 'Field "compute_cap" is not a valid field to query.' }, smiNoCap: 'NVIDIA GeForce GTX 1080, 8192\n' });
  r = await det(32, fr, 8, 'linux').detect();
  ok(fr.calls.filter((c) => c.cmd === 'nvidia-smi').length === 2 && !fr.calls[1].args[0].includes('compute_cap'), 'old driver: retried without compute_cap');
  ok(r.gpus[0].computeCap === null && r.gpus[0].vramGB === 8 && r.tier === 'mid', 'old driver: computeCap null, VRAM still read, tier mid');

  // ---- several GPUs: sorted by VRAM, largest first ----
  fr = fakeRun({ smi: 'NVIDIA GeForce RTX 3060, 12288, 8.6\nNVIDIA GeForce RTX 4090, 24564, 8.9\n', wmi: wmiJson([{ name: 'Intel(R) UHD Graphics 770', company: 'Intel Corporation', ram: 1073741824 }, { name: 'NVIDIA GeForce RTX 4090', company: 'NVIDIA', ram: 4293918720 }]) });
  r = await det(128, fr).detect();
  ok(r.gpus.map((g) => g.name).join('|') === 'NVIDIA GeForce RTX 4090|NVIDIA GeForce RTX 3060|Intel(R) UHD Graphics 770', 'several GPUs: gpus[0] is the largest');
  ok(r.bestVramGB === r.gpus[0].vramGB && r.gpus[0].vendor === 'nvidia' && r.gpuVendor === 'nvidia' && r.gpus[2].source === 'wmi', 'several GPUs: best and vendor from gpus[0]; the Intel one from WMI');

  // ---- nvidia-smi missing: WMI with the registry's 64-bit size (AdapterRAM stops at 4 GB) ----
  fr = fakeRun({ smi: null, wmi: wmiJson([{ name: 'AMD Radeon RX 7900 XTX', company: 'Advanced Micro Devices, Inc.', ram: 4293918720 }, { name: 'Microsoft Basic Display Adapter', company: 'Microsoft', ram: 0 }], [{ name: 'AMD Radeon RX 7900 XTX', mem: 25753026560 }]) });
  r = await det(64, fr).detect();
  ok(fr.calls.filter((c) => c.cmd === 'nvidia-smi').length === 1, 'nvidia-smi missing: not retried');
  ok(r.gpus.length === 1 && r.gpus[0].vendor === 'amd' && r.gpus[0].vramGB === 24 && r.gpus[0].source === 'wmi' && r.gpus[0].computeCap === null, 'nvidia-smi missing: AMD card from WMI with its real VRAM; basic display adapter ignored');
  ok(r.tier === 'high', 'nvidia-smi missing: tier still from the real VRAM');
  fr = fakeRun({ smi: null, wmi: wmiJson([{ name: 'Radeon RX 6600', company: 'Advanced Micro Devices, Inc.', ram: 4293918720 }]) });
  r = await det(32, fr).detect();
  ok(r.gpus[0].vramGB === 4 && r.tier === 'low', 'no registry size: AdapterRAM (capped at 4 GB) is used as a floor');
  const single = await det(32, fakeRun({ smi: null, wmi: JSON.stringify({ v: { name: 'NVIDIA GeForce RTX 3070', company: 'NVIDIA', ram: 4293918720 }, r: { name: 'NVIDIA GeForce RTX 3070', mem: 8589934592 } }) })).detect();
  ok(single.gpus.length === 1 && single.gpus[0].vramGB === 8 && single.gpus[0].vendor === 'nvidia' && single.tier === 'mid', 'PowerShell single object (not a list) is read; NVIDIA via WMI when nvidia-smi is missing');

  // ---- nvidia-smi times out ----
  fr = fakeRun({ smi: { code: -1, stdout: '', timedOut: true, error: 'ETIMEDOUT' }, wmi: wmiJson([{ name: 'NVIDIA GeForce RTX 3060', company: 'NVIDIA', ram: 4293918720 }], [{ name: 'NVIDIA GeForce RTX 3060', mem: 12884901888 }]) });
  r = await det(32, fr).detect();
  ok(fr.calls.filter((c) => c.cmd === 'nvidia-smi').length === 1 && r.gpus[0].vramGB === 12 && r.tier === 'mid', 'nvidia-smi timeout: no retry, WMI fallback');

  // ---- no GPU at all ----
  fr = fakeRun({ smi: null, wmi: wmiJson([]) });
  r = await det(16, fr, 8).detect();
  ok(r.gpus.length === 0 && r.tier === 'cpu' && r.bestVramGB === 0 && r.vramGB === 0 && r.gpuVendor === null, 'no GPU: gpus [], tier cpu, vendor null');
  r = await det(16, fakeRun({ smi: null, wmi: 'garbage' }), 8).detect();
  ok(r.tier === 'cpu' && r.gpus.length === 0, 'unreadable WMI output: treated as no GPU');
  const boom = hw.createDetector({ run: async () => { throw new Error('spawn failed'); }, totalmem: () => 8 * GB, cpus: () => 4, platform: 'win32' });
  r = await boom.detect();
  ok(r.tier === 'cpu' && r.ramGB === 8 && r.cpuCores === 4, 'a runner that throws: detect still answers (cpu fallback)');

  // ---- cache ----
  fr = fakeRun({ smi: 'NVIDIA GeForce RTX 3090, 24576, 8.6\n' });
  const d1 = det(64, fr, 20, 'linux');
  ok(d1.getCached() === null, 'cache: nothing before the first detect');
  await d1.detect(); await d1.detect();
  ok(fr.calls.length === 1, 'cache: the second detect does not probe again');
  await d1.detect({ refresh: true });
  ok(fr.calls.length === 2, 'cache: refresh probes again');
  const c = d1.getCached(); c.tier = 'changed';
  ok(d1.getCached().tier === 'high', 'cache: callers get copies');
  const [p1, p2] = await Promise.all([d1.detect({ refresh: true }), d1.detect({ refresh: true })]);
  ok(fr.calls.length === 3 && p1.tier === p2.tier, 'cache: two detects at once share one probe');
  const cf = path.join(tmp(), 'hardware.json');
  const d2 = det(64, fakeRun({ smi: 'NVIDIA GeForce RTX 3090, 24576, 8.6\n' }), 20, 'linux');
  d2.useCacheFile(cf); await d2.detect();
  const d3 = det(8, fakeRun({}), 4, 'linux');
  ok(d3.useCacheFile(cf).tier === 'high' && d3.getCached().gpus[0].name === 'NVIDIA GeForce RTX 3090', 'cache file: the next start knows the PC before probing');
  ok((await d3.detect()).tier === 'cpu', 'cache file: a loaded cache is replaced by a real probe');

  // ---- no visible windows: the real runner is hidden, no shell, not detached ----
  const seen = [];
  const fakeExec = (cmd, args, opts, cb) => { seen.push({ cmd, args, opts }); setImmediate(() => cb(Object.assign(new Error('nope'), { code: 'ENOENT' }), '')); };
  await hw.createDetector({ execFileImpl: fakeExec, platform: 'win32' }).detect();
  ok(seen.length >= 2 && seen.every((s) => s.opts.windowsHide === true && s.opts.shell === false && !s.opts.detached && s.opts.timeout > 0), 'hidden: every child process has windowsHide, no shell, not detached, a timeout');
  const psCall = seen.find((s) => s.cmd === 'powershell.exe');
  ok(psCall && ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden'].every((a) => psCall.args.includes(a)) && !psCall.args.includes('Bypass'), 'hidden: PowerShell -NoProfile -NonInteractive -WindowStyle Hidden, no policy bypass');
  ok(!seen.some((s) => /^(cmd|cmd\.exe|start)$/i.test(s.cmd)), 'hidden: no cmd or start');
  const src = fs.readFileSync(S + 'hardware.js', 'utf8');
  ok(!/detached\s*:\s*true|shell\s*:\s*true|spawn\(|exec\(\s*['"]/.test(src), 'hidden: hardware.js has no detached or shell processes');

  // ---- tiered defaults ----
  const T = (ram, vram, cores = 16) => tiers.tierDefaults({ ramGB: ram, bestVramGB: vram, cpuCores: cores });
  const hi = T(63.9, 24);
  ok(hi.tier === 'high' && hi.values.localCtx === 65536 && hi.values.localBatch === 2048 && hi.values.localUbatch === 1024 && hi.values.memoryMode === 'full' && hi.values.agentMaxSteps === 50 && hi.values.subAgentSteps === 25 && hi.values.historyClip === 6000 && hi.values.polystrataThreads === 8 && hi.values.polystrataPromptBatch === 1024 && hi.values.helperThreads === 2, 'high: the creator\'s tuned values');
  ok(hi.values.llamaRequest.head.temperature === 0.6 && hi.values.llamaFlags['--kv-unified'] === true && hi.values.localGpuLayers === 'auto', 'high: sampling profiles and server options too');
  const mid = T(32, 12, 12);
  ok(mid.tier === 'mid' && mid.values.localCtx === 32768 && mid.values.memoryMode === 'recall' && mid.values.agentMaxSteps === 0 && JSON.stringify(mid.values.llamaFlags) === '{}' && mid.values.localThreads === 6, 'mid: 32K, stock agent/memory, no creator flags, half the threads');
  ok(T(16, 8).values.localCtx === 16384 && T(16, 8).values.localBatch === 512, 'mid under 12 GB: 16K context, batch 512');
  const low = T(16, 6, 8);
  ok(low.tier === 'low' && low.values.localCtx === 8192 && low.values.localGpuLayers === 'auto', 'low: 8K');
  const cpu = T(8, 0, 4);
  ok(cpu.tier === 'cpu' && cpu.values.localGpuLayers === 0 && cpu.values.localCtx === 4096 && cpu.values.localThreads === 2 && cpu.values.helperThreads === 1 && cpu.values.localMlock === false, 'cpu: GPU layers 0, 4K, threads from the CPU');
  ok(['high', 'mid', 'low', 'cpu'].every((t) => { const v = T(...{ high: [64, 24], mid: [32, 12], low: [16, 6], cpu: [8, 0] }[t]).values; return tiers.TIER_KEYS.every((k) => k in v); }), 'every tier sets every tiered key (reset is always defined)');
  ok(T(64, 24).values.llamaRequest !== T(64, 24).values.llamaRequest && tiers.CREATOR.llamaRequest.head.temperature === 0.6, 'tier values are copies');

  // ---- store: tiered values are defaults; yours win; reset goes to the tier ----
  const fresh = tmp();
  let st = new Store(fresh);
  tiers.applyToStore(st, { ramGB: 8, bestVramGB: 0, cpuCores: 4, tier: 'cpu' });
  ok(st.settings.localGpuLayers === 0 && st.settings.localCtx === 4096 && st.hardwareTier === 'cpu', 'store, new install, no GPU: CPU defaults without crashing');
  st.saveSettings({ localCtx: 8192 });
  ok(st.isUserSet('localCtx') && st.settings.localCtx === 8192, 'store: a value you change is yours');
  st = new Store(fresh); tiers.applyToStore(st, { ramGB: 64, bestVramGB: 24, cpuCores: 20, tier: 'high' });
  ok(st.settings.localCtx === 8192 && st.settings.localBatch === 2048 && st.settings.memoryMode === 'full', 'store: after a restart on a bigger PC your value stays, the rest follow the tier');
  st.saveSettings({ localCtx: null });
  ok(st.settings.localCtx === 65536 && !st.isUserSet('localCtx'), 'store: Back to default (null) restores the tiered default and hands the key back');
  st = new Store(fresh); tiers.applyToStore(st, { ramGB: 16, bestVramGB: 8, cpuCores: 8, tier: 'mid' });
  ok(st.settings.localCtx === 16384, 'store: after the reset the key follows the tier again');
  st.saveSettings({ localThreads: st.settings.localThreads, localGpuLayers: st.settings.localGpuLayers });
  ok(!st.isUserSet('localThreads') && !st.isUserSet('localGpuLayers'), 'store: saving a form with unchanged values does not claim them');
  ok(JSON.parse(fs.readFileSync(path.join(fresh, 'settings-user.json'), 'utf8')).join() === '', 'store: settings-user.json lists the keys you set');

  // An install from before the tiers: values that differ from Duet's stock default are treated as yours.
  const old = tmp();
  const stock = new Store(tmp()).defaults;
  fs.writeFileSync(path.join(old, 'settings.json'), JSON.stringify({ ...stock, moddedMigrated: 1, autonomyMigrated: 1, localCtx: 65536, agentMaxSteps: 50, historyClip: stock.historyClip, memoryMode: 'full' }));
  st = new Store(old); tiers.applyToStore(st, { ramGB: 16, bestVramGB: 8, cpuCores: 8, tier: 'mid' });
  ok(st.settings.localCtx === 65536 && st.settings.agentMaxSteps === 50 && st.settings.memoryMode === 'full', 'old install: your tuned values are kept on any tier');
  ok(st.settings.localUbatch === 512 && st.settings.historyClip === 8000, 'old install: values still at the stock default follow the tier');
  ok(st.isUserSet('localCtx') && !st.isUserSet('localUbatch'), 'old install: inferred once and saved');
  const old2 = new Store(old);
  ok(old2.isUserSet('localCtx') && fs.existsSync(path.join(old, 'settings-user.json')), 'old install: the list survives a restart');
  ok(tiers.applyToStore(st, null) === null && tiers.applyToStore(null, { tier: 'cpu' }) === null, 'applyToStore without hardware or store does nothing');

  // ---- IPC: read-only, validated ----
  const handlers = {}; const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
  const d4 = det(64, fakeRun({ smi: 'NVIDIA GeForce RTX 3090, 24576, 8.6\n' }), 20, 'linux');
  hw.registerIpc(ipc, d4);
  ok(Object.keys(handlers).join() === 'hardware:get', 'ipc: one channel, hardware:get');
  ok((await handlers['hardware:get']({})).tier === 'high' && (await handlers['hardware:get']({}, { refresh: true })).tier === 'high', 'ipc: no options and { refresh: true }');
  const bad = [[{}, 'x'], [{}, { refresh: 'yes' }], [{}, { other: 1 }], [{}, [1]], [{}, {}, {}]];
  ok(bad.every((a) => { try { handlers['hardware:get'](...a); return false; } catch { return true; } }), 'ipc: bad options and extra arguments refused');
  ok(/hardware: \{ get: \(opts\) => ipcRenderer\.invoke\('hardware:get', opts\) \}/.test(fs.readFileSync(S + 'preload.js', 'utf8')), 'preload: hardware.get only (invoke)');
  ok(/require\('\.\/tiers'\)/.test(fs.readFileSync(S + 'main.js', 'utf8')) && /registerIpc\(ipcMain\)/.test(fs.readFileSync(S + 'main.js', 'utf8')), 'main: tiers applied and hardware:get registered at start');

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
