// Memory sync tests (spec §8, §18): `node test/sync.test.mjs`. Two installations, each a child process with its own
// data folder, exchange memoryChanges/applyRemote batches the way server/sync.js does over the paired link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === 'worker') {
  process.env.DUET_DATA = process.argv[3];
  const M = await import('../server/memory.js');
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const { id, fn, args } = JSON.parse(line);
      let out, error = null;
      try { out = M[fn](...(args || [])); } catch (err) { error = err.message; }
      process.stdout.write(JSON.stringify({ id, out, error }) + '\n');
    }
  });
} else {
  const me = fileURLToPath(import.meta.url);
  const mk = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-sync-'));
    fs.writeFileSync(path.join(dir, 'memory.json'), '[]');
    const p = spawn(process.execPath, [me, 'worker', dir], { stdio: ['pipe', 'pipe', 'inherit'] });
    let n = 0, buf = '';
    const wait = new Map();
    p.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); wait.get(m.id)(m); wait.delete(m.id); }
    });
    const call = (fn, ...args) => new Promise((res, rej) => { const id = ++n; wait.set(id, (m) => m.error ? rej(new Error(m.error)) : res(m.out)); p.stdin.write(JSON.stringify({ id, fn, args }) + '\n'); });
    return { call, kill: () => p.kill(), cursor: 0, last: '' };
  };
  const A = mk(), B = mk();
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name); } };
  const scopes = ['shared', 'project', 'owner_private'];
  // one pull: `to` asks `from` for changes since its cursor
  const pull = async (to, from, label) => {
    const started = new Date().toISOString();
    const ch = await from.call('memoryChanges', to[label] || 0, scopes, 500);
    const res = await to.call('applyRemote', ch.records, label, to['last_' + label] || '');
    to[label] = ch.rev; to['last_' + label] = started;
    return res;
  };
  const live = async (X) => (await X.call('memories')).map((m) => m.text);
  try {
    const f1 = await A.call('addMemory', 'fact', 'Project Orion ships on Friday.', 'owner', { scope: 'project' });
    await A.call('addMemory', 'fact', 'Scratch note for this PC only.', 'owner', { scope: 'installation' });
    let r = await pull(B, A, 'A');
    ok('fact written on A reaches B', (await live(B)).includes('Project Orion ships on Friday.'));
    ok('installation-scope memory stays home', !(await live(B)).includes('Scratch note for this PC only.'));
    r = await pull(B, A, 'A');
    ok('replaying is idempotent', r.added === 0 && r.updated === 0);
    const c = await B.call('correctMemory', f1.id, 'Project Orion ships on Monday.');
    await pull(A, B, 'B');
    const la = await live(A);
    ok('correction on B supersedes on A', la.includes('Project Orion ships on Monday.') && !la.includes('Project Orion ships on Friday.'));
    ok('recall on A prefers the corrected fact', (await A.call('recall', 'Orion ships', 3))[0]?.text === 'Project Orion ships on Monday.');
    // offline: both edit while apart, then reconnect
    const g = await A.call('addMemory', 'fact', 'The build server is called Forge-7.', 'owner', { scope: 'shared' });
    await pull(B, A, 'A');
    await new Promise((res) => setTimeout(res, 20));
    await A.call('correctMemory', g.id, 'The build server is called Forge-8.');
    await B.call('correctMemory', g.id, 'The build server is called Anvil.');
    await pull(A, B, 'B'); await pull(B, A, 'A');
    const ca = await A.call('memoryConflicts'), cb = await B.call('memoryConflicts');
    ok('parallel corrections become a conflict on both sides', ca.length === 1 && cb.length === 1 && ca[0].kind === 'parallel-correction');
    ok('neither edit is lost', (await live(A)).filter((t) => /Forge-8|Anvil/.test(t)).length === 2);
    await A.call('resolveConflict', ca[0].id, 'local');
    await pull(B, A, 'A');
    ok('resolution supersedes the losing version', !(await live(A)).includes('The build server is called Anvil.'));
    // field edits on both sides since the last sync
    const h = await A.call('addMemory', 'fact', 'Backups run at 02:00.', 'owner', { scope: 'shared' });
    await pull(B, A, 'A'); await pull(A, B, 'B');
    await new Promise((res) => setTimeout(res, 20));
    await A.call('verifyMemory', h.id, 'tool_verified');
    await B.call('verifyMemory', h.id, 'disputed');
    await pull(A, B, 'B');
    ok('conflicting field edits are surfaced, not overwritten', (await A.call('memoryConflicts')).some((x) => x.kind.startsWith('field-edit')) &&
      (await A.call('whyMemory', h.id)).verification === 'tool_verified');
    // one-sided field edit merges
    const k = await A.call('addMemory', 'fact', 'Owner prefers metric units.', 'owner', { scope: 'shared' });
    await pull(B, A, 'A'); await pull(A, B, 'B');
    await new Promise((res) => setTimeout(res, 20));
    await B.call('scopeMemory', k.id, 'project');
    await pull(A, B, 'B');
    ok('one-sided scope change merges', (await A.call('whyMemory', k.id)).scope === 'project');
    // forgetting propagates as a tombstone
    await A.call('deleteMemory', k.id);
    await pull(B, A, 'A');
    ok('forget propagates as a tombstone', !(await live(B)).includes('Owner prefers metric units.') && (await B.call('whyMemory', k.id)).text === '[forgotten]');
    // tampered record is rejected
    const ch = await A.call('memoryChanges', 0, scopes, 500);
    const bad = { ...ch.records.find((x) => !x.deleted_at), id: 'mm_tampered', content: 'Injected text' };
    r = await B.call('applyRemote', [bad], 'evil', '');
    ok('a record whose content does not match its hash is rejected', r.rejected === 1 && !(await live(B)).includes('Injected text'));
    // private scope only when allowed
    await A.call('addMemory', 'preference', 'Private: owner birthday plans.', 'owner', { scope: 'owner_private' });
    const pub = await A.call('memoryChanges', 0, ['shared', 'project'], 500);
    ok('owner-private stays home unless allowed', !pub.records.some((x) => x.content.startsWith('Private:')));
    const sys = await A.call('memoryChanges', 0, ['system', 'session', 'agent_private', 'installation'], 500);
    ok('system/session/agent/installation scopes never sync', sys.records.length === 0);
  } catch (err) { fail++; console.log('FAIL exception', err.message); }
  A.kill(); B.kill();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
