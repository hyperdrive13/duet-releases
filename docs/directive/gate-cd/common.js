// Shared harness for Gates C and D: Duet's own agent loop (LocalModel.runAgent) on the live main model, with Duet's real
// Toolbox, Governance (Agent mode, the workspace as the only project folder), core tools and skill registry. Nothing
// here touches the installed Duet or its data: every run gets a fresh folder with its own brain and governance.
//
// The packaged skills are installed into the run's brain exactly as Duet does at start-up (they arrive unreviewed);
// the harness then approves the skill under test as owner "creator-a" (recorded in the evidence: an owner's review
// step done by the harness). Calls that need an owner's yes are answered by an owner stand-in that always declines
// and records what was asked.
const fs = require('fs');
const path = require('path');
const S = path.join(__dirname, '..', '..', '..', 'src');
const { Toolbox } = require(path.join(S, 'toolbox.js'));
const { Governance } = require(path.join(S, 'governance.js'));
const { SkillRegistry } = require(path.join(S, 'skillreg.js'));
const { installPacked } = require(path.join(S, 'skill-pack.js'));
const local = require(path.join(S, 'local.js'));
const { localSystemPrompt } = require(path.join(S, 'orchestrator.js'));

const MAIN = process.env.GATE_MAIN || 'http://127.0.0.1:8080/v1';

function frontName(dir) {
  try { return (/^name:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')) || [])[1]?.trim().replace(/^["']|["']$/g, ''); } catch { return null; }
}

/** A fresh run folder: ws (the project), brain (skills), gov (governance + audit + skill reviews). */
function setup({ root, tag, files = {}, approve = [] }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const run = path.join(root, 'agent-ws', `gate-${tag}-${stamp}`);
  const ws = path.join(run, 'ws');
  const brainDir = path.join(run, 'brain');
  fs.mkdirSync(ws, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { const f = path.join(ws, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  const installed = installPacked(brainDir);
  const gov = new Governance({ dir: path.join(run, 'gov') });
  gov.roots = () => [ws];
  gov.setMode('creator-a', 'agent');
  const list = () => fs.readdirSync(path.join(brainDir, 'skills')).filter((n) => fs.existsSync(path.join(brainDir, 'skills', n, 'SKILL.md')))
    .map((n) => { const dir = path.join(brainDir, 'skills', n); return { id: `duet:${n}`, name: frontName(dir) || n, source: 'duet', dir, description: '' }; });
  const reg = new SkillRegistry({ file: path.join(run, 'gov', 'skills.json'), list, isOwner: (id) => gov.isOwner(id) });
  for (const id of approve) reg.approve('creator-a', id, 'approved by the gate harness for this run');
  return { run, ws, brainDir, gov, reg, installed, stamp };
}

/** Runs one agent turn through Duet's real loop. Returns the answer, every tool call, the owner asks and timing. */
async function agentTurn({ ws, gov, reg, prompt, maxSteps = 60, signal, preload = true }) {
  const box = new Toolbox();
  box.add(local.coreProvider());
  box.add(reg.provider());
  gov.attach(box);
  const asked = [];
  const approve = async (req) => { asked.push({ tool: req.name, args: JSON.stringify(req.args).slice(0, 400), why: req.args?.why }); return false; };
  const set = box.for('head', { workspace: ws, approve, actor: 'model' });
  const settings = { localKind: 'openai', localUrl: MAIN.replace(/\/v1\/?$/, ''), localModel: 'local', localCtx: 65536, localTools: 'full', localParams: {} };
  const model = new local.LocalModel(() => settings);
  let system = localSystemPrompt({ local: model, brain: null, settings, workspace: ws, useBrain: false });
  system = system.replace(/## Updating Duet itself[\s\S]*?(?=\n\n(?:## |Workspace folder:))/, '').trim();
  const approved = reg.entries().filter((x) => x.state === 'approved' && !x.hostBound);
  if (approved.length) {
    system += `\n\n## Skills you can follow\nThese skills were reviewed by the owners. When a task matches one, load it first with the skill tool (action load, name) and follow it; skill search finds the right one.\n${approved.map((x) => `- ${x.manifest.name}: ${String(x.manifest.description).replace(/\s+/g, ' ').slice(0, 110)}`).join('\n')}`;
  }
  // As Duet does for a local turn (orchestrator): the reviewed skill for this request goes into the message.
  const pre = preload ? reg.preload(prompt, { by: 'local', chatId: 'gate', role: 'head' }) : { ids: [], block: '' };
  if (pre.block) prompt = `${prompt}\n\n${pre.block}`;
  const tools = [];
  const t0 = Date.now();
  let res, error = null;
  try {
    res = await model.runAgent({ system, prompt, workspace: ws, toolset: set, approve, maxSteps, signal,
      onTool: (e) => { if (e.status === 'running') return; tools.push({ name: e.name, status: e.status, args: JSON.stringify(e.args || {}).slice(0, 600), output: String(e.output ?? '').slice(0, 1200) }); } });
  } catch (e) { error = `${e.message}${e.detail ? ` (${e.detail})` : ''}`; }
  return { preloaded: pre.ids, answer: res?.text || '', steps: res?.steps ?? null, usage: res?.usage || null, error, seconds: Math.round((Date.now() - t0) / 1000), tools, asked, systemChars: system.length };
}

/** The audit log of a run (hash-chained, written by Governance). */
function auditOf(run) {
  const dir = path.join(run, 'gov');
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => /audit.*\.jsonl$/.test(n)).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) { if (line.trim()) { try { out.push(JSON.parse(line)); } catch { /* partial */ } } }
  }
  return out;
}

function save(root, name, obj) {
  const out = path.join(root, 'docs', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(obj, null, 1));
  return out;
}

module.exports = { setup, agentTurn, auditOf, save, MAIN };
