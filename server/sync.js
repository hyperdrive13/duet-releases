/* Memory sync between the owner's installations (spec §8). Off until the owner turns it on (Matrix → Memory →
   "Sync memory with paired Duets") on both PCs. Each installation pulls the other's changes since the last revision
   it saw over the paired DMX/1 link; nothing is pushed, so an offline PC simply catches up when it is back (its own
   changes wait in its database: the "offline queue" is the revision counter). Scopes: shared + project, and
   owner-private only when the owner also allows it. Installation, session, agent-private and system memory never leave. */
import { audit, store } from './core.js';
import { memoryChanges, applyRemote, memoryConflicts, syncRev, installationId } from './memory.js';
import { pairedPeers, resolvePeer } from './network.js';
import { DMX_HEADER } from './dmx.js';
import { settings as mindSettings } from './mind.js';

const st = store('sync.json', { peers: {} });
let timer = null, running = false;

export function syncScopes(s = mindSettings()) {
  return ['shared', 'project', ...(s.memory_sync_private ? ['owner_private'] : [])];
}

/* Served to a paired peer: GET /dmx/1/memory/changes?since=N */
export function serveChanges(since, s = mindSettings()) {
  if (!s.memory_sync) { const e = new Error('memory sync is off on this Duet · its owner turns on Matrix → Memory → "Sync memory with paired Duets"'); e.status = 403; throw e; }
  return memoryChanges(Number(since) || 0, syncScopes(s), 500);
}

export async function syncPeer(id, fetchImpl = fetch) {
  const p = resolvePeer(id);
  if (!p || !p.baseUrl) throw new Error('peer not reachable');
  const rec = st.value.peers[id] || (st.value.peers[id] = { rev: 0, lastSync: '', ok: null, error: null, totals: {} });
  const started = new Date().toISOString();
  const sum = { added: 0, updated: 0, forgotten: 0, superseded: 0, conflicts: 0, rejected: 0, same: 0 };
  let more = true, rounds = 0;
  try {
    while (more && rounds++ < 40) {
      const r = await fetchImpl(`${p.baseUrl}/dmx/1/memory/changes?since=${rec.rev}`, { headers: { [DMX_HEADER]: p.token }, signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      if (j.installation && j.installation === installationId()) throw new Error('that peer is this installation');
      const res = applyRemote(j.records || [], p.name || id, rec.lastSync);
      for (const k of Object.keys(sum)) sum[k] += res[k] || 0;
      rec.rev = Number(j.rev) || rec.rev;           // the cursor only moves after the batch is applied
      more = Boolean(j.more);
    }
    rec.lastSync = started; rec.ok = new Date().toISOString(); rec.error = null; rec.name = p.name;
    for (const k of Object.keys(sum)) rec.totals[k] = (rec.totals[k] || 0) + sum[k];
    st.save();
    if (sum.added || sum.updated || sum.forgotten || sum.conflicts) audit('sync', 'memory sync', `${p.name || id}: +${sum.added} ~${sum.updated} -${sum.forgotten} conflicts ${sum.conflicts}`);
    return sum;
  } catch (err) {
    rec.error = err.message; rec.failedAt = new Date().toISOString(); st.save();
    throw err;
  }
}

export async function syncAll() {
  if (running || !mindSettings().memory_sync) return { skipped: true };
  running = true;
  const out = {};
  try {
    for (const p of pairedPeers()) {
      if (!p.online) { out[p.id] = { offline: true }; continue; }
      try { out[p.id] = await syncPeer(p.id); } catch (err) { out[p.id] = { error: err.message }; }
    }
  } finally { running = false; }
  return out;
}

export function syncStatus() {
  const s = mindSettings();
  return { enabled: Boolean(s.memory_sync), private: Boolean(s.memory_sync_private), scopes: syncScopes(s), installation: installationId(), rev: syncRev(),
    peers: pairedPeers().map((p) => ({ id: p.id, name: p.name, online: p.online, ...(st.value.peers[p.id] || {}) })), conflicts: memoryConflicts() };
}

export function startSync() {
  if (timer) return;
  const tick = () => { syncAll().catch(() => {}); };
  timer = setInterval(tick, Math.max(15, Number(mindSettings().memory_sync_every ?? 60)) * 1000);
  timer.unref?.();
  setTimeout(tick, 5000).unref?.();
}
export const stopSync = () => { if (timer) clearInterval(timer); timer = null; };
