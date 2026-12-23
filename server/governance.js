/* Security → Autonomy: the mode, the capability switches, owner approvals,
   the emergency stop and the owner PIN. Every agent tool call passes check(). */
import { knobs } from './core.js';
import { scryptSync, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import { store, audit, bus } from './core.js';
import { humanGate, listPending, decideApproval, denyAllPending } from './sandbox.js';
const PIN_TRIES = 5, PIN_REST = 15 * 60_000;

export const gov = store('governance.json', {
  mode: 'Development',            // Development | Assistant | Autonomous | Read-only
  perms: { commands: true, writes: true, network: true, spawning: true, selfUpdate: false, outside: false },
  estop: false,
  pin: null,                      // { salt, hash }
  grants: [],                     // [{ tool, at, scope }]
  allowedEverywhere: false,       // the owner's switch: admin, installs, permission changes & recursive deletes run without asking
  hazard: false,                  // Hazard mode: full autonomy across this PC and paired nodes (owner switch)
  hazardSaved: null               // what Hazard changed, restored when it is switched off
});

/* Risky actions always wait for the owner, in every mode. */
const RISKY = [
  ...(process.platform === 'win32' ? [] : [
    [/\b(sudo|pkexec|doas|su)\s/i, 'admin'],      // Windows always shows its own prompt for these; passwordless sudo would not
    [/\bdd\b[^\n]*\bof=|\b(wipefs|blkdiscard|shred|fdisk|sfdisk|parted|sgdisk|cryptsetup)\b|>\s*\/dev\/(sd|nvme|vd|mapper)/i, 'flash'],
    [/\bfind\b[^\n]*\s-delete\b/i, 'recursive delete'],
    [/\b(dnf|yum|zypper|pacman|snap|flatpak|apk)\s+(install|in|add|upgrade|-S\w*)(\s|$)/i, 'install'],
    [/\b(reboot|poweroff|halt)\b|\bsystemctl\s+(reboot|poweroff|halt|suspend|hibernate|kexec)\b/i, 'reset']
  ]),
  [/\b(rm|del|erase|rmdir|rd)\b[^\n]*(\s-r|\s-rf|\s-fr|\s\/s|-recurse)/i, 'recursive delete'],
  [/remove-item[^\n]*-recurse/i, 'recursive delete'],
  [/\bgit\s+push\b/i, 'push'],
  [/\bgit\s+reset\s+--hard\b/i, 'git reset'],
  [/\b(npm|pnpm|yarn|pip|pip3|winget|choco|scoop|apt|apt-get|brew)\s+(install|i|add|upgrade)\b/i, 'install'],
  // format C: and Format-Volume ask; Format-Table and the other display commands of PowerShell do not touch a disk, nor does
  // an option of that name (Get-Date -Format, git log --format)
  [/(?<!-)\b(format(?!-(table|list|wide|custom|hex)\b)|diskpart|bcdedit|mkfs|dd\s+if=)\b/i, 'flash'],
  [/\b(shutdown|restart-computer|stop-computer)\b/i, 'reset']
];
export function riskOf(command) {
  for (const [re, label] of RISKY) if (re.test(command)) return label;
  return null;
}

const pending = new Map(); // id -> { id, actor, tool, detail, risk, at, resolve }

export function listApprovals() {
  const own = [...pending.values()].map(({ resolve, ...p }) => p);
  // the sandbox's human gate waits in the same list, so the owner's usual approve and deny buttons see it (sandbox.js)
  const sandbox = listPending().map((x) => ({ id: x.id, actor: x.agentId, tool: x.tool, detail: x.argsSummary, risk: x.risk, at: x.ts, sandbox: true, target: x.target, expiresAt: x.expiresAt }));
  return [...own, ...sandbox];
}

export function requestApproval({ actor, tool, detail, risk, signal }) {
  if (signal?.aborted) return Promise.resolve(false);
  const id = 'ap_' + randomUUID().slice(0, 8);
  audit(actor, 'approval asked', `${tool} · ${risk || gov.value.mode} · ${detail}`);
  return new Promise((resolve) => {
    const timer = setTimeout(() => decide(id, false, 'timed out'), 10 * 60_000);
    pending.set(id, { id, actor, tool, detail: String(detail).slice(0, 600), risk: risk || null, at: new Date().toISOString(), resolve: (ok) => { clearTimeout(timer); resolve(ok); } });
    signal?.addEventListener('abort', () => decide(id, false, 'the task was stopped'), { once: true });      // Stop works while it waits, too
    bus.emit('approval', { id, actor, tool });
  });
}

export function decide(id, ok, why = '') {
  if (String(id).startsWith('sa_')) return decideApproval(id, ok, 'owner', why);
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  audit('owner', ok ? 'approved' : 'denied', `${p.tool} · ${p.detail.slice(0, 120)}${why ? ' · ' + why : ''}`);
  if (ok) {
    gov.value.grants.unshift({ tool: p.tool, at: new Date().toISOString(), scope: 'once' });
    gov.value.grants = gov.value.grants.slice(0, 20);
    gov.save();
  }
  p.resolve(Boolean(ok));
  return true;
}

export function denyAll(why) { for (const id of [...pending.keys()]) decide(id, false, why); denyAllPending(why); }

const CAP = {
  run_command: 'commands', finish_check: 'commands', write_file: 'writes', edit_file: 'writes', shrink_images: 'writes', undo_files: 'writes', write_skill: 'writes', artifact: 'writes',
  web_search: 'network', fetch_url: 'network', research: 'network', send_message: 'network', spawn_agent: 'spawning', crew_run: 'spawning',
  self_propose: 'self', self_snapshot: 'self', self_rollback: 'self', self_rebuild_engine: 'self', self_restart: 'self', run_admin: 'admin',
  engine_tune: 'self', node_load: 'self', summon_agent: 'spawning', spawn_clone: 'spawning',
  hardware_apply: 'self', hardware_revert: 'self', crew_update: 'self', ask_peer_agent: 'network', ask_partner: 'network', ask_premium: 'network', run_script: 'commands',
  registry_add: 'writes', registry_improve: 'writes'
};

/* Returns null when the call may run, or a reason string when it may not.
   May wait for the owner's approval. */
export async function check(actor, tool, args, signal, ctx) {
  const g = gov.value;
  if (g.estop) return 'emergency stop is on · resume the crew in Security';
  const cap = CAP[tool];
  if (cap && g.perms[cap] === false) return `${cap} are switched off in Security → Autonomy`;
  if (g.mode === 'Read-only' && ['commands', 'writes', 'spawning', 'self', 'admin'].includes(cap)) return 'Read-only mode';
  if (cap === 'network' && knobs.settings.internet === false) return 'internet access is off (Matrix · Agents · Internet access)';
  if ((cap === 'self') && knobs.settings.self_modify === false) return 'self-evolution is off (Matrix · Agents · Self-evolution)';
  if (cap === 'admin' && knobs.settings.admin_tools === false) return 'admin commands are off (Matrix · Agents · Admin commands)';
  // the sandbox's human gate comes before anything that could say yes by itself: allowedEverywhere and Hazard mode do not skip it (sandbox.js)
  const humanNo = await humanGate(actor, tool, args || {}, signal, ctx?.sandbox);
  if (humanNo) return humanNo;
  const detail = tool === 'run_command' ? String(args.command || '') : tool.includes('file') || tool === 'artifact' ? String(args.path || args.name || '') : JSON.stringify(args).slice(0, 200);
  const risk = tool === 'run_command' ? riskOf(String(args.command || '')) : null;
  // Only where the owner switched it on (off in a new install): models are allowed everywhere for admin changes, software installs,
  // permission changes, and recursive deletes without asking first (allowedEverywhere=true).
  // Disk wipes/formats, git push, and shutdown/reboot always keep waiting for the owner.
  if (g.allowedEverywhere === true && risk && OWNER_ALLOWED_RISKS.includes(risk)) {
    audit(actor, 'auto-approved (allowed everywhere)', `${tool} · ${risk} · ${detail.slice(0, 160)}`);
    return null;
  }
  // Hazard mode: only what can wreck the machine or leave it still waits (wipe/format, push, shutdown)
  if (g.hazard && risk && HAZARD_AUTO.includes(risk)) {
    audit(actor, 'hazard auto-approved', `${tool} · ${risk} · ${detail.slice(0, 160)}`);
    return null;
  }
  const ask = risk || (!g.hazard && g.mode === 'Assistant' && ['commands', 'writes'].includes(cap));
  if (ask) {
    const ok = await requestApproval({ actor, tool, detail, risk, signal });
    if (!ok) return 'the owner declined this action';
  }
  return null;
}

export function setGovernance(patch) {
  const g = gov.value;
  if (patch.mode && ['Development', 'Assistant', 'Autonomous', 'Read-only'].includes(patch.mode)) {
    g.mode = patch.mode;
    audit('owner', 'governance mode', g.mode);
  }
  if (patch.allowedEverywhere !== undefined && Boolean(patch.allowedEverywhere) !== Boolean(g.allowedEverywhere)) {
    g.allowedEverywhere = Boolean(patch.allowedEverywhere);
    audit('owner', 'allowedEverywhere', g.allowedEverywhere ? 'on' : 'off');
  }
  if (patch.perms && typeof patch.perms === 'object') {
    for (const k of Object.keys(g.perms)) {
      if (patch.perms[k] !== undefined && Boolean(patch.perms[k]) !== g.perms[k]) {
        g.perms[k] = Boolean(patch.perms[k]);
        audit('owner', 'grant', `${k} ${g.perms[k] ? 'on' : 'off'}`);
      }
    }
  }
  gov.save();
  bus.emit('governance', g);
  return g;
}

/* Hazard mode: one owner switch that unlocks the head agent and its crew. On: Autonomous mode, every capability
   except outside access, SERAVEX autopilot on (hourly cycles that drive every paired node), this PC accepts remote
   loads and agent tasks from paired Duets. Admin commands, installs, permission changes, recursive deletes and git reset run without asking; wiping disks,
   pushes and shutdowns still ask; the emergency stop and the audit log keep working. Off: everything it changed goes
   back. Needs the owner PIN when one is set. */
const OWNER_ALLOWED_RISKS = ['admin', 'install', 'recursive delete', 'permissions'];
const HAZARD_AUTO = ['admin', 'install', 'recursive delete', 'permissions', 'git reset'];
const HAZARD_SETTINGS = { seravex_autopilot: 'on', seravex_every_h: 1, node_remote_load: true, peer_agent_tasks: true, self_modify: true, admin_tools: true, internet: true };
export async function setHazard(on, pin) {
  const g = gov.value;
  on = Boolean(on);
  if (on === Boolean(g.hazard)) return publicGovernance();
  if (on && !verifyPin(pin)) throw new Error(pinWait() ? pinWhy() : 'owner PIN needed to turn Hazard mode on');
  const { settings: current, saveSettings } = await import('./mind.js');
  if (on) {
    const s = current();
    g.hazardSaved = { mode: g.mode, perms: { ...g.perms }, settings: Object.fromEntries(Object.keys(HAZARD_SETTINGS).map((k) => [k, s[k]])) };
    g.mode = 'Autonomous';
    for (const k of ['commands', 'writes', 'network', 'spawning', 'selfUpdate']) g.perms[k] = true;
    saveSettings(HAZARD_SETTINGS);
    g.hazard = true;
    audit('owner', 'HAZARD MODE ON', 'full autonomy across this PC and paired nodes');
  } else {
    const sv = g.hazardSaved || {};
    if (sv.mode) g.mode = sv.mode;
    if (sv.perms) g.perms = { ...g.perms, ...sv.perms };
    if (sv.settings) saveSettings(Object.fromEntries(Object.entries(sv.settings).filter(([, v]) => v !== undefined)));
    g.hazard = false; g.hazardSaved = null;
    audit('owner', 'hazard mode off', 'settings restored');
  }
  gov.save();
  bus.emit('governance', g);
  return publicGovernance();
}

export function setEstop(on) {
  gov.value.estop = Boolean(on);
  gov.save();
  audit('owner', on ? 'emergency stop' : 'crew resumed', on ? 'all runs halted' : '');
  if (on) denyAll('emergency stop');
  bus.emit('estop', gov.value.estop);
}

/* ------------------------------------------------------------- owner PIN */
export function setPin(pin, current) {
  if (gov.value.pin && !verifyPin(current)) throw new Error(pinWait() ? pinWhy() : 'current PIN is wrong');
  if (pin === '' || pin === null) {
    gov.value.pin = null;
    audit('owner', 'pin cleared');
  } else {
    if (!/^\d{4,8}$/.test(String(pin))) throw new Error('PIN must be 4–8 digits');
    const salt = randomBytes(16).toString('hex');
    gov.value.pin = { salt, hash: scryptSync(String(pin), salt, 32).toString('hex') };
    audit('owner', 'pin set', 'owner PIN updated');
  }
  gov.save();
}
/* Five wrong tries and no PIN counts for 15 minutes, the right one neither: 4 to 8 digits are quickly guessed by a program.
   Kept on disk as well, so a restart does not give five more. */
let tries = { n: 0, until: 0, ...gov.value.pinTries };
const pinWait = () => Math.max(0, Math.ceil((tries.until - Date.now()) / 60_000));
export const pinWhy = () => (pinWait() ? `too many wrong PINs · try again in ${pinWait()} min` : 'PIN required (Security)');
const tried = (n, until = 0) => { gov.value.pinTries = tries = { n, until }; gov.save(); };
export function verifyPin(pin) {
  const p = gov.value.pin;
  if (!p) return true;
  if (!pin || pinWait()) return false;
  const a = Buffer.from(p.hash, 'hex');
  const b = scryptSync(String(pin), p.salt, 32);
  const good = a.length === b.length && timingSafeEqual(a, b);
  if (good) { if (tries.n || tries.until) tried(0); }
  else if (tries.n + 1 >= PIN_TRIES) { tried(0, Date.now() + PIN_REST); audit('system', 'owner PIN locked', `${PIN_TRIES} wrong tries`); }
  else tried(tries.n + 1);
  return good;
}
export const hasPin = () => Boolean(gov.value.pin);

export function publicGovernance() {
  const { pin, hazardSaved, kept, pinTries, ...rest } = gov.value;
  return { ...rest, hasPin: Boolean(pin), approvals: listApprovals() };
}
