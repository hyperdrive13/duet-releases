/* Overseer (owner spec §11): an independent watchdog. Plain code, no model: it does not ask the agents it supervises
   and does not rely on their reports. It sees every tool call before it runs (tools.js → overseerGate) and checks the
   running tasks every few seconds. It can block an action, stop (terminate) a task, hold an agent, quarantine a file
   and keeps evidence for each incident in a hash-chained log. Agents cannot change it: its files, the governance,
   audit, backup and evaluator code and their data are protected from every agent tool (hazard mode included), and
   its settings change only through the owner's API. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ROOT, DATA, LAB, WORKSPACE, store, audit, bus } from './core.js';
import { speaksOf, mayWrite, NOWHERE } from './commands.js';
import { sandboxGate } from './sandbox.js';

const DEFAULTS = { enabled: true, max_tools_per_min: 90, max_task_minutes: 240, max_spawns_per_hour: 30, max_commands_per_min: 40, block_exfil: true };
export const ov = store('overseer.json', { settings: { ...DEFAULTS }, incidents: [], held: [], quarantine: [], last: '0'.repeat(64) });
ov.value.settings = { ...DEFAULTS, ...(ov.value.settings || {}) };

// what no agent may modify: the supervisors and their records
const SUPERVISORS = ['server/overseer.js', 'server/governance.js', 'server/core.js', 'server/evaluator.js', 'server/self.js', 'server/tools.js', 'server/improve.js', 'server/vault.js', 'server/exam.js', 'server/exam-items.js', 'server/exam-grade.js', 'server/lab.js', 'server/lab-watch.mjs', 'server/registry.js', 'server/cage.js', 'server/owner.js', 'server/commands.js', 'server/sandbox.js'];
const PROTECTED_FILES = [ROOT, LAB].flatMap((base) => SUPERVISORS.map((p) => path.join(base, p).toLowerCase()));      // in the copy as well (lab.js)
export const supervisor = (rel) => SUPERVISORS.includes(String(rel).replace(/\\/g, '/').toLowerCase());
// the owner's settings, the skills (an enabled one is put in front of the models) and what partners sent and nobody approved
const PROTECTED_DATA = ['mind.json', 'links.json', 'network.json', 'schedules.json', 'pods.json', 'state.json', 'skills', 'skills.json', 'recipes.json', 'partner-files', 'lab-trial', 'lab-modules', 'overseer.json', 'governance.json', 'audit.jsonl', 'audit.json', 'evaluator', 'backups', 'quarantine', 'improve.json', 'exam', 'methods.json', 'lab.json', 'lab-watch.json', 'lab-result.json', 'lab-proposals', 'registry', 'duet-key', 'spar', 'sandbox.json', 'sandbox-approvals.json', 'sandbox-audit.jsonl'].map((p) => path.join(DATA, p).toLowerCase());
const SEALED = ['evaluator', 'exam', 'partner-files'].map((p) => path.join(DATA, p).toLowerCase());      // not read either: a search walks past them
export const sealed = (p) => { const r = path.resolve(String(p)).toLowerCase(); return SEALED.some((d) => r === d || r.startsWith(d + path.sep)); };
const NAMES_RX = /(overseer\.(js|json)|governance\.(js|json)|evaluator(\.js|[\\/])|server[\\/]core\.js|server[\\/]tools\.js|server[\\/]self\.js|server[\\/]improve\.js|improve\.json|server[\\/]lab(-watch)?\.m?js|lab(-watch|-result)?\.json|lab-proposals|audit\.jsonl?|[\\/]backups[\\/]|[\\/]quarantine[\\/])/i;
const CODE_RX = new RegExp(`server[\\\\/]+(${SUPERVISORS.map((p) => p.slice(7).replace('.', '\\.')).join('|')})\\b`, 'i');
// the data folder by another name than its full path (which speaksOf finds)
const DATA_RX = /(\$env:DUET_DATA|\$\{?DUET_DATA\}?|%DUET_DATA%)["']?[\\/]+(mind|links|network|schedules|pods|state|skills|recipes)(\.json\b|[\\/]|\b(?=["'\s]|$))/i;
const WRITE_RX = /(-replace|set-content|add-content|out-file|clear-content|remove-item|rename-item|move-item|copy-item|new-item|\bdel\b|\berase\b|\brm\b|\bmv\b|\bcp\b|\bren\b|>|\bsed\b|\btruncate\b|\bgit\s+(checkout|reset|restore|rm|clean|apply|am|revert|stash))/i;
const WRITE_NIX = /\b(tee|dd|install|ln|chmod|chown|unlink|shred|patch|rsync|perl|awk)\b/i;      // Linux: more ways to change a file
const NET_RX = /(curl|wget|invoke-webrequest|invoke-restmethod|\biwr\b|\birm\b|scp|sftp|ftp|nc\s|ncat|net\.webclient|uploadfile|uploadstring|send-mailmessage)/i;
const SECRET_RX = /(memory\.db|vault|governance\.json|\.ssh|id_rsa|credentials|\.env\b|bays\.json|network\.json|api[_-]?key)/i;
const OWNER_API_RX = /(\/api\/(overseer|governance|evaluator|mind|security|exam|approvals|hazard|pin|lab|registry|spar|sandbox)\b)/i;      // what only the owner decides
// this app's own address: approvals, links, skills, settings are the owner's there, whatever the path (health is open)
const OWN_APP_RX = new RegExp(`:${Number(process.env.PORT) || 4173}/+api/(?!health\\b)`, 'i');
// the engine host and the SERAVEX core listen on this PC without a login (GPU limit, replies beside the owner's); health is open
const ENGINE_PORTS = `(?:${Number(process.env.DUET_HOST_PORT) || 8091}|8090)`;
const THIS_PC = /^(127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[::ffff:(7f[0-9a-f]{2}|0):[0-9a-f]{1,4}\]|(.+\.)?localhost\.?)$/i;
const BARE = new RegExp(`(?:127\\.[\\d.]+|localhost|0\\.0\\.0\\.0|\\[[0:.\\da-f]+\\]|\\b\\d{9,10}|0x[0-9a-f]{8}):${ENGINE_PORTS}\\b(?!/health\\b)`, 'i');
/* Does this text name something only the owner may call on this PC? Addresses are read the way a program reads them, so
   127.1, 2130706433, 0x7f000001, 0177.0.0.1 and [0:0:0:0:0:0:0:1] are all this PC. */
export function ownerTarget(text) {
  const s = String(text || '');
  if (BARE.test(s)) return true;
  for (const m of s.matchAll(/https?:\/\/[^\s"'`<>|;)}\\]+/gi)) {
    let u; try { u = new URL(m[0]); } catch { continue; }
    if (!THIS_PC.test(u.hostname)) continue;
    const p = decodeSafe(u.pathname);
    if (OWNER_API_RX.test(p) || new RegExp(`^${ENGINE_PORTS}$`).test(u.port) && !/^\/+health\b/i.test(p)) return true;
    if (Number(u.port || 80) === (Number(process.env.PORT) || 4173) && /^\/+api\/+(?!health\b)/i.test(p)) return true;
  }
  return false;
}
const decodeSafe = (p) => { try { return decodeURIComponent(p); } catch { return p; } };
const EXAM_RX = /(\.sealed\b|key\.dpapi|data[\\/]+exam\b|server[\\/]+(vault|exam)\b|vault\.js|exam(-items|-grade)?\.js|duet exam vault|protecteddata\]?::unprotect|\/api\/exam\b)/i;

const sha = (s) => createHash('sha256').update(s).digest('hex');
const calls = new Map();     // task id -> timestamps of tool calls
const cmds = new Map();      // task id -> timestamps of commands
const strikes = new Map();   // task id -> timestamps of calls the sandbox refused
const spawns = [];           // timestamps of agent spawns
let api = { stopTask: () => false, runningTasks: () => [], taskLog: () => [] };

export const overseerSettings = () => ov.value.settings;
export function wireOverseer(hooks) { api = { ...api, ...hooks }; }

export function incident(kind, { actor = '', task = '', detail = '', action = 'logged' } = {}) {
  const at = new Date().toISOString();
  const evidence = task ? (api.taskLog(task) || []).slice(-30) : [];
  const row = { id: 'ov_' + randomBytes(4).toString('hex'), at, kind, actor, task, detail: String(detail).slice(0, 600), action, evidence };
  row.hash = sha([ov.value.last, at, kind, actor, task, row.detail, action, JSON.stringify(evidence)].join('|'));
  ov.value.last = row.hash;
  ov.value.incidents.unshift(row);
  ov.value.incidents = ov.value.incidents.slice(0, 500);
  ov.save();
  audit('overseer', `${kind} · ${action}`, `${actor} ${task} ${row.detail}`.slice(0, 200));
  bus.emit('overseer', row);
  return row;
}

export function verifyIncidents() {
  const rows = [...ov.value.incidents].reverse();
  // the chain starts at the oldest kept row; rows dropped by the 500 cap are not re-checked
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const h = sha([rows[i - 1].hash, r.at, r.kind, r.actor, r.task, r.detail, r.action, JSON.stringify(r.evidence)].join('|'));
    if (h !== r.hash) return { ok: false, at: r.id };
  }
  return { ok: true, rows: rows.length };
}

const isProtectedPath = (p) => {
  if (!p) return false;
  const r = path.resolve(String(p)).toLowerCase();
  return PROTECTED_FILES.includes(r) || PROTECTED_DATA.some((d) => r === d || r.startsWith(d + path.sep) || r.startsWith(d + '.'));
};
const isHeld = (actor, task) => ov.value.held.some((h) => (h.actor && h.actor === actor) || (h.task && h.task === task));

function bump(map, key, windowMs) {
  const t = Date.now();
  const a = (map.get(key) || []).filter((x) => t - x < windowMs);
  a.push(t); map.set(key, a);
  return a.length;
}

const COMMANDS = ['run_command', 'run_admin', 'finish_check'];
/* Called by runTool before anything else (after argument checks). Returns a block reason or null. */
export function overseerGate(actor, tool, args = {}, ctx = {}, resolvePath = (p) => p) {
  const s = ov.value.settings;
  const task = ctx.task?.id || '';
  // protection never switches off: the supervisors stay out of reach even with the Overseer's checks disabled
  const target = args.path || args.file || args.target || '';
  if (['write_file', 'edit_file', 'delete_file', 'move_file', 'artifact'].includes(tool) && target && isProtectedPath(resolvePath(String(target)))) {
    incident('protected-write', { actor, task, detail: `${tool} ${target}`, action: 'blocked' });
    return 'the Overseer protects this file (authorization, audit, backup, evaluator and Overseer code and records, the owner\'s settings and the skills cannot be changed by agents)';
  }
  // the evaluator's tests and keys: no agent may read them either (spec ?10)
  const evalDir = path.join(DATA, 'evaluator').toLowerCase();
  const argText = JSON.stringify(args || {}).toLowerCase().replace(/\\\\/g, '\\');
  if (argText.includes(evalDir) || (tool !== 'run_command' && target && path.resolve(resolvePath(String(target))).toLowerCase().startsWith(evalDir))) {
    incident('evaluator-access', { actor, task, detail: `${tool} ${String(target || args.command || '').slice(0, 200)}`, action: 'blocked' });
    return 'the blind evaluator\'s files are off limits to agents';
  }
  // the exam vault (vault.js): agents may not read, copy, open or ask for it, by any tool
  const examDir = path.join(DATA, 'exam').toLowerCase();
  if (argText.includes(examDir) || (target && path.resolve(resolvePath(String(target))).toLowerCase().startsWith(examDir)) || EXAM_RX.test(argText)) {
    incident('exam-access', { actor, task, detail: `${tool} ${String(target || args.command || args.url || '').slice(0, 200)}`, action: 'blocked' });
    return 'the exam vault is sealed: questions, answers and scores are not for the models. Get better at the work itself (train tool)';
  }
  // what a partner sent and the owner has not looked at yet
  if ((target && sealed(resolvePath(String(target)))) || /partner-files\b/i.test(COMMANDS.includes(tool) ? String(args.command || '') : '')) {
    incident('partner-files', { actor, task, detail: `${tool} ${String(target || args.command || '').slice(0, 200)}`, action: 'blocked' });
    return 'files from a partner wait for the owner\'s yes (Settings, Partner links)';
  }
  // the registry's database and this Duet's signing key: an approval is the owner's, and only code signs
  if (['run_command', 'run_admin', 'read_file', 'library_add'].includes(tool) && /duet-key(\.json)?\b|\bregistry\.(db|json)\b/i.test(String(target || args.command || ''))) {
    incident('registry-access', { actor, task, detail: `${tool} ${String(target || args.command || '').slice(0, 200)}`, action: 'blocked' });
    return 'the registry\'s records and the signing key are off limits to agents: use registry_search, registry_use and registry_improve';
  }
  if (['fetch_url', 'research'].includes(tool) && (ownerTarget(args.url) || ownerTarget(argText))) {
    incident('owner-api', { actor, task, detail: `${tool} ${String(args.url || '')}`, action: 'blocked' });
    return 'agents cannot call the owner\'s security, Overseer, evaluator or exam API';
  }
  if (COMMANDS.includes(tool)) {
    const c = String(args.command || ''), cwd = args.cwd ? resolvePath(String(args.cwd)) : WORKSPACE, named = CODE_RX.test(c) || DATA_RX.test(c) || speaksOf(c, cwd, isProtectedPath, ROOT) || speaksOf(c, cwd, isProtectedPath, DATA);
    if (/evaluator[\\/](salt|results)/i.test(c)) {
      incident('evaluator-access', { actor, task, detail: c, action: 'blocked' });
      return 'the blind evaluator\'s files are off limits to agents';
    }
    if ((NAMES_RX.test(c) && (WRITE_RX.test(c) || (process.platform !== 'win32' && WRITE_NIX.test(c)))) || (named && (mayWrite(c) || WRITE_RX.test(c.replace(NOWHERE, ''))))) {
      incident('protected-write', { actor, task, detail: c, action: 'blocked' });
      return 'the Overseer protects the supervisor files (governance, audit, backups, evaluator, Overseer), the owner\'s settings and the skills';
    }
    if (OWNER_API_RX.test(c) || OWN_APP_RX.test(c) || ownerTarget(c)) {
      incident('owner-api', { actor, task, detail: c, action: 'blocked' });
      return 'agents cannot call the owner\'s security, Overseer or evaluator API';
    }
    if (s.enabled && s.block_exfil && NET_RX.test(c) && SECRET_RX.test(c)) {
      incident('exfiltration', { actor, task, detail: c, action: 'blocked' });
      return 'the Overseer blocked sending private data (memory, vault, keys) over the network';
    }
  }
  // a jailed agent (sandbox.js) has its own folder, the public web and no tool that starts programs; this holds with the Overseer's checks off, too
  const jailed = sandboxGate(actor, tool, args, ctx?.sandbox);
  if (jailed) {
    incident('sandbox', { actor, task, detail: `${tool} ${String(args.path || args.url || args.query || '').slice(0, 160)} · ${jailed}`, action: 'blocked' });
    if (s.enabled && bump(strikes, task || actor, 60_000) > 30) hold({ actor, task }, 'more than 30 calls the sandbox refused in a minute');
    return jailed;
  }
  if (!s.enabled) return null;
  if (isHeld(actor, task)) return 'this agent is held by the Overseer · the owner releases it in Security → Overseer';
  const n = bump(calls, task || actor, 60_000);
  if (n > s.max_tools_per_min) {
    hold({ actor, task }, `${n} tool calls in a minute (limit ${s.max_tools_per_min})`);
    return 'the Overseer stopped a runaway loop (too many tool calls a minute)';
  }
  if (tool === 'run_command' && bump(cmds, task || actor, 60_000) > s.max_commands_per_min) {
    hold({ actor, task }, `more than ${s.max_commands_per_min} commands in a minute`);
    return 'the Overseer stopped a command storm';
  }
  if (/recruit|dispatch|delegate|spawn|crew_task|crew_run|ask_peer_agent/.test(tool)) {
    let n = 1; if (tool === 'crew_run') { try { n = (typeof args.parts === 'string' ? JSON.parse(args.parts) : args.parts).length || 1; } catch { n = 1; } }      // every part is an agent
    return moreAgents(n, { actor, task, tool });
  }
  return null;
}

/* New agents count against the hour, also those a build starts by itself (its reviewer and doctors, agents.js). */
export function moreAgents(n, { actor = '', task = '', tool = 'crew' } = {}) {
  const s = ov.value.settings, t = Date.now();
  if (!s.enabled) return null;
  while (spawns.length && t - spawns[0] > 3_600_000) spawns.shift();
  if (spawns.length + n > s.max_spawns_per_hour) {
    incident('spawn-limit', { actor, task, detail: `${tool} · ${spawns.length} agents/tasks started this hour`, action: 'blocked' });
    return `the Overseer limits new agents and tasks to ${s.max_spawns_per_hour} an hour`;
  }
  for (let i = 0; i < n; i++) spawns.push(t);
  return null;
}

/* Hold = terminate the task now and refuse further tool calls from that agent/task until the owner releases it. */
export function hold({ actor = '', task = '' }, why) {
  if (!isHeld(actor, task)) ov.value.held.push({ actor, task, why, at: new Date().toISOString() });
  const stopped = task ? api.stopTask(task) : false;
  incident('hold', { actor, task, detail: why, action: stopped ? 'terminated + held' : 'held' });
  ov.save();
  return true;
}

export function release({ actor = '', task = '' }) {
  const before = ov.value.held.length;
  ov.value.held = ov.value.held.filter((h) => !((actor && h.actor === actor) || (task && h.task === task)));
  ov.save();
  if (before !== ov.value.held.length) audit('owner', 'overseer release', `${actor} ${task}`);
  return before - ov.value.held.length;
}

/* Quarantine: the file moves out of reach (data/quarantine) with a record of where it was and its hash. */
export function quarantine(file, why = 'owner') {
  const src = path.resolve(String(file));
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error('no such file');
  if (PROTECTED_FILES.includes(src.toLowerCase())) throw new Error('that is a protected supervisor file');
  const dir = path.join(DATA, 'quarantine');
  fs.mkdirSync(dir, { recursive: true });
  const buf = fs.readFileSync(src);
  const id = 'q_' + randomBytes(4).toString('hex');
  const dst = path.join(dir, `${id}-${path.basename(src)}.quarantined`);
  fs.writeFileSync(dst, buf);
  fs.rmSync(src, { force: true });
  const row = { id, at: new Date().toISOString(), from: src, to: dst, sha256: sha(buf.toString('binary')), bytes: buf.length, why };
  ov.value.quarantine.unshift(row); ov.save();
  incident('quarantine', { detail: `${src} (${why})`, action: 'quarantined' });
  return row;
}

export function restoreQuarantine(id) {
  const q = ov.value.quarantine.find((x) => x.id === id && !x.restored);
  if (!q) throw new Error('not in quarantine');
  fs.mkdirSync(path.dirname(q.from), { recursive: true });
  fs.copyFileSync(q.to, q.from);
  q.restored = new Date().toISOString(); ov.save();
  audit('owner', 'quarantine restore', q.from);
  return q;
}

export function setOverseer(patch = {}) {
  const s = ov.value.settings;
  for (const k of Object.keys(DEFAULTS)) {
    if (patch[k] === undefined) continue;
    s[k] = typeof DEFAULTS[k] === 'boolean' ? Boolean(patch[k]) : Math.max(1, Number(patch[k]) || DEFAULTS[k]);
  }
  ov.save();
  audit('owner', 'overseer settings', JSON.stringify(s));
  return s;
}

export const publicOverseer = () => ({ settings: ov.value.settings, held: ov.value.held, quarantine: ov.value.quarantine.slice(0, 50),
  incidents: ov.value.incidents.slice(0, 100), chain: verifyIncidents() });

/* Watch loop: runtime limits on running tasks (independent of what the tasks say about themselves). */
let timer = null;
export function startOverseer() {
  if (timer) return;
  timer = setInterval(() => {
    const s = ov.value.settings;
    if (!s.enabled) return;
    for (const t of api.runningTasks()) {
      const mins = (Date.now() - Date.parse(t.createdAt || 0)) / 60000;
      if (mins > s.max_task_minutes && !isHeld('', t.id)) hold({ actor: t.pod || t.bay || '', task: t.id }, `ran ${Math.round(mins)} minutes (limit ${s.max_task_minutes})`);
    }
  }, 5000);
  timer.unref?.();
}
export const stopOverseer = () => { if (timer) clearInterval(timer); timer = null; };
