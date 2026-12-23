/* HTTP routes for the platform: Station, Security, Evolution, Usage, Galaxy,
   Workbench, Artifacts, network/phone bridge, model sources, updates. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { sendJson, readBody, store, audit, auditList, auditVerify, usageToday, usageHistory, bus, WORKSPACE, ARTIFACTS_DIR } from './core.js';
import { premiumStatus, askPremium, signIn, signedIn } from './premium.js';
import { examReport, examRound, examBusy, stopExam } from './exam.js';
import { outsideStatus, syncOutside } from './outside-memory.js';
import { viaCli, publicBays, updateBay, resolve, listModels, streamChat, bays, complete, localLoad, autoSource } from './providers.js';
import { rememberTurn, workingContext, updateWorking } from './remember.js';
import { addDoc, passages, keepTurns, listDocs, libraryStats, removeDoc } from './library.js';
import { waitTask } from './agents.js';
import { liveStream } from './live.js';
import { pods, tasks, getTask, dispatch, stopTask, sayTask, acceptTask, recruit, updatePod, deletePod, harnessLog, liveCount, toolRate, stopAll, stopWorker, resumeWorker, rateTask } from './agents.js';
import { SERAVEX, ensureSeravex, publicSeravex, cyclePrompt } from './seravex.js';
import { engineBench } from './seravex-tools.js';
import { personality, personalityOn } from './personality.js';
import { setupInfo, setupFinish } from './setup.js';
import { publicHardware, scan as hwScan, apply as hwApply, revert as hwRevert, linkTest, live as hwLive } from './hardware.js';
import { publicSchedules, saveSchedule, deleteSchedule, runSchedule, schedules } from './scheduler.js';
import { publicIntegrations, setIntegrations, deliver } from './integrations.js';
import { publicGovernance, setGovernance, setHazard, setEstop, setPin, hasPin, verifyPin, pinWhy, decide, gov, listApprovals } from './governance.js';
import { ownerLock, hidesCode } from './owner.js';
import { sandboxStatus, setSandboxConfig, listPending, decideApproval } from './sandbox.js';
import { publicLab, proposal, decideProposal } from './lab.js';
import { publicEvolution, runExperiment, toggleExperiment, setRules, addRule, stopExperiment, evo } from './evolution.js';
import { toolStats, TOOL_NAMES } from './tools.js';
import { memories } from './memory.js';
import { serveChanges } from './sync.js';
import { termExec, termStop, tree, readWorkspaceFile, artifacts, dataSize } from './workspace.js';
import { pairInfo, setLan, setOutside, newCode, setName, revokeSession, pairPeer, unpairPeer, pairedPeers, nodeLinks, addNodeAddress } from './network.js';
import { simModels, countTokens } from './mock.js';
import { dmxServe } from './dmx.js';
import { computeCaps, fitModel, modelBytes } from './compute.js';
import { hostStatus, loadModel, unloadModel, liveGpuLimit } from './host.js';
import { settings as mindSettings, saveSettings, ownerPatch, storeEpisode } from './mind.js';
import { backupNow } from './core.js';
import { importLocalSkills, publicSkills, setSkillEnabled, saveOwnSkill, deleteSkill, loadSkill, marketCatalog, installSkill, registries, setRegistries, recipes, saveRecipe, deleteRecipe, composeRecipe, GEAR } from './skills.js';

export const APP_VERSION = '0.3.6';
let P = null; // platform hooks from index.js
export function initPlatform(hooks) { P = hooks; }

const chats = store('chats.json', { items: [] });
const objectives = store('objectives.json', {
  items: [
    { id: 'o1', text: 'Make the matrix honest', pct: 64, color: 'var(--cyan)' },
    { id: 'o2', text: 'Keep every run local', pct: 100, color: 'var(--green)' },
    { id: 'o3', text: 'Abliterate one model', pct: 20, color: 'var(--magenta)' }
  ]
});

const GALAXY_CAP = {
  run_command: 'commands', write_file: 'writes', edit_file: 'writes', artifact: 'writes',
  web_search: 'network', fetch_url: 'network', research: 'network', send_message: 'network', ask_partner: 'network', spawn_agent: 'spawning'
};

const openFolder = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  const opener = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try { spawn(opener, [dir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch {}
};

function tail(p, prefix) { return p.startsWith(prefix) ? decodeURIComponent(p.slice(prefix.length).split('/')[0] || '') : null; }

/* All model sources a lane, task or matrix can use, with their models. */
async function sources() {
  const st = P.getState();
  const out = [];
  const mainModels = st.provider === 'sim' ? simModels.map((m) => m.id) : await listModels(resolve('main'));
  out.push({ id: 'main', label: st.provider === 'sim' ? 'Simulated grid' : `Main engine · ${st.baseUrl}`, kind: st.provider === 'sim' ? 'sim' : 'local', models: mainModels, ready: true });
  await Promise.all((st.endpoints || []).filter((e) => e.url !== st.baseUrl).map(async (e) => {
    let models = [];
    try { models = await listModels(resolve(`ep:${e.id}`)); } catch {}
    out.push({ id: `ep:${e.id}`, label: e.label, kind: 'local', url: e.url, models, ready: models.length > 0 });
  }));
  for (const b of bays.value.items) {
    if (b.kind === 'main' || !b.apiKey || b.on === false) continue;
    out.push({ id: `bay:${b.id}`, label: b.name, kind: 'cloud', models: [b.model], ready: true });
  }
  for (const p of pairedPeers()) {
    let models = [];
    try { models = await listModels(resolve(`peer:${p.id}`)); } catch {}
    out.push({ id: `peer:${p.id}`, label: `${p.name} (network)`, kind: 'peer', models, ready: p.online && models.length > 0 });
  }
  // partner links (links.js): your partner's Duet, reachable through its link address
  const { linkSources } = await import('./links.js');
  await Promise.all(linkSources().map(async (l) => {
    let models = [];
    try { models = await listModels(resolve(`peer:${l.id}`)); } catch {}
    out.push({ id: `peer:${l.id}`, label: `${l.name} (partner)`, kind: 'peer', models, ready: models.length > 0 });
  }));
  // the CPU model (guard/helper), when it is a full GGUF model: a second brain that does not touch the GPU
  const { cpuInfo } = await import('./guard.js');
  const c = cpuInfo();
  if (c.model && c.big) out.push({ id: 'cpu', label: `CPU model · ${String(c.model).split(/[\\/]/).pop().replace(/\.gguf$/i, '')}`, kind: 'local', models: ['cpu'], ready: true });
  // load sharing: this PC while it is free, else the least busy compute node
  if (pairedPeers().length) out.push({ id: 'auto', label: 'Auto · this PC or a free node', kind: 'peer', models: mainModels.length ? [mainModels[0]] : ['auto'], ready: true });
  return out;
}

/* The files a team of outside agents and this Duet write to each other (Matrix: Team log, Team playbook). Read only, text only. */
function teamNotes(which) {
  const s = mindSettings(), file = String(s[which === 'playbook' ? 'team_playbook' : 'team_log'] || '').trim().replace(/^~(?=[\\/])/, os.homedir());
  if (!file) return { file: '', text: '' };
  if (!/\.(md|txt)$/i.test(file) || !path.isAbsolute(file)) return { file, text: '', error: 'choose a .md or .txt file with its full path' };
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { file, text: '', error: 'this is not a file' };
    const n = Math.min(st.size, 400_000), b = Buffer.alloc(n), fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, b, 0, n, st.size - n); } finally { fs.closeSync(fd); }
    return { file, text: b.toString('utf8'), at: st.mtimeMs, cut: st.size > n };
  } catch (err) { return { file, text: '', error: err.code === 'ENOENT' ? 'this file does not exist' : err.message }; }
}

async function checkUpdates() {
  const r = await fetch('https://api.github.com/repos/hyperdrive13/duet-releases/releases/latest', {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'DuetMatrix-update-check' }, signal: AbortSignal.timeout(8000)
  });
  if (r.status === 404) return { current: APP_VERSION, latest: null, newer: false, note: 'no published release found' };
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  const j = await r.json();
  const latest = String(j.tag_name || '').replace(/^v/, '');
  const cmp = (a, b) => { const x = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0), y = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
  return { current: APP_VERSION, latest, newer: latest ? cmp(latest, APP_VERSION) > 0 : false, url: j.html_url, published: j.published_at, name: j.name };
}

/* Returns true when it handled the request. */

/* Live station systems: host RAM/CPU plus the Duet Core engine (VRAM pool, hits) when a model is loaded. */
let coreCache = { at: 0, info: null };
async function stationSys() {
  const h = hostStatus();
  if (h.state === 'ready' && Date.now() - coreCache.at > 4000) {
    coreCache.at = Date.now();
    try { const r = await fetch(`http://127.0.0.1:${h.port}/health`, { signal: AbortSignal.timeout(800) }); coreCache.info = (await r.json()).core || null; } catch { coreCache.info = null; }
  }
  if (h.state !== 'ready') coreCache.info = null;
  const [l1] = os.loadavg();
  return {
    ramUsed: os.totalmem() - os.freemem(), ramTotal: os.totalmem(),
    cpus: os.cpus().length, load: l1,
    engine: { state: h.state, model: h.model ? String(h.model.name || h.model.path || h.model).split(/[\\/]/).pop() : null, kind: h.kind },
    core: coreCache.info
  };
}

export async function platformApi(req, res, p, url, reqCtx = {}) {
  const M = req.method;
  const send = (s, b) => (sendJson(res, s, b), true);
  const body = async () => (M === 'POST' || M === 'PUT' ? readBody(req) : {});
  const who = reqCtx.remote ? `device:${reqCtx.session?.name || 'remote'}` : 'owner';

  try {
    /* ------------------------------------------------------------ station */
    if (p === '/api/station' && M === 'GET') {
      return send(200, {
        bays: publicBays().map((b) => ({ ...b, working: tasks(30).some((t) => t.status === 'running' && t.bay === b.id), runs: bays.value.items.find((x) => x.id === b.id)?.runs || 0 })),
        pods: pods.value.items,
        tasks: tasks(30),
        log: harnessLog(80),
        schedules: publicSchedules(),
        integrations: publicIntegrations(),
        live: liveCount(),
        toolRate: toolRate(),
        tools: TOOL_NAMES,
        sys: await stationSys(),
        approvals: listApprovals()
      });
    }
    if (p === '/api/crew/live' && M === 'GET') return liveStream(res);
    if (p === '/api/crew/notes' && M === 'GET') return reqCtx.remote ? send(403, { error: 'read the team log on the PC' }) : send(200, teamNotes(url.searchParams.get('which')));
    let id;
    if ((id = tail(p, '/api/bays/')) !== null) {
      if (p.endsWith('/models') && M === 'GET') {
        const b = bays.value.items.find((x) => x.id === id);
        if (!b) return send(404, { error: 'unknown bay' });
        if (viaCli(b)) return send(200, { models: await listModels(resolve(`bay:${b.id}`)) });
        const conn = b.kind === 'main' ? resolve('main') : { kind: b.kind === 'anthropic' ? 'anthropic' : 'relay', baseUrl: b.baseUrl.replace(/\/+$/, ''), apiKey: b.apiKey };
        if (!conn.apiKey && b.kind !== 'main') return send(400, { error: 'add the API key first' });
        return send(200, { models: await listModels(conn, { fresh: true }) });
      }
      if (M === 'POST') return send(200, { bay: (updateBay(id, await body()), publicBays().find((b) => b.id === id)) });
    }
    if (p === '/api/exam' && M === 'GET') return send(200, examReport());
    if (p === '/api/exam/run' && M === 'POST') { const b = await body(); if (examBusy()) return send(409, { error: 'a round is already running' }); examRound({ area: b.area, by: 'owner' }).catch(() => {}); return send(200, { started: true }); }
    if (p === '/api/exam/stop' && M === 'POST') { stopExam(); return send(200, { ok: true }); }
    if (p === '/api/premium' && M === 'GET') return send(200, { ...premiumStatus(), memory: outsideStatus() });
    if (p === '/api/premium/ask' && M === 'POST') { const b = await body(); return send(200, await askPremium({ who: b.who, role: b.role, question: b.question, quick: Boolean(b.quick), actor: who })); }
    if (p === '/api/premium/signin') return send(200, M === 'POST' ? await signIn() : await signedIn());
    if (p === '/api/premium/memory' && M === 'POST') return send(200, syncOutside());
    if (p === '/api/dispatch' && M === 'POST') {
      const b = await body();
      return send(200, { task: dispatch({ ...b, origin: who }) });
    }
    if ((id = tail(p, '/api/tasks/')) !== null) {
      const wk = p.slice('/api/tasks/'.length).match(/^([^/]+)\/workers\/([^/]+)\/(stop|resume)$/);
      if (wk && M === 'POST') return wk[3] === 'stop' ? send(200, { ok: stopWorker(wk[1], wk[2]) }) : send(200, { task: resumeWorker(wk[1], wk[2]) });
      if (p.endsWith('/rate') && M === 'POST') return send(200, { task: rateTask(id, (await body()).stars) });
      if (p.endsWith('/stop') && M === 'POST') return send(200, { ok: stopTask(id) });
      // a word to a running task: whoever may start work here may correct it (this PC, and the owner's paired phone as in /api/agent/chat)
      if (p.endsWith('/say') && M === 'POST') {
        if (reqCtx.remote && reqCtx.session?.kind !== 'device') return send(403, { error: 'correct tasks on the PC' });
        return send(200, { task: sayTask(id, (await body()).text, who) });
      }
      if (p.endsWith('/accept') && M === 'POST') return send(200, { task: acceptTask(id) });
      if (M === 'GET') { const t = getTask(id); return t ? send(200, { task: t }) : send(404, { error: 'unknown task' }); }
    }
    if (p === '/api/tasks' && M === 'GET') return send(200, { tasks: tasks(50) });
    /* --------------------------------------------- skills · recipes · market */
    if (p === '/api/skills' && M === 'GET') return send(200, { skills: publicSkills(), gear: GEAR, recipes: recipes.value.items, registries: registries() });
    if (p === '/api/skills' && M === 'POST') return send(200, { skill: saveOwnSkill(await body()) });
    if (p === '/api/skills/import' && M === 'POST') return send(200, { ...importLocalSkills(), skills: publicSkills() });
    if ((id = tail(p, '/api/skills/')) !== null) {
      if (M === 'GET') return send(200, { slug: id, text: loadSkill(id, undefined, { any: true }) });
      if (M === 'POST') { const b = await body(); setSkillEnabled(id, Boolean(b.enabled)); return send(200, b.brief ? { ok: true } : { skills: publicSkills() }); }
      if (M === 'DELETE') { deleteSkill(id); return send(200, { skills: publicSkills() }); }
    }
    if (p === '/api/skills/draft' && M === 'POST') {
      const b = await body();
      const ask = String(b.prompt || '').trim();
      if (!ask) return send(400, { error: 'describe the skill you want' });
      const bay = bays.value.items.find((x) => x.id === (b.bay || 'local'));
      const source = !bay || bay.kind === 'main' ? 'main' : `bay:${bay.id}`;
      const sys = 'You write agent skills: a SKILL.md file of plain written know-how that an AI agent loads before doing a kind of job. Output ONLY the file, starting with front matter:\n---\nname: <Title Case name>\ndescription: <one sentence: what it does and when to use it>\nrequires: [<gear the job needs, any of: dish (web), cabinet (files), workbench (terminal), orchestrator (sub-agents), memory>]\n---\nThen the body in Markdown: when to use it, the steps in order, the checks before finishing, and the exact shape of the output. Concrete and short (under 600 words). No scripts to install, no secrets.';
      const r = await complete({ source, messages: [{ role: 'system', content: sys }, { role: 'user', content: ask }], params: { temperature: 0.4, max_tokens: 1400 } });
      const text = String(r.text || '').replace(/^```(?:markdown|md)?\s*|\s*```\s*$/g, '').trim();
      return send(200, { text });
    }
    if (p === '/api/market' && M === 'GET') return send(200, { catalog: await marketCatalog(), registries: registries() });
    if (p === '/api/market/install' && M === 'POST') { const b = await body(); return send(200, { skill: await installSkill(b.registry, b.slug) }); }
    if (p === '/api/market/registries' && M === 'POST') return send(200, { registries: setRegistries((await body()).registries) });
    if (p === '/api/recipes' && M === 'POST') return send(200, { recipe: saveRecipe(await body()) });
    if ((id = tail(p, '/api/recipes/')) !== null) {
      if (M === 'DELETE') { deleteRecipe(id); return send(200, { ok: true }); }
      if (p.endsWith('/run') && M === 'POST') {
        const b = await body();
        const rc = composeRecipe(id, b.values || {});
        rc.recipe.runs = (rc.recipe.runs || 0) + 1; recipes.save();
        return send(200, { task: dispatch({ text: rc.text, bay: b.bay || rc.recipe.bay || 'local', pod: b.pod || rc.recipe.pod || undefined, origin: who }) });
      }
    }
    /* COMMS: talk to one crew member; it runs on its pinned bay with its own tools */
    if (p === '/api/comms' && M === 'POST') {
      const b = await body();
      const pod = pods.value.items.find((x) => x.id === b.pod || x.name === b.pod);
      if (!pod) return send(404, { error: 'unknown crew member' });
      return send(200, { task: dispatch({ text: b.text, bay: pod.bay || b.bay || 'local', pod: pod.name, origin: who }) });
    }
    if (p === '/api/pods' && M === 'GET') return send(200, { pods: pods.value.items, tools: TOOL_NAMES });
    if (p === '/api/pods' && M === 'POST') return send(200, { pod: recruit(await body()) });
    if ((id = tail(p, '/api/pods/')) !== null) {
      if (M === 'POST') return send(200, { pod: updatePod(id, await body()) });
      if (M === 'DELETE') { deletePod(id); return send(200, { ok: true }); }
    }
    if (p === '/api/log' && M === 'GET') return send(200, { log: harnessLog(Number(url.searchParams.get('n')) || 80) });

    /* --------------------------------------------------------- schedules */
    if (p === '/api/schedules' && M === 'GET') return send(200, { schedules: publicSchedules() });
    if (p === '/api/schedules' && M === 'POST') return send(200, { schedule: saveSchedule(await body()) });
    if ((id = tail(p, '/api/schedules/')) !== null) {
      if (p.endsWith('/run') && M === 'POST') {
        const s = schedules.value.items.find((x) => x.id === id);
        if (!s) return send(404, { error: 'unknown schedule' });
        runSchedule(s, 'owner');
        return send(200, { ok: true });
      }
      if (M === 'DELETE') { deleteSchedule(id); return send(200, { ok: true }); }
    }
    if (p === '/api/integrations' && M === 'GET') return send(200, publicIntegrations());
    if (p === '/api/integrations' && M === 'POST') { setIntegrations(await body()); return send(200, publicIntegrations()); }
    if (p === '/api/integrations/test' && M === 'POST') {
      const b = await body();
      return send(200, { via: await deliver(b.target, 'Test message from Duet Matrix.', 'Duet Matrix · test') });
    }

    /* -------------------------------------------------------- governance */
    if (p === '/api/governance' && M === 'GET') return send(200, publicGovernance());
    if (p === '/api/governance' && M === 'POST') { setGovernance(await body()); return send(200, publicGovernance()); }
    if (p === '/api/hazard' && M === 'POST') { const b = await body(); try { return send(200, await setHazard(b.on, b.pin)); } catch (err) { return send(403, { error: err.message }); } }
    if (p === '/api/estop' && M === 'POST') {
      const b = await body(), no = b.on ? null : ownerLock(req, reqCtx);      // anybody may stop, only the owner lets go
      if (no) return send(no.status, no);
      setEstop(b.on);
      if (b.on) { stopAll(); stopExperiment(); P.cancelForge(); }
      return send(200, publicGovernance());
    }
    if (p === '/api/pin' && M === 'POST') { const b = await body(); setPin(b.pin, b.current); return send(200, publicGovernance()); }
    /* the sandbox and its human gate (sandbox.js): the owner's, on this PC or on a paired phone; a paired peer Duet never */
    const peerNo = () => (reqCtx.remote && reqCtx.session?.kind === 'peer' ? { status: 403, error: 'only the owner decides this: paired peers cannot see or change the sandbox', owner: true } : null);
    if (p === '/api/sandbox/status' && M === 'GET') { const no = peerNo(); return no ? send(no.status, no) : send(200, sandboxStatus()); }
    if (p === '/api/sandbox/config' && M === 'POST') {
      const no = ownerLock(req, reqCtx);
      if (no) return send(no.status, no);
      try { return send(200, setSandboxConfig(await body(), who)); } catch (err) { return send(400, { error: err.message }); }
    }
    if (p === '/api/approvals/pending' && M === 'GET') { const no = peerNo(); return no ? send(no.status, no) : send(200, { count: listPending().length, items: listPending() }); }
    const verdict = p.match(/^\/api\/approvals\/([^/]+)\/(approve|deny)$/);
    if (verdict && M === 'POST') {
      const no = ownerLock(req, reqCtx);
      if (no) return send(no.status, no);
      const yes = verdict[2] === 'approve', vid = decodeURIComponent(verdict[1]);
      const done = vid.startsWith('sa_') ? decideApproval(vid, yes, who) : decide(vid, yes, reqCtx.remote ? `by ${who}` : '');
      return done ? send(200, { ok: true, id: vid, status: yes ? 'approved' : 'denied' }) : send(404, { error: 'nothing is waiting under that id (decided already, timed out, or the server restarted)' });
    }
    if ((id = tail(p, '/api/approvals/')) !== null && M === 'POST') {
      const b = await body();
      return send(200, { ok: decide(id, Boolean(b.ok), reqCtx.remote ? `by ${who}` : '') });
    }
    /* changes to Duet itself, made by agents in the copy: the owner looks and decides, on this PC */
    if (p === '/api/lab' && M === 'GET') return send(200, publicLab());
    if ((id = tail(p, '/api/lab/')) !== null) {
      if (M === 'GET') { const row = proposal(id); return row ? send(200, { proposal: row }) : send(404, { error: 'no such proposal' }); }
      if (M === 'POST') {
        if (reqCtx.remote) return send(403, { error: 'decide about changes to Duet on the PC' });
        const b = await body();
        if (hasPin() && !verifyPin(String(b.pin || ''))) return send(403, { error: pinWhy() });
        return send(200, { proposal: await decideProposal(id, b.ok === true, { sha: b.sha, reason: b.reason, who }) });
      }
    }
    if (p === '/api/audit' && M === 'GET') return send(200, auditList(Math.min(500, Number(url.searchParams.get('limit')) || 60)));
    if (p === '/api/audit/verify' && M === 'GET') return send(200, auditVerify());

    /* --------------------------------------------------------- evolution */
    if (p === '/api/evolution' && M === 'GET') return send(200, publicEvolution());
    if (p === '/api/evolution/run' && M === 'POST') {
      if (evo.value.running) return send(409, { error: 'a trial is already running' });
      runExperiment({ origin: who }).catch((err) => console.error('trial failed:', err.message));
      return send(200, { started: true });
    }
    if (p === '/api/evolution/stop' && M === 'POST') { stopExperiment(); return send(200, { ok: true }); }
    if (p === '/api/evolution/rules' && M === 'POST') {
      const b = await body();
      return send(200, { rules: b.add !== undefined ? addRule(b.add) : setRules(b.rules) });
    }
    if ((id = tail(p, '/api/evolution/')) !== null && p.endsWith('/toggle') && M === 'POST') return send(200, { experiment: toggleExperiment(id) });

    /* ------------------------------------------------------------- usage */
    if (p === '/api/usage' && M === 'GET') {
      const today = usageToday();
      const budgets = Object.fromEntries(bays.value.items.map((b) => [b.kind === 'main' ? 'Local' : b.name, { budget: b.budget, color: b.color }]));
      const rows = Object.entries(today).map(([source, r]) => ({ source, ...r, budget: budgets[source]?.budget || 0, color: budgets[source]?.color || 'var(--violet)' }));
      for (const [name, b] of Object.entries(budgets)) if (!today[name]) rows.push({ source: name, prompt: 0, completion: 0, msgs: 0, hours: Array(24).fill(0), budget: b.budget, color: b.color });
      const days = Object.entries(usageHistory()).sort(([a], [b]) => a.localeCompare(b)).slice(-14).map(([day, d]) => ({ day, total: Object.values(d).reduce((a, r) => a + r.prompt + r.completion, 0) }));
      return send(200, { rows, days });
    }

    /* ------------------------------------------------------------ galaxy */
    if (p === '/api/galaxy' && M === 'GET') {
      const g = gov.value;
      const allTasks = tasks(100);
      return send(200, {
        tools: TOOL_NAMES.map((t) => ({ id: t, count: toolStats.value.counts[t] || 0, last: toolStats.value.last[t] || null, plugged: !(GALAXY_CAP[t] && g.perms[GALAXY_CAP[t]] === false) && !(g.mode === 'Read-only' && ['commands', 'writes', 'spawning'].includes(GALAXY_CAP[t])) })),
        counts: toolStats.value.counts,
        identity: {
          name: P.getState().identityName || 'LOCAL-07',
          tasks: allTasks.length, done: allTasks.filter((t) => t.status === 'done').length,
          memories: memories().length, rules: evo.value.rules.length,
          days: new Set(Object.keys(usageHistory())).size,
          owners: g.pin ? 'PIN SET' : 'EQUAL · NO PIN'
        },
        objectives: objectives.value.items
      });
    }
    if (p === '/api/objectives' && M === 'POST') {
      const b = await body();
      objectives.value.items = (Array.isArray(b.items) ? b.items : []).slice(0, 12).map((o, i) => ({ id: o.id || 'o' + randomUUID().slice(0, 4), text: String(o.text || '').slice(0, 80), pct: Math.max(0, Math.min(100, Number(o.pct) || 0)), color: o.color || ['var(--cyan)', 'var(--green)', 'var(--magenta)', 'var(--yellow)'][i % 4] })).filter((o) => o.text);
      objectives.save();
      return send(200, { objectives: objectives.value.items });
    }
    if (p === '/api/identity' && M === 'POST') {
      const b = await body();
      await P.setState({ identityName: String(b.name || 'LOCAL-07').slice(0, 24).toUpperCase() });
      return send(200, { ok: true });
    }

    /* --------------------------------------------------------- workbench */
    if (p === '/api/workspace/tree' && M === 'GET') return send(200, await tree());
    if (p === '/api/workspace/file' && M === 'GET') return send(200, await readWorkspaceFile(url.searchParams.get('path')));
    if (p === '/api/workspace/open' && M === 'POST') { const b = await body(); openFolder(b.which === 'artifacts' ? ARTIFACTS_DIR : WORKSPACE); return send(200, { ok: true, path: b.which === 'artifacts' ? ARTIFACTS_DIR : WORKSPACE }); }
    if (p === '/api/term' && M === 'POST') {
      const b = await body();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      const write = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch {} };
      res.on('close', () => { if (!res.writableFinished) termStop(b.session); });
      const r = await termExec(String(b.session || 'default'), String(b.line || ''), (d) => write({ type: 'out', text: d }));
      write({ type: 'done', code: r.code, cwd: r.cwd });
      res.end();
      return true;
    }
    if (p === '/api/term/stop' && M === 'POST') { termStop(String((await body()).session || 'default')); return send(200, { ok: true }); }
    if (p === '/api/workspace' && M === 'GET') return send(200, { path: WORKSPACE, artifacts: ARTIFACTS_DIR });

    /* --------------------------------------------------------- artifacts */
    if (p === '/api/artifacts' && M === 'GET') return send(200, await artifacts(P.getBuilds, P.getRuns));
    if (p === '/api/artifacts/file' && M === 'GET') {
      const name = path.basename(String(url.searchParams.get('name') || ''));
      return send(200, await readWorkspaceFile(path.join('artifacts', name)));
    }
    if (p === '/api/artifacts/raw' && M === 'GET') {
      const name = path.basename(String(url.searchParams.get('name') || ''));
      const file = path.join(ARTIFACTS_DIR, name);
      if (!fs.existsSync(file)) return send(404, { error: 'not found' });
      // served sandboxed: an artifact page cannot call the app's API
      res.writeHead(200, { 'content-type': /\.html?$/i.test(name) ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'content-security-policy': 'sandbox allow-scripts', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(file));
      return true;
    }

    /* ------------------------------------------------- network and peers */
    if (p === '/api/network' && M === 'GET') return send(200, { ...pairInfo(), ...(hidesCode(req, reqCtx) ? { code: '' } : {}) });
    if (p === '/api/network/lan' && M === 'POST') { if (reqCtx.remote) return send(403, { error: 'change this on the PC' }); return send(200, await setLan((await body()).enabled)); }
    if (p === '/api/network/outside' && M === 'POST') { if (reqCtx.remote) return send(403, { error: 'change this on the PC' }); return send(200, await setOutside((await body()).enabled)); }
    if (p === '/api/network/code' && M === 'POST') { newCode(); return send(200, pairInfo()); }
    if (p === '/api/network/name' && M === 'POST') { setName((await body()).name); return send(200, pairInfo()); }
    if ((id = tail(p, '/api/network/sessions/')) !== null && M === 'DELETE') { revokeSession(id); return send(200, pairInfo()); }
    if (p === '/api/peers/pair' && M === 'POST') return send(200, { peer: await pairPeer(await body()) });
    /* compute nodes: paths (one per network port), status, where `auto` would send the next job */
    if (p === '/api/nodes' && M === 'GET') return send(200, { nodes: nodeLinks(), localJobs: localLoad(), autoNext: autoSource() });
    /* welcome / setup for a new install */
    if (p === '/api/setup' && M === 'GET') return send(200, await setupInfo(() => P.discoverModels()));
    if (p === '/api/setup/finish' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'set up Duet on the PC' });
      return send(200, await setupFinish(await body()));
    }
    /* hardware: scan, tuning options, changes, link tests */
    if (p === '/api/hardware' && M === 'GET') return send(200, publicHardware());
    if (p === '/api/hardware/live' && M === 'GET') return send(200, await hwLive());
    if (p.startsWith('/api/hardware/') && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'change hardware on the PC' });
      const b = await body();
      if (p === '/api/hardware/scan') { await hwScan(); return send(200, publicHardware()); }
      if (p === '/api/hardware/apply') { const r = await hwApply(String(b.option), b.scope ?? null, 'owner'); return send(r.ok ? 200 : 409, { ...r, hardware: publicHardware() }); }
      if (p === '/api/hardware/revert') { const r = await hwRevert(String(b.change || 'last'), 'owner'); return send(r.ok ? 200 : 409, { ...r, hardware: publicHardware() }); }
      if (p === '/api/hardware/linktest') { const r = await linkTest(b.node || null, Number(b.mb) || 64); return send(r.ok ? 200 : 409, { ...r, hardware: publicHardware() }); }
    }
    /* SERAVEX, the head agent */
    if (p === '/api/seravex' && M === 'GET') { ensureSeravex(); return send(200, publicSeravex()); }
    // Chat in agent mode: the head agent answers every message itself, with its memory, skills and tools
    if (p === '/api/agent/chat' && M === 'POST') {
      // the owner's paired phone may chat with the agent too (governance and the Overseer still gate every tool;
      // risky steps wait for approval); Duet peers never reach /api at all
      if (reqCtx.remote && reqCtx.session?.kind !== 'device') return send(403, { error: 'chat with the agent on the PC' });
      if (reqCtx.remote) audit(`device:${reqCtx.session?.name || 'phone'}`, 'agent chat', 'from a paired phone');
      ensureSeravex();
      const b = await body();
      const text = String(b.text || '').trim();
      if (!text) return send(400, { error: 'empty message' });
      const hist = (Array.isArray(b.history) ? b.history : []).filter((m) => m && typeof m.content === 'string' && ['user', 'assistant'].includes(m.role)).slice(-80);
      // working memory: the last turns word for word, older ones as the conversation's rolling summary
      const conv = String(b.conv || '').replace(/[^\w-]/g, '').slice(0, 64) || null;
      const { recent, summary, uncovered } = workingContext(conv, hist);
      const line = (m, n) => `${m.role === 'user' ? 'Owner' : 'You'}: ${m.content.slice(0, n)}`;
      // The window holds part of the model's context; what does not fit is in the library word for word, and the
      // passages that match this message come back exactly as they were said.
      const room = Math.max(24000, Math.floor(Math.min((Number(mindSettings().ctx_size) || 32768) * 0.5, Number(mindSettings().chat_window) || 24000) * 3.4));   // characters
      keepTurns(conv, hist);
      const each = Math.max(2400, Math.floor(room * 0.5 / Math.max(1, recent.length)));
      const askFor = [...hist.filter((m) => m.role === 'user').slice(-1).map((m) => m.content.slice(0, 300)), text.slice(0, 1200)].join(' ');
      const shown = new Set(recent.filter((m) => m.content.length <= each).map((m) => m.content.trim()));
      const back = conv && hist.length > recent.length || recent.some((m) => m.content.length > each)
        ? passages(askFor, { conv, budget: Math.min(16000, Math.floor(room * 0.2)), minCover: 0.15 }).hits.filter((h) => ![...shown].some((s) => s.includes(h.text))) : [];
      const convo = [summary ? `(Summary of the earlier part of this conversation: ${summary})` : '',
        back.length ? `(Said earlier in this conversation, word for word:\n${back.map((h) => `- ${h.title}: ${h.text}`).join('\n')})` : '',
        ...uncovered.slice(-12).map((m) => line(m, 500)), ...recent.map((m) => line(m, each))].filter(Boolean).join('\n\n');
      // a message too long for the window: kept whole in the library, the model gets its start, its end and what matches
      let said = text;
      if (text.length > room) {
        const d = addDoc({ kind: 'paste', title: `Text the owner sent (${text.slice(0, 60).replace(/\s+/g, ' ')}…)`, conv: conv || '', text });
        const ask = `${text.slice(0, 700)} ${text.slice(-900)}`;
        const p = passages(ask, { docs: [d.id], budget: Math.floor(room * 0.6) });
        said = `${text.slice(0, 5000)}\n\n[This text is ${text.length.toLocaleString('en-US')} characters long. All of it is in the library as ${d.id}: library_read reads it in order, library_search finds passages. Matching passages:]\n${p.hits.sort((a, b) => a.seq - b.seq).map((h) => `(passage ${h.seq}) ${h.text}`).join('\n[…]\n')}\n\n[The end of the text:]\n${text.slice(-4000)}`;
      }
      const task = `${convo ? `Conversation so far:\n${convo}\n\n` : ''}Owner (in the chat window, now): ${said}\n\n` +
        `(You are chatting with the owner. Be quick and direct: the answer comes first, as short as the question allows; a greeting gets one short line. No menus of what you could do, no closing offers, no checklists unless asked. Markdown is fine. For plain conversation, your own work and things you know for certain, just reply. When the answer depends on facts that change or that you are not certain of (news, prices, versions, laws, people, products, statistics, health, anything after your training), call research first and answer from its sources with [n] links; do not answer such questions from memory. For something said long ago or in a stored text, use library_search. Use the other tools, your crew and skills when the message asks you to do, check, build or find something. If you could not confirm something, say so.)`;
      // retrieval (skills, memories) searches the owner's words with the last turn for context, not the wrapper
      const lastQ = hist.filter((m) => m.role === 'user').slice(-1).map((m) => m.content.slice(0, 400));
      const t = dispatch({ text: task, bay: 'local', pod: SERAVEX, origin: 'owner', query: [...lastQ, text.slice(0, 4000)].join('\n') });
      // after the reply: learn durable facts from the owner's message, and fold old turns into the working summary
      waitTask(t.id).then((done) => {
        if (!['done', 'unfinished'].includes(done.status)) return;
        try { keepTurns(conv, [{ role: 'user', content: text }, { role: 'assistant', content: String(done.output || '') }]); } catch { /* the reply matters more */ }
        rememberTurn({ owner: text, reply: done.output, origin: reqCtx.remote ? 'phone' : 'chat' }).then((r) => { done.remembered = r.actions; }).catch(() => {});
        updateWorking(conv, [...hist, { role: 'user', content: text }, { role: 'assistant', content: String(done.output || '') }]).catch(() => {});
      });
      return send(200, { task: t });
    }
    if (p === '/api/library' && M === 'GET') return send(200, { items: listDocs(), stats: libraryStats() });
    if (p.startsWith('/api/library/') && M === 'DELETE') { if (reqCtx.remote) return send(403, { error: 'manage the library on the PC' }); return send(200, { removed: removeDoc(decodeURIComponent(p.slice(13))) }); }
    /* SERAVEX's personality: the owner's to read and steer, never a paired peer's (personality.js) */
    if (p === '/api/seravex/personality' || p.startsWith('/api/seravex/personality/')) {
      const no = reqCtx.remote ? ownerLock(req, reqCtx) : null;
      if (no) return send(no.status, no);
      if (!personalityOn()) return M === 'GET' ? send(200, { enabled: false }) : send(409, { error: 'the personality engine is off (DUET_PERSONALITY_ENGINE=0)' });
      if (p === '/api/seravex/personality' && M === 'GET') return send(200, personality.view());
      if (p === '/api/seravex/personality/diff' && M === 'GET') { const r = personality.diff(url.searchParams.get('a') || 'current', url.searchParams.get('b') || 'current'); return send(r.ok ? 200 : 404, r); }
      if (M === 'POST' && (p === '/api/seravex/personality/reflect' || p === '/api/seravex/personality/rollback')) {
        if (reqCtx.remote) return send(403, { error: 'steer SERAVEX on the PC' });
        const b = await body();
        if (p.endsWith('/reflect')) return send(200, personality.reflect({ interaction: b.interaction, outcome: b.outcome, feedback: b.feedback, toneSignals: b.toneSignals, milestone: b.milestone, habit: b.habit }, 'explicit'));
        const r = personality.rollback(String(b.snapshotId || ''));
        return send(r.ok ? 200 : 404, r);
      }
    }
    if (p === '/api/seravex/ask' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'command SERAVEX on the PC' });
      ensureSeravex();
      const b = await body();
      return send(200, { task: dispatch({ text: b.text, bay: 'local', pod: SERAVEX, origin: 'owner' }) });
    }
    if (p === '/api/seravex/bench' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'run benchmarks on the PC' });
      const r = await engineBench();
      return r.isError ? send(409, { error: r.content }) : send(200, JSON.parse(r.content));
    }
    if (p === '/api/seravex/cycle' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'command SERAVEX on the PC' });
      ensureSeravex();
      const b = await body();
      return send(200, { task: dispatch({ text: cyclePrompt(b.goal), bay: 'local', pod: SERAVEX, origin: 'owner' }) });
    }
    if ((id = tail(p, '/api/nodes/')) !== null && p.endsWith('/address') && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'manage nodes on the PC' });
      return send(200, { node: addNodeAddress(id, (await body()).host) });
    }
    if ((id = tail(p, '/api/peers/')) !== null && M === 'DELETE') { unpairPeer(id); return send(200, pairInfo()); }

    /* ---------------------------------------------------- model sources */
    if (p === '/api/sources' && M === 'GET') return send(200, { sources: await sources() });
    if (p === '/api/models/scan' && M === 'GET') {
      const [list, discovered] = await Promise.all([sources(), Promise.resolve(P.discoverModels())]);
      return send(200, { sources: list, discovered });
    }

    /* ------------------------------------------------------ engine host */
    /* Loading is always the owner's action: nothing loads a model on its own.
       Memory is never touched by a load, unload or switch. */
    if (p === '/api/engine' && M === 'GET') return send(200, hostStatus());
    // live engine telemetry for the HUD: speed of the last reply, VRAM, expert placement, state cache
    if (p === '/api/engine/telemetry' && M === 'GET') {
      const st = hostStatus();
      if (st.state !== 'ready') return send(200, { state: st.state, model: st.model || null });
      try {
        const r = await fetch(`http://127.0.0.1:${st.port}/health`, { signal: AbortSignal.timeout(800) });
        const h = await r.json();
        return send(200, { state: 'ready', model: st.model, engine: h.engine, core: h.core || null });
      } catch { return send(200, { state: st.state, model: st.model }); }
    }
    if (p === '/api/engine/load' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'load models on the PC' });
      const b = await body();
      backupNow(); // a copy of memory before any model change
      return send(200, await loadModel(b));
    }
    if (p === '/api/engine/unload' && M === 'POST') return send(200, await unloadModel());

    /* ---------------------------------------------------- the Matrix mind */
    if (p === '/api/mind' && M === 'GET') return send(200, { settings: mindSettings() });
    if (p === '/api/mind' && M === 'POST') {
      const patch = (await body()).settings || {}, no = ownerPatch(patch) ? ownerLock(req, reqCtx) : null;
      if (no) return send(no.status, no);
      const st = saveSettings(patch);
      liveGpuLimit(st.gpu_limit_pct ?? 100);
      return send(200, { settings: st });
    }
    if (p === '/api/mind/episode' && M === 'POST') {
      const b = await body();
      return send(200, { memory: await storeEpisode(b.thread, b.source || 'main') });
    }
    if (p === '/api/backup' && M === 'POST') return send(200, { dir: backupNow() });

    /* ------------------------------------------------------------- misc */
    if (p === '/api/updates' && M === 'GET') return send(200, await checkUpdates());
    if (p === '/api/install-forge' && M === 'POST') {
      if (reqCtx.remote) return send(403, { error: 'run this on the PC' });
      const script = path.join(P.root, 'scripts', process.platform === 'win32' ? 'install-forge.ps1' : 'install-forge.sh');
      if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '"Duet Forge install"', 'powershell', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd: P.root, detached: true, stdio: 'ignore', windowsHide: false }).unref();
      else spawn('x-terminal-emulator', ['-e', 'bash', script], { cwd: P.root, detached: true, stdio: 'ignore' }).on('error', () => {
        const log = fs.openSync(path.join(P.dataDir, 'forge-install.log'), 'w');   // no terminal program: run it in the background
        spawn('bash', [script], { cwd: P.root, detached: true, stdio: ['ignore', log, log] }).on('error', () => {}).unref();
        fs.closeSync(log);
      }).unref();
      audit(who, 'install forge', script);
      return send(200, { ok: true, script });
    }
    if (p === '/api/profile' && M === 'GET') return send(200, { ...(await dataSize()), dataDir: P.dataDir, version: APP_VERSION });
    if (p === '/api/chats' && M === 'GET') return send(200, { items: chats.value.items });
    if (p === '/api/chats' && M === 'POST') {
      const b = await body();
      const thread = (Array.isArray(b.thread) ? b.thread : []).slice(-200);
      if (!thread.length) return send(200, { ok: true });
      const cid = String(b.id || 'c_' + randomUUID().slice(0, 8));
      const first = thread.find((t) => t.role === 'user')?.text || 'chat';
      const item = { id: cid, title: String(first).slice(0, 60), at: new Date().toISOString(), thread };
      chats.value.items = [item, ...chats.value.items.filter((c) => c.id !== cid)].slice(0, 50);
      chats.save();
      return send(200, { id: cid });
    }
  } catch (err) {
    if (!res.headersSent) return send(err.status || 400, { error: err.message });
    res.end();
    return true;
  }
  return false;
}

/* ---------------------------------------------------------- peer DMX/1 */
/* Paired Duet peers (and phones) use this machine's main engine over DMX/1. */
export async function peerApi(req, res, url, session) {
  const st = P.getState();
  if (url.pathname === '/dmx/1/memory/changes' && req.method === 'GET') {
    try {
      const out = serveChanges(url.searchParams.get('since'));
      if (out.records.length) audit(`peer:${session.name}`, 'memory sync out', `${out.records.length} records`);
      return sendJson(res, 200, out);
    } catch (err) { return sendJson(res, err.status || 500, { error: err.message }); }
  }
  return dmxServe(req, res, url, {
    node: { id: pairInfo().id, name: pairInfo().name },
    readBody,
    measure: (text) => countTokens(text),
    engines: async () => {
      const ids = st.provider === 'sim' ? simModels.map((m) => m.id) : await listModels(resolve('main'));
      return ids.map((e) => ({ engine: e, label: e, origin: st.identityName || 'duet' }));
    },
    exchange: ({ engine, messages, params, signal }) => streamChat({ source: 'main', model: engine, messages, params, signal }),
    onExchange: (engine, n) => audit(`peer:${session.name}`, 'peer exchange', `${engine || 'default'} · ${n} turns`),
    agentTask: async (task, from) => {
      if (!mindSettings().peer_agent_tasks) { const e = new Error('this Duet does not take tasks from other agents · its owner turns on Matrix → "Let paired Duets\' agents give my agent tasks"'); e.status = 403; throw e; }
      if (!task.trim()) { const e = new Error('empty task'); e.status = 400; throw e; }
      ensureSeravex();
      const t = dispatch({ text: `[A task from ${from || session.name}'s agent, on a paired Duet PC. Do it, then answer them in your final message.]\n\n${task}`.slice(0, 20000), bay: 'local', pod: SERAVEX, origin: `peer:${session.name}` });
      return { id: t.id };
    },
    agentStatus: async (id) => {
      const t = getTask(id);
      if (!t || t.origin !== `peer:${session.name}`) return null;   // a peer sees only the tasks it gave
      return { status: t.status, output: t.output || '', error: t.error || null };
    },
    load: async (model) => {
      if (!mindSettings().node_remote_load) { const e = new Error('this node does not accept remote loads · its owner turns on Matrix → Compute nodes → "Let paired PCs load models here"'); e.status = 403; throw e; }
      audit(`peer:${session.name}`, 'remote model load', model);
      const fit = fitModel(modelBytes(model));
      if (fit.where === 'too-big') { const e = new Error(`model too big for this node: ${fit.note}`); e.status = 409; throw e; }
      await loadModel({ model, kind: 'auto' });
      return { state: hostStatus().state, model, fit };
    },
    // what a controller needs to decide whether to send this node work (and how big a model it can hold)
    status: async () => {
      const h = hostStatus();
      const out = { ready: st.provider === 'host' ? h.state === 'ready' : st.provider !== 'sim', busy: localLoad(), model: h.model ? String(h.model).split(/[\\/]/).pop() : null, engine: h.engine || st.provider, tps: 0, vram_used_gb: null, vram_total_gb: null, cpu_load: os.loadavg()[0],
        compute: computeCaps(), experts_in_vram: null, cpu_tier: null };
      if (h.state === 'ready') {
        try {
          const r = await fetch(`http://127.0.0.1:${h.port}/health`, { signal: AbortSignal.timeout(800) });
          const j = await r.json();
          out.tps = Math.round(j.core?.last?.decode_tps || 0);
          out.vram_used_gb = j.core?.vram_used_gb ?? null; out.vram_total_gb = j.core?.vram_total_gb ?? null;
          if (j.core?.experts_total) out.experts_in_vram = `${j.core.expert_slots}/${j.core.experts_total}`;
          out.cpu_tier = j.core?.cpu_experts ?? null;
        } catch {}
      }
      return out;
    }
  });
}
