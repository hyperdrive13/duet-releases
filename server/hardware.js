/* Hardware: what this PC is made of, what can be tuned, and the measured speed of every network path to a compute
   node. SERAVEX reads it (hardware_scan), applies an option (hardware_apply) and can undo it (hardware_revert).

   Windows system changes (network card settings, GPU power limit) run elevated: Windows shows its admin prompt and
   nothing changes unless the owner clicks Yes. Every change records the value it replaced, so it can be reverted. */
import { spawn, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { store, audit } from './core.js';
import { runAdmin } from './self.js';
import { nodeLinks, resolvePeer } from './network.js';
import { DMX_HEADER } from './dmx.js';

const hw = store('hardware.json', { scan: null, scannedAt: null, changes: [], links: {} });

const ps = (script, timeoutMs = 60000) => new Promise((resolve) => {
  const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
  let out = '', err = '';
  const t = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: '', err: e.message }); });
  p.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
});

const SCAN = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cs = Get-CimInstance Win32_ComputerSystem
$mem = @(Get-CimInstance Win32_PhysicalMemory)
$os = Get-CimInstance Win32_OperatingSystem
$nics = @(Get-NetAdapter -Physical | ForEach-Object {
  $a = $_
  $adv = @(Get-NetAdapterAdvancedProperty -Name $a.Name | Where-Object { $_.DisplayName } | ForEach-Object {
    [pscustomobject]@{ name = $_.DisplayName; value = $_.DisplayValue; keyword = $_.RegistryKeyword; valid = @($_.ValidDisplayValues); max = $_.NumericParameterMaxValue } })
  $rdma = Get-NetAdapterRdma -Name $a.Name
  $ip = @(Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 | ForEach-Object { $_.IPAddress })
  [pscustomobject]@{ name = $a.Name; desc = $a.InterfaceDescription; status = [string]$a.Status; linkBps = [int64]$a.ReceiveLinkSpeed;
    mtu = $a.MtuSize; mac = $a.MacAddress; driver = $a.DriverVersionString; ifIndex = $a.ifIndex; ips = $ip;
    rdma = [bool]$rdma.Enabled; advanced = $adv }
})
$disks = @(Get-PhysicalDisk | ForEach-Object { [pscustomobject]@{ model = $_.FriendlyName; media = [string]$_.MediaType; bus = [string]$_.BusType; gb = [math]::Round($_.Size / 1GB) } })
$plan = (powercfg /getactivescheme) -join ' '
$video = @(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{ name = $_.Name; vendor = $(if ($_.Name -match 'NVIDIA') { 'nvidia' } elseif ($_.Name -match 'AMD|Radeon') { 'amd' } elseif ($_.Name -match 'Intel') { 'intel' } else { 'other' }); driver = $_.DriverVersion; gb = [math]::Round([double]$_.AdapterRAM / 1GB, 1) } })
[pscustomobject]@{
  cpu = [pscustomobject]@{ name = $cpu.Name.Trim(); cores = $cpu.NumberOfCores; threads = $cpu.NumberOfLogicalProcessors; mhz = $cpu.MaxClockSpeed }
  ram = [pscustomobject]@{ gb = [math]::Round($cs.TotalPhysicalMemory / 1GB); modules = $mem.Count; mhz = ($mem | Measure-Object -Property ConfiguredClockSpeed -Maximum).Maximum }
  os = "$($os.Caption) $($os.Version)"; host = $env:COMPUTERNAME; power = $plan; nics = $nics; disks = $disks; video = $video
} | ConvertTo-Json -Depth 6 -Compress
`;

function nvsmi() {
  return new Promise((resolve) => {
    const q = 'index,name,uuid,driver_version,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw,power.limit,power.max_limit,clocks.sm,clocks.max.sm,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max';
    const p = spawn('nvidia-smi', [`--query-gpu=${q}`, '--format=csv,noheader,nounits'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve([]));
    p.on('close', () => {
      const keys = q.split(',');
      resolve(out.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const v = line.split(',').map((s) => s.trim());
        const o = Object.fromEntries(keys.map((k, i) => [k, v[i]]));
        const num = (k) => Number(o[k]) || 0;
        return { index: num('index'), name: o.name, driver: o.driver_version, memTotalMb: num('memory.total'), memUsedMb: num('memory.used'), util: num('utilization.gpu'),
          temp: num('temperature.gpu'), powerW: num('power.draw'), powerLimitW: num('power.limit'), powerMaxW: num('power.max_limit'), clock: num('clocks.sm'), clockMax: num('clocks.max.sm'),
          pcieGen: num('pcie.link.gen.current'), pcieGenMax: num('pcie.link.gen.max'), pcieWidth: num('pcie.link.width.current'), pcieWidthMax: num('pcie.link.width.max'),
          pascal: /GTX 10|TITAN X|P40|P100|GTX 16/i.test(o.name || '') };
      }));
    });
  });
}

/* Linux: a network card's buffers and interrupt delay, as ethtool prints them (reading needs no admin rights). */
export function parseNic(rings, coalesce) {
  const [most, now] = String(rings).split(/current hardware settings:/i), num = (t, re) => { const m = re.exec(t || ''); return m ? Number(m[1]) : null; };
  return { rx: num(now, /^RX:\s+(\d+)/m), rxMax: num(most, /^RX:\s+(\d+)/m), tx: num(now, /^TX:\s+(\d+)/m), txMax: num(most, /^TX:\s+(\d+)/m),
    usecs: num(coalesce, /^rx-usecs:\s+(\d+)/m), adaptive: /Adaptive RX:\s*on/i.test(coalesce) ? 'on' : /Adaptive RX:\s*off/i.test(coalesce) ? 'off' : null };
}
function nicTune(name) {
  const ask = (flag) => { const r = spawnSync('ethtool', [flag, name], { encoding: 'utf8', timeout: 3000 }); return r.status === 0 ? r.stdout : ''; };
  const g = ask('-g'), c = ask('-c');
  return g || c ? parseNic(g, c) : null;
}

/* Linux (headless compute node): the same picture from /proc and /sys. */
function linuxScan() {
  const rd = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
  const cpus = os.cpus();
  const nics = [];
  for (const n of (() => { try { return fs.readdirSync('/sys/class/net'); } catch { return []; } })()) {
    if (n === 'lo') continue;
    const d = `/sys/class/net/${n}`;
    const speed = Number(rd(`${d}/speed`)) || 0;
    const drv = (() => { try { return fs.readlinkSync(`${d}/device/driver`).split('/').pop(); } catch { return ''; } })();
    const ips = (os.networkInterfaces()[n] || []).filter((a) => a.family === 'IPv4').map((a) => a.address);
    nics.push({ name: n, desc: drv || 'network card', status: rd(`${d}/operstate`) === 'up' ? 'Up' : 'Disconnected', linkBps: speed > 0 ? speed * 1e6 : 0, mtu: Number(rd(`${d}/mtu`)) || 0, mac: rd(`${d}/address`), driver: drv, ips, rdma: fs.existsSync(`${d}/device/infiniband`), advanced: [], tune: drv ? nicTune(n) : null, mellanox: /mlx/i.test(drv) });
  }
  let video = [];
  try { video = execSync('lspci', { encoding: 'utf8', timeout: 3000 }).split('\n').filter((l) => /VGA|3D controller|Display/i.test(l)).map((l) => ({ name: l.split(': ').pop(), vendor: /nvidia/i.test(l) ? 'nvidia' : /amd|ati|radeon/i.test(l) ? 'amd' : /intel/i.test(l) ? 'intel' : 'other' })); } catch {}
  const cores = new Set(cpus.map((_, i) => rd(`/sys/devices/system/cpu/cpu${i}/topology/thread_siblings_list`) || i)).size;
  let disks = [];
  try { disks = fs.readdirSync('/sys/block').filter((b) => /^(nvme|sd|vd)/.test(b)).map((b) => ({ model: rd(`/sys/block/${b}/device/model`) || b, media: rd(`/sys/block/${b}/queue/rotational`) === '1' ? 'HDD' : 'SSD', bus: b.startsWith('nvme') ? 'NVMe' : '', gb: Math.round(Number(rd(`/sys/block/${b}/size`)) * 512 / 2 ** 30) })); } catch {}
  return { video, cpu: { name: cpus[0]?.model || 'cpu', cores, threads: cpus.length, mhz: cpus[0]?.speed || 0 }, ram: { gb: Math.round(os.totalmem() / 1e9) }, os: `${os.type()} ${os.release()}`, host: os.hostname(), power: rd('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor') || 'n/a', nics, disks };
}

let scanning = null;
export async function scan() {
  if (scanning) return scanning;
  scanning = (async () => {
    const [r, gpus] = await Promise.all([process.platform === 'win32' ? ps(SCAN) : Promise.resolve({ code: 1, out: '' }), nvsmi()]);
    let base = {};
    if (process.platform !== 'win32') base = linuxScan();
    else try { base = JSON.parse(r.out || '{}'); } catch { base = { error: (r.err || r.out).slice(0, 300) }; }
    for (const n of base.nics || []) {
      n.mellanox = Boolean(n.mellanox) || /mellanox|connectx|nvidia.*connectx/i.test(n.desc || '');
      n.linkGbps = Math.round((n.linkBps || 0) / 1e8) / 10;
      n.advanced = (n.advanced || []).map((a) => ({ ...a, valid: Array.isArray(a.valid) ? a.valid : a.valid ? [a.valid] : [] }));
    }
    hw.value.scan = { ...base, gpus, nodes: nodeLinks() };
    hw.value.scannedAt = new Date().toISOString();
    hw.save();
    return hw.value.scan;
  })();
  try { return await scanning; } finally { scanning = null; }
}
setTimeout(() => scan().catch(() => {}), 4000).unref();
setInterval(() => scan().catch(() => {}), 5 * 60_000).unref();

const adv = (nic, re) => (nic.advanced || []).find((a) => re.test(a.name));
const pick = (valid, re) => valid.find((v) => re.test(v));

/* Every tuning option, worked out from the last scan: what it is, why, current value, recommended value, status. */
export function options(s = hw.value.scan) {
  if (!s) return [];
  const out = [];
  const add = (o) => out.push({ admin: true, risk: 'low', ...o, status: o.current === o.target ? 'applied' : o.target == null ? 'n/a' : 'available' });
  // power plan
  if (process.platform === 'win32') {
    const plan = /Ultimate Performance|High performance/i.test(s.power || '') ? 'High performance' : (s.power || '').match(/\(([^)]+)\)/)?.[1] || 'unknown';
    add({ id: 'power_plan', group: 'System', title: 'Power plan: High performance', why: 'CPU cores stay at full clock: fewer stalls feeding the GPU and the network.', target: 'High performance', current: plan, admin: false, scope: 'system' });
  } else if (s.power && s.power !== 'n/a') add({ id: 'cpu_governor', group: 'System', title: 'CPU governor: performance', why: 'CPU cores stay at full clock: fewer stalls feeding the GPU and the network.', target: 'performance', current: s.power, scope: 'system' });
  // network cards
  if (process.platform !== 'win32') for (const n of s.nics || []) {
    if (n.status === 'Up' && n.linkBps >= 1e10) add({ id: 'nic_mtu', group: 'Network', scope: n.name, target: '9000', current: String(n.mtu), title: `Jumbo MTU 9000 on ${n.name}`, why: 'Bigger packets for 10/25 GbE (set the same on the other end).', risk: 'medium' });
    const t = n.tune; if (!t || (n.status !== 'Up' && !n.mellanox)) continue;
    const till = ' Lasts until the PC restarts.';
    if (t.rx && t.rxMax) add({ id: 'nic_rxbuf', group: 'Network', scope: n.name, target: String(t.rxMax), current: String(t.rx), title: `Largest receive buffers on ${n.name}`, why: 'Fewer dropped packets during big transfers. The link drops for a moment.' + till });
    if (t.tx && t.txMax) add({ id: 'nic_txbuf', group: 'Network', scope: n.name, target: String(t.txMax), current: String(t.tx), title: `Largest send buffers on ${n.name}`, why: 'Keeps the 10/25 GbE pipe full on long transfers. The link drops for a moment.' + till });
    if (t.usecs != null) add({ id: 'nic_intmod', group: 'Network', scope: n.name, target: t.adaptive ? 'off 0' : '0', current: t.adaptive ? `${t.adaptive} ${t.usecs}` : String(t.usecs), title: `Low-latency interrupts on ${n.name}`, why: 'Turns interrupt moderation off: each small DMX/1 message is handled at once, for a little more CPU work.' + till });
  }
  for (const n of process.platform === 'win32' ? s.nics || [] : []) {
    if (n.status !== 'Up' && !n.mellanox) continue;
    const label = `${n.name} (${n.desc})`;
    const jumbo = adv(n, /jumbo/i);
    if (jumbo) add({ id: 'nic_jumbo', target: pick(jumbo.valid, /9014|9000|9216/) || jumbo.valid[jumbo.valid.length - 1], current: jumbo.value, group: 'Network', scope: n.name, prop: jumbo.name,
      title: `Jumbo frames on ${n.name}`, why: 'Bigger packets: up to 6x fewer packets for model and tensor traffic. Set it on BOTH ends of the link (and the switch) or the link stalls.', risk: 'medium', label });
    const rss = adv(n, /^receive side scaling$/i);
    if (rss) add({ id: 'nic_rss', target: pick(rss.valid, /enabled/i) || 'Enabled', current: rss.value, group: 'Network', scope: n.name, prop: rss.name, title: `Receive Side Scaling on ${n.name}`, why: 'Spreads network work over several CPU cores.', label });
    const im = adv(n, /interrupt moderation$/i);
    if (im) add({ id: 'nic_intmod', target: pick(im.valid, /disabled/i), current: im.value, group: 'Network', scope: n.name, prop: im.name, title: `Low-latency interrupts on ${n.name}`, why: 'Turns interrupt moderation off: each small DMX/1 message is handled at once (lower round trip, a little more CPU).', label });
    const rb = adv(n, /receive buffers/i);
    const top = (a) => (a.max != null && a.max !== '' ? String(a.max) : a.valid.map(Number).filter((x) => Number.isFinite(x) && x > 0).sort((x, y) => y - x)[0]?.toString());
    if (rb && top(rb)) add({ id: 'nic_rxbuf', target: top(rb), current: rb.value, group: 'Network', scope: n.name, prop: rb.name, title: `Largest receive buffers on ${n.name}`, why: 'Fewer dropped packets during big transfers.', label });
    const tb = adv(n, /send buffers|transmit buffers/i);
    if (tb && top(tb)) add({ id: 'nic_txbuf', target: top(tb), current: tb.value, group: 'Network', scope: n.name, prop: tb.name, title: `Largest send buffers on ${n.name}`, why: 'Keeps the 10/25 GbE pipe full on long transfers.', label });
    if (n.mellanox) add({ id: 'nic_rdma', target: 'True', current: String(Boolean(n.rdma)).replace(/^./, (c) => c.toUpperCase()), group: 'Network', scope: n.name, title: `RDMA on ${n.name} (ConnectX)`, why: 'Lets the card move data without the CPU (RoCE). Used by SMB Direct today; Duet links use TCP until an RDMA path is built.', label });
  }
  for (const v of (s.video || []).filter((x) => x.vendor === 'amd')) out.push({ id: 'gpu_amd', group: 'GPU', scope: v.name, title: `AMD graphics: ${v.name}`, why: "Duet Core's GPU engine runs on NVIDIA today (an AMD/HIP backend is on the build list). This PC can still run its own agent and use models on a paired NVIDIA PC over the network.", status: 'info', admin: false });
  // GPUs
  for (const g of s.gpus || []) {
    if (g.powerMaxW && g.powerLimitW < g.powerMaxW) add({ id: 'gpu_power', target: String(g.powerMaxW), current: String(g.powerLimitW), group: 'GPU', scope: String(g.index), title: `GPU ${g.index} power limit to the maximum (${g.powerMaxW} W)`, why: 'Long prompts are compute-bound: a higher limit holds the boost clock. More heat and fan noise.', risk: 'medium' });
    else if (g.powerMaxW) add({ id: 'gpu_power', target: String(g.powerMaxW), current: String(g.powerLimitW), group: 'GPU', scope: String(g.index), title: `GPU ${g.index} power limit at maximum`, why: 'Already at its highest allowed limit.' });
    if (g.pcieWidthMax && g.pcieWidth < g.pcieWidthMax) out.push({ id: 'gpu_pcie', group: 'GPU', scope: String(g.index), title: `GPU ${g.index} runs at PCIe x${g.pcieWidth} (can do x${g.pcieWidthMax})`, why: 'Expert reads from RAM go over PCIe: move the card to a full-width slot.', status: 'manual', admin: false, current: `x${g.pcieWidth}`, target: `x${g.pcieWidthMax}` });
    if (g.pascal) out.push({ id: 'gpu_pascal', group: 'GPU', scope: String(g.index), title: `GPU ${g.index} is a Pascal card (${g.name})`, why: 'Needs an R580-branch NVIDIA driver; Duet uses its dp4a kernels there (no tensor cores).', status: 'info', admin: false });
  }
  return out;
}

export function commandFor(o) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  if (process.platform !== 'win32') {
    const word = (v) => { if (!/^[\w.:@-]+$/.test(String(v))) throw new Error('unexpected value: ' + v); return v; };   // these go into a root shell
    if (o.id === 'nic_mtu') return { admin: 'sudo', cmd: `ip link set dev ${word(o.scope)} mtu ${Number(o.target)}`, revert: (prev) => `ip link set dev ${word(o.scope)} mtu ${Number(prev)}` };
    if (o.id === 'nic_rxbuf' || o.id === 'nic_txbuf') { const set = (v) => `ethtool -G ${word(o.scope)} ${o.id === 'nic_rxbuf' ? 'rx' : 'tx'} ${Number(v)}`; return { admin: 'sudo', cmd: set(o.target), revert: set }; }
    if (o.id === 'nic_intmod') { const set = (v) => { const m = /^(?:(on|off) )?(\d+)$/.exec(String(v)); if (!m) throw new Error('unexpected value: ' + v); return `ethtool -C ${word(o.scope)}${m[1] ? ` adaptive-rx ${m[1]}` : ''}${m[1] === 'on' ? '' : ` rx-usecs ${m[2]}`}`; }; return { admin: 'sudo', cmd: set(o.target), revert: set }; }
    if (o.id === 'cpu_governor') { const set = (v) => `for g in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do echo ${word(v)} > "$g"; done`; return { admin: 'sudo', cmd: set(o.target), revert: set }; }
    if (o.id === 'gpu_power') return { admin: 'sudo', cmd: `nvidia-smi -i ${Number(o.scope)} -pl ${Number(o.target)}`, revert: (prev) => `nvidia-smi -i ${Number(o.scope)} -pl ${Number(prev)}` };
    return null;
  }
  if (o.id === 'power_plan') return { admin: false, cmd: 'powercfg /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', revert: (prev) => (/balanced/i.test(prev) ? 'powercfg /setactive 381b4222-f694-41f0-9685-ff5bb260df2e' : null) };
  if (o.id === 'nic_rdma') return { admin: true, cmd: `Enable-NetAdapterRdma -Name ${q(o.scope)}`, revert: () => `Disable-NetAdapterRdma -Name ${q(o.scope)}` };
  if (o.id.startsWith('nic_')) return { admin: true, cmd: `Set-NetAdapterAdvancedProperty -Name ${q(o.scope)} -DisplayName ${q(o.prop)} -DisplayValue ${q(o.target)}`, revert: (prev) => `Set-NetAdapterAdvancedProperty -Name ${q(o.scope)} -DisplayName ${q(o.prop)} -DisplayValue ${q(prev)}` };
  if (o.id === 'gpu_power') return { admin: true, cmd: `nvidia-smi -i ${Number(o.scope)} -pl ${Number(o.target)}`, revert: (prev) => `nvidia-smi -i ${Number(o.scope)} -pl ${Number(prev)}` };
  return null;
}

const runPlain = (cmd) => ps(cmd, 120000).then((r) => `exit ${r.code}\n${(r.out || r.err || '').slice(0, 2000)}`);
const runSudo = (cmd) => new Promise((resolve) => {
  const p = spawn('sudo', ['-n', 'sh', '-c', cmd]);
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('error', (e) => resolve(`exit -1\n${e.message}`));
  p.on('close', (code) => resolve(`exit ${code}\n${out.slice(0, 1500)}`));
}).then((r) => (/^exit 0/.test(r) || !/^exit -1|password|sudo:/i.test(r) ? r : runAdmin(cmd, 180)));      // no passwordless sudo: the desktop's own password window

/* Applies one option (id + scope, e.g. nic_jumbo on "Ethernet 3"). Records the value it replaces. */
export async function apply(id, scope, actor = 'owner') {
  const s = hw.value.scan || await scan();
  const o = options(s).find((x) => x.id === id && (scope == null || String(x.scope) === String(scope)));
  if (!o) return { ok: false, text: `no option ${id}${scope ? ` for ${scope}` : ''} · hardware_scan lists them` };
  if (o.status === 'applied') return { ok: true, text: `${o.title}: already ${o.current}` };
  const c = commandFor(o);
  if (!c) return { ok: false, text: `${o.title} is a manual change (${o.why})` };
  const out = c.admin === 'sudo' ? await runSudo(c.cmd) : c.admin ? await runAdmin(c.cmd, 180) : await runPlain(c.cmd);
  const ok = /^exit 0/.test(out) && !/declined/.test(out);
  const rec = { id: 'hc_' + Date.now().toString(36), at: new Date().toISOString(), option: o.id, scope: o.scope, title: o.title, from: o.current, to: o.target, ok, actor, out: out.slice(0, 400) };
  hw.value.changes.unshift(rec);
  hw.value.changes = hw.value.changes.slice(0, 100);
  hw.save();
  audit(actor, 'hardware change', `${o.title}: ${o.current} -> ${o.target} · ${ok ? 'ok' : 'failed'}`);
  await scan();
  return { ok, text: `${o.title}: ${o.current} -> ${o.target} · ${ok ? 'applied' : 'NOT applied'}\n${out.slice(0, 600)}`, change: rec };
}

export async function revert(changeId, actor = 'owner') {
  const rec = hw.value.changes.find((c) => c.id === changeId) || hw.value.changes.find((c) => c.ok && !c.reverted);
  if (!rec) return { ok: false, text: 'no change to revert' };
  const o = { id: rec.option, scope: rec.scope, prop: (options().find((x) => x.id === rec.option && String(x.scope) === String(rec.scope)) || {}).prop, target: rec.to };
  const c = commandFor(o);
  const cmd = c?.revert(rec.from);
  if (!cmd) return { ok: false, text: `cannot undo ${rec.title} automatically (it was ${rec.from})` };
  const out = c.admin === 'sudo' ? await runSudo(cmd) : c.admin ? await runAdmin(cmd, 180) : await runPlain(cmd);
  const ok = /^exit 0/.test(out);
  if (ok) { rec.reverted = new Date().toISOString(); hw.save(); }
  audit(actor, 'hardware revert', `${rec.title}: back to ${rec.from} · ${ok ? 'ok' : 'failed'}`);
  await scan();
  return { ok, text: `${rec.title}: back to ${rec.from} · ${ok ? 'reverted' : 'NOT reverted'}\n${out.slice(0, 400)}` };
}

/* Throughput and round trip of every network path to a node (DMX/1 bulk download of `mb` MB on each path). */
export async function linkTest(nodeId, mb = 64) {
  const n = nodeLinks().find((x) => x.id === nodeId) || nodeLinks()[0];
  if (!n) return { ok: false, text: 'no compute node is paired' };
  const p = resolvePeer(n.id);
  const results = [];
  for (const path of n.paths) {
    const base = `http://${path.host}:${n.port}`;
    try {
      const t0 = performance.now();
      await fetch(`${base}/duet/hello`, { signal: AbortSignal.timeout(2000) });
      const rtt = performance.now() - t0;
      const t1 = performance.now();
      const r = await fetch(`${base}/dmx/1/bulk?mb=${mb}`, { headers: { [DMX_HEADER]: p.token }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error(`node answered ${r.status} (older Duet without the bulk test?)`);
      let bytes = 0;
      for await (const chunk of r.body) bytes += chunk.length;
      const s = (performance.now() - t1) / 1000;
      results.push({ host: path.host, rttMs: Math.round(rtt * 10) / 10, mbps: Math.round((bytes * 8) / s / 1e6), MBps: Math.round(bytes / s / 1e6) });
    } catch (err) { results.push({ host: path.host, error: err.message }); }
  }
  hw.value.links[n.id] = { at: new Date().toISOString(), name: n.name, results };
  hw.save();
  audit('system', 'link test', `${n.name} · ${results.map((r) => r.error ? `${r.host} failed` : `${r.host} ${r.mbps} Mbit/s`).join(' · ')}`);
  return { ok: true, text: `${n.name}: ${results.map((r) => r.error ? `${r.host}: ${r.error}` : `${r.host}: ${r.mbps} Mbit/s (${r.MBps} MB/s), round trip ${r.rttMs} ms`).join('\n')}`, results };
}

/* Fast refresh for the UI gauges: GPUs only (nvidia-smi), plus the node links' live state. */
export async function live() { return { gpus: await nvsmi(), nodes: nodeLinks(), at: Date.now() }; }

export const publicHardware = () => ({ scan: hw.value.scan, scannedAt: hw.value.scannedAt, options: options(), changes: hw.value.changes.slice(0, 30), links: hw.value.links });

export function hardwareBrief() {
  const s = hw.value.scan;
  if (!s) return 'hardware: not scanned yet (hardware_scan)';
  const gp = (s.gpus || []).map((g) => `GPU${g.index} ${g.name} ${Math.round(g.memTotalMb / 1024)} GB PCIe${g.pcieGen} x${g.pcieWidth} ${g.powerLimitW}/${g.powerMaxW} W`).join('; ');
  const nics = (s.nics || []).map((n) => `${n.name}${n.mellanox ? ' [ConnectX]' : ''} ${n.status} ${n.linkGbps} Gbit/s MTU ${n.mtu}`).join('; ');
  return `This machine (${s.host}): ${s.cpu?.name} ${s.cpu?.cores}c/${s.cpu?.threads}t · ${s.ram?.gb} GB RAM · ${gp} · network: ${nics} · ${s.os}`;
}
