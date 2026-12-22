/* Welcome / setup for a new install (yours or a friend's): scan the PC, recommend models that fit it, name the head
   agent, choose this PC's role (main PC, compute node, or both), and connect with other Duets. */
import { scan } from './hardware.js';
import { saveSettings, settings as mindSettings } from './mind.js';
import { setLan, pairInfo } from './network.js';
import { audit } from './core.js';

const CATALOG = [
  { name: 'Qwen3.6 35B-A3B (MoE) · Q4_K_M', gb: 22, moe: true, search: 'Qwen3.6-35B-A3B GGUF Q4_K_M', why: 'Best all-round: only 3B parameters work per token, 200+ tok/s on a 24 GB card; on smaller cards its experts spill to RAM and it still runs well.' },
  { name: 'Qwen3.6 27B · Q4_K_M', gb: 17, moe: false, search: 'Qwen3.6-27B GGUF Q4_K_M', why: 'Strong dense model for 20-24 GB cards.' },
  { name: 'Qwen3.5 4B · Q4_K_M', gb: 2.7, moe: false, search: 'Qwen3.5-4B GGUF Q4_K_M', why: 'Small and fast: 6-8 GB cards (GTX 1070/1080), agents, compute nodes.' }
];

function fit(gb, moe, gpu, ram, nvidia) {
  if (!nvidia) return { score: 0, label: 'needs an NVIDIA GPU here · or use a paired PC\'s models over the network' };
  if (gb <= gpu - 1.5) return { score: 3, label: 'fits on your GPU · full speed' };
  if (moe && gpu >= 6 && gb <= gpu + ram * 0.7) return { score: 2, label: 'runs with RAM helping · good speed (MoE)' };
  if (!moe && gb <= gpu + ram * 0.5) return { score: 1, label: 'runs, slowly · part of it in RAM' };
  return { score: 0, label: 'too big for this PC · run it on a paired PC instead' };
}

export async function setupInfo(discover) {
  const s = await scan();
  const gpus = s.gpus || [];
  const gpu = gpus.length ? Math.max(...gpus.map((g) => g.memTotalMb / 1024)) : 0;
  const ram = s.ram?.gb || 0;
  const nvidia = gpus.length > 0;
  const amd = (s.video || []).filter((v) => v.vendor === 'amd').map((v) => v.name);
  const local = (discover() || []).map((m) => {
    const moe = /a\d+b|moe|mixtral|-a3b/i.test(`${m.label} ${m.path}`);
    return { ...m, moe, fit: fit(Number(m.sizeGb) || 0, moe, gpu, ram, nvidia) };
  }).sort((a, b) => b.fit.score - a.fit.score || (b.sizeGb || 0) - (a.sizeGb || 0));
  const recommend = CATALOG.map((c) => ({ ...c, fit: fit(c.gb, c.moe, gpu, ram, nvidia) })).sort((a, b) => b.fit.score - a.fit.score || b.gb - a.gb);
  return {
    machine: { host: s.host, cpu: s.cpu, ramGb: ram, os: s.os, gpus: gpus.map((g) => ({ name: g.name, gb: Math.round(g.memTotalMb / 1024), pascal: g.pascal })), amd, video: s.video || [],
      nics: (s.nics || []).filter((n) => n.status === 'Up').map((n) => ({ name: n.name, gbps: n.linkGbps, mellanox: n.mellanox })) },
    gpuGb: Math.round(gpu), nvidia, local: local.slice(0, 12), recommend,
    agentName: mindSettings().agent_name || 'SERAVEX'
  };
}

/* role: main | node | both. A node (or both) turns on the network bridge and lets paired PCs load models here. */
export async function setupFinish({ agentName, role = 'main', agentTasks = false }) {
  const name = String(agentName || 'SERAVEX').trim().slice(0, 40) || 'SERAVEX';
  const node = role === 'node' || role === 'both';
  saveSettings({ agent_name: name, node_remote_load: node, peer_agent_tasks: Boolean(agentTasks) || node });
  let net = pairInfo();
  if (node && !net.lan.enabled) net = await setLan(true);
  audit('owner', 'setup', `agent ${name} · role ${role}`);
  return { agentName: name, role, code: node ? net.code : null, addresses: net.addresses, lan: net.lan };
}
