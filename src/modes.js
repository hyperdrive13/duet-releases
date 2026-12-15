'use strict';
/**
 * Autonomy modes and the risk policy (agent platform A08/A12): what a model's tool call may do without asking.
 * Pure functions: Governance holds the mode and the owners' grants, and calls decide() for every tool call.
 *
 *   decide({ mode, tool, kind, args, workspace, roots, grants, background }) → { verdict: 'allow'|'ask'|'deny', reason, risks }
 *   riskOf(tool, args)   → [{ cat, why }]   what makes a call need an owner (best effort for shell commands)
 *   matchGrant(grants, call) → the owner's durable grant that covers it, or null
 *
 * Modes (owners choose; a model cannot change its own mode):
 *   chat        conversation only: no tools except reading memory
 *   assisted    reads freely; every change, command, network call or agent asks first
 *   agent       works in the workspace: reads, writes and commands inside the project folders, web reads, workers;
 *               anything risky or outside the folders asks. Background objectives do not start.
 *   autonomous  as agent, and objectives keep running in the background while Duet is idle; what would ask is
 *               refused there (nobody to approve) and recorded as a pending request
 *   development as autonomous, plus Duet's own code (self-update, evolve, forge) and writes outside the folders;
 *               the risk categories still ask unless an owner granted them
 *
 * Risk categories always need an owner in every mode (a grant is a durable, scoped yes): privileged (admin/system
 * changes, flashing devices, disks), destructive (recursive deletes, force pushes, formats), external (sending,
 * publishing, pushing), credential (keys, tokens, password stores), permission (ACLs, policies, firewall, accounts),
 * install (system-wide packages and installers), probe (scanning or testing other machines: our security work stays on
 * our own code and local fixtures; checks of servers on this PC's loopback are routine).
 */
const path = require('path');

const MODES = ['chat', 'assisted', 'agent', 'autonomous', 'development'];
const CATS = ['privileged', 'destructive', 'external', 'credential', 'permission', 'install', 'probe', 'outside'];
const MODE_TEXT = {
  chat: 'Chat: conversation only, no tools except reading memory.',
  assisted: 'Assisted: reads freely; every change, command or network call asks first.',
  agent: 'Agent: works inside the project folders; risky or outside actions ask; no background objectives.',
  autonomous: 'Autonomous: as Agent, and objectives continue in the background; what would ask is refused there and queued for an owner.',
  development: 'Development: as Autonomous, plus changing Duet itself and writing outside the project folders; risky actions still ask unless granted.',
};

// Attack-shaped input (path traversal, SQL injection, script tags) in a URL. Sending it to our own local fixture
// (loopback) is the security skill's validation step; sending it to any other host probes someone else's system.
const ATTACKISH = /(\.\.(\/|\\|%2f|%5c)|%2e%2e|%00|('|%27)\s*(or|and)\s+\S+\s*=|union(\s|%20|\+)+select|<script|%3cscript)/i;
const LOOPBACK_URL = /^\s*['"]?(https?:\/\/)?(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?([\/?#]|['"]?\s*$)/i;
const probesUrl = (url) => ATTACKISH.test(String(url)) && !LOOPBACK_URL.test(String(url));

// Shell patterns per category. Each is [regex, why]. Matched case-insensitively against the whole command.
const SHELL = {
  privileged: [
    [/\b(fastboot\s+(flash|erase|format|oem|flashing|boot)|adb\s+(root|remount|reboot\s+(bootloader|recovery|fastboot|edl)|sideload)|heimdall|odin|edl\b|esptool(\.py)?\b[^|;&\n]*\b(write_flash|erase_flash)|avrdude|dfu-util|openocd)/, 'flashes or reboots a device into a flashing mode'],
    [/\b(bcdedit|diskpart|mountvol|bootrec|reagentc|manage-bde|format(\.com)?\s+[a-z]:|Initialize-Disk|Clear-Disk|New-Partition|Format-Volume|Set-Partition)\b/, 'changes disks or boot configuration'],
    [/\b(reg(\.exe)?\s+(add|delete|import|load|restore)|Set-ItemProperty\s+[^|;]*HKLM:|New-ItemProperty\s+[^|;]*HKLM:|Remove-ItemProperty\s+[^|;]*HKLM:)/, 'changes the system registry'],
    [/\b(sc(\.exe)?\s+(create|delete|config|stop)|New-Service|Set-Service|Stop-Service|Remove-Service|schtasks\s+\/(create|delete|change)|Register-ScheduledTask|Unregister-ScheduledTask)\b/, 'changes services or scheduled tasks'],
    [/\b(shutdown(\.exe)?\s|Restart-Computer|Stop-Computer|Disable-ComputerRestore|vssadmin\s+delete|wevtutil\s+cl|Clear-EventLog)/, 'restarts the PC or removes system recovery/logs'],
    [/\b(Start-Process\b[^|;]*-Verb\s+RunAs|runas\s+\/)/, 'starts something with elevated rights'],
  ],
  destructive: [
    [/\b(Remove-Item|rm|ri|del|erase|rd|rmdir)\b[^|;&\n]*(\s-Recurse\b|\s-r\b|\s-rf?\b|\s\/s\b)/, 'deletes recursively'],
    [/\b(Remove-Item|rm|del)\b[^|;&\n]*[*?]/, 'deletes with a wildcard'],
    [/\bgit\s+push\b[^|;&\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b|\s--delete\b|\s:\S)/, 'force-pushes or deletes a remote branch'],
    [/\bgit\s+(branch\s+-D|filter-branch|filter-repo|reflog\s+expire|gc\s+--prune=now)\b/, 'rewrites or drops git history'],
    [/\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM\s+\w+\s*(;|$))/, 'drops or empties database data'],
    [/\b(cipher\s+\/w|sdelete|Clear-RecycleBin)\b/, 'wipes data beyond recovery'],
  ],
  external: [
    [/\bgit\s+push\b/, 'pushes to a remote repository'],
    [/\b(npm|pnpm|yarn)\s+publish\b|\b(twine|cargo)\s+(upload|publish)\b|\bgh\s+(release\s+create|pr\s+(create|merge|comment)|issue\s+(create|comment)|repo\s+create|gist\s+create)\b/, 'publishes or posts publicly'],
    [/\b(Send-MailMessage|smtp|sendmail|mailx?\s)/, 'sends email'],
    [/\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl(\.exe)?|wget)\b[^|;&\n]*(-Method\s+(Post|Put|Patch|Delete)|\s-X\s*(POST|PUT|PATCH|DELETE)|\s(-d|--data|--data-binary|-F|--form|--upload-file|-T)\s|-Body\b|-InFile\b)/, 'sends data to a web service'],
    [/\b(scp|sftp|rsync)\b[^|;&\n]*\S+@\S+:|\bssh\s+\S+@/, 'sends files or runs commands on another machine'],
  ],
  credential: [
    [/(\.ssh[\\/]|id_(rsa|ed25519|ecdsa)\b|\.aws[\\/]credentials|\.git-credentials|\.netrc\b|\.npmrc\b|\.pypirc\b|keys\.json\b|owner-auth\.json\b|Login Data\b|key4\.db\b|logins\.json\b)/, 'reads or writes stored credentials'],
    [/\b(cmdkey|vaultcmd|Get-StoredCredential|mimikatz|lsass|ConvertFrom-SecureString|security\s+find-(generic|internet)-password)\b/, 'touches the password store'],
    [/\$env:[A-Z_]*(TOKEN|SECRET|PASSWORD|API_?KEY)\b|%[A-Z_]*(TOKEN|SECRET|PASSWORD|API_?KEY)%/, 'reads a secret from the environment'],
  ],
  permission: [
    [/\b(icacls|cacls|takeown|Set-Acl)\b/, 'changes file permissions or ownership'],
    [/\b(Set-ExecutionPolicy|Set-MpPreference|Add-MpPreference|netsh\s+(advfirewall|firewall)|New-NetFirewallRule|Set-NetFirewallProfile|Remove-NetFirewallRule)\b/, 'changes security policy or the firewall'],
    [/\b(net\s+(user|localgroup)\b[^|;&\n]*\s\/(add|delete)|New-LocalUser|Add-LocalGroupMember|Remove-LocalGroupMember|Set-LocalUser)\b/, 'changes user accounts or groups'],
    [/\b(Set-Content|Add-Content|Out-File|copy|cp|move|mv)\b[^|;&\n]*(governance|audit-head|owner-auth)/i, 'changes Duet\'s permissions or audit'],
  ],
  probe: [
    [/\b(nmap|masscan|zmap|rustscan|nikto|sqlmap|hydra|medusa|gobuster|feroxbuster|ffuf|dirb|dirbuster|wfuzz|nuclei|wpscan|enum4linux|crackmapexec|netexec|responder)\b/, 'scans or attacks other machines'],
    [/\b(Test-NetConnection|tnc)\s+(?!(-ComputerName\s+)?(localhost|127\.0\.0\.1|\[?::1\]?)\b)\S+[^|;&\n]*\s-Port\b/, 'probes ports on another machine'],
    [/\b(nc|ncat|netcat)\b[^|;&\n]*\s-[a-y]*z/, 'scans ports'],
    [/\b(Test-Connection|ping)\b[^\n]*\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\$|\b\d{1,3}(\.\d{1,3}){3}\/\d{1,2}\b/, 'sweeps a network range'],
  ],
  install: [
    [/\b(winget|choco|scoop)\s+(install|upgrade|uninstall)\b/, 'installs or removes system software'],
    [/\b(npm|pnpm|yarn)\s+(i|install|add)\b[^|;&\n]*\s(-g|--global)\b|\bnpm\s+(i|install)\s+-g\b/, 'installs a global package'],
    [/\b(pip3?|python(3)?\s+-m\s+pip)\s+install\b(?![^|;&\n]*(--user|-t\s|--target|-r\s+requirements|\.venv|venv))/, 'installs a Python package system-wide'],
    [/\b(msiexec|Add-AppxPackage|Install-Module|Install-Package|dism(\.exe)?\s+\/online)\b/, 'runs an installer'],
    [/\.(exe|msi)\b[^|;&\n]*\s(\/S|\/quiet|\/silent|\/verysilent|\/qn)\b/i, 'runs an installer silently'],
  ],
};

/** The risk categories a call falls in, with a short reason each. */
function riskOf(tool, args = {}) {
  const out = [];
  if (tool === 'galaxy' && args.action === 'use') return riskOf(String(args.tool || ''), args.args || {});
  if (tool === 'run_command' || tool === 'job' || tool === 'experiment') {
    const cmd = String(args.command || '');
    for (const cat of Object.keys(SHELL)) {
      for (const [re, why] of SHELL[cat]) if (new RegExp(re.source, 'i').test(cmd)) { out.push({ cat, why }); break; }
    }
    if (!out.some((r) => r.cat === 'probe') && /\b(curl(\.exe)?|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(cmd)) {
      const urls = cmd.match(/https?:\/\/[^\s'"`]+|['"][^'"]*https?:\/\/[^'"]+['"]/gi) || [];
      if (urls.some((u) => probesUrl(u.replace(/^['"]|['"]$/g, '')))) out.push({ cat: 'probe', why: 'sends attack-shaped input to another host' });
    }
  }
  if (tool === 'write_file' || tool === 'edit_file' || tool === 'read_file') {
    const p = String(args.path || args.file || '');
    if (new RegExp(SHELL.credential[0][0].source, 'i').test(p)) out.push({ cat: 'credential', why: 'reads or writes stored credentials' });
  }
  if (tool === 'fetch_url' && /^(post|put|patch|delete)$/i.test(String(args.method || ''))) out.push({ cat: 'external', why: 'sends data to a web service' });
  if (tool === 'fetch_url' && probesUrl(args.url)) out.push({ cat: 'probe', why: 'sends attack-shaped input to another host' });
  return out;
}

// The same path resolution as the tools themselves ("~", device prefixes, junctions…): see toolpath.js.
const { canonical, within } = require('./toolpath');
const inside = (p, roots, workspace) => { const r = canonical(p, workspace); return roots.some((q) => within(r, canonical(q))); };
/** Whether a file tool writes outside the project folders. Commands are not judged by path (their risks are). */
function outside(tool, args, workspace, roots) {
  if (!['write_file', 'edit_file'].includes(tool) || !roots.length) return false;
  return !inside(String(args.path || args.file || ''), roots, workspace || '.');
}

/**
 * An owner's durable grant: { id, cats: ['privileged'] | tool: 'run_command', match: 'regex over the command or path',
 * dir: 'folder it applies in', until: ISO time, by }. It covers a call when every part it names fits.
 */
function matchGrant(grants, { tool, args = {}, workspace, cats }) {
  const now = Date.now();
  const subject = String(args.command ?? args.path ?? args.url ?? '');
  for (const g of grants || []) {
    if (g.until && Date.parse(g.until) < now) continue;
    if (g.tool && g.tool !== tool) continue;
    if (g.cats?.length && !cats.every((c) => g.cats.includes(c))) continue;
    if (!g.tool && !g.cats?.length) continue; // a grant must name what it covers
    if (g.match) { try { if (!new RegExp(g.match, 'i').test(subject)) continue; } catch { continue; } }
    if (g.dir && !inside(workspace || '.', [g.dir])) continue;
    return g;
  }
  return null;
}

/** The verdict for one call. Hard refusals (emergency stop, protected paths, holds) are Governance's, before this. */
function decide({ mode = 'agent', tool, kind, args = {}, workspace = null, roots = [], grants = [], background = false }) {
  if (!MODES.includes(mode)) mode = 'agent';
  const risks = riskOf(tool, args);
  if (outside(tool, args, workspace, roots) && mode !== 'development') risks.push({ cat: 'outside', why: 'writes outside the project folders' });
  const allow = (reason = '') => ({ verdict: 'allow', reason, risks });
  const ask = (reason) => (background
    ? { verdict: 'deny', reason: `${reason}; it needs an owner's approval and nobody is here to give it, so it was not run (the request is waiting for an owner)`, risks, pending: true }
    : { verdict: 'ask', reason, risks });

  if (mode === 'chat') return kind === 'memory' ? allow() : { verdict: 'deny', reason: 'Duet is in Chat mode: tools are off (an owner can switch the mode)', risks };
  if (mode === 'assisted') return ['read', 'memory'].includes(kind) && !risks.length ? allow() : ask(`Assisted mode: ${kind} actions ask first${risks.length ? ` (${risks.map((r) => r.why).join('; ')})` : ''}`);

  if (background && mode === 'agent') return { verdict: 'deny', reason: 'Agent mode does not run work in the background (an owner can choose Autonomous)', risks };
  if (risks.length) {
    const g = matchGrant(grants, { tool, args, workspace, cats: risks.map((r) => r.cat) });
    if (g) return allow(`granted by an owner (${g.id})`);
    return ask(`it ${risks.map((r) => r.why).join('; ')}`);
  }
  if ((kind === 'self' || kind === 'forge') && mode !== 'development') return ask(`changing Duet itself (${tool}) needs Development mode or an owner's yes`);
  return allow();
}

/** Background work (objectives, evolution, teachers) may start in this mode. */
const allowsBackground = (mode) => mode === 'autonomous' || mode === 'development';
/** The mode a Duet without one gets, from the older tool switch: off → chat, ask → assisted, full → development. */
const modeFromSettings = (s = {}) => (s.localTools === 'off' ? 'chat' : s.localTools === 'ask' ? 'assisted' : 'development');

module.exports = { MODES, CATS, MODE_TEXT, riskOf, decide, matchGrant, allowsBackground, modeFromSettings };
