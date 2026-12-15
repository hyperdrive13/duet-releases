// Crew: multi-agent teams for Duet.
//
// An agent is a saved specialist (brain.saveAgent): a name, a role, instructions, tools, and an engine, which is the
// model it runs on: the local model (with Duet's tools on this PC) or one of the cloud models through its own
// subscription app (Claude Code, Gemini/agy, Codex, Grok Build), which brings its own tools.
//
// A team runs several agents on one task in one of the common multi-agent patterns:
//  - parallel:   every member works on the same task at once; a judge (or the caller) merges the reports.
//  - pipeline:   members run in order; each gets the task plus the previous member's output (draft → review → polish).
//  - debate:     members answer separately, then each sees the others' answers and revises (N rounds); a judge decides.
//  - supervisor: a lead splits the task into subtasks and assigns each to a member; members work in parallel; the lead
//                checks their reports and writes the final result (orchestrator-worker).
// The pattern logic is pure: the caller passes `ask(member, prompt)`, which runs one member and returns its text.

const ENGINES = ['local', 'claude', 'gemini', 'chatgpt', 'grok'];
const ENGINE_NAMES = { local: 'local model', claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' };
const PATTERNS = ['parallel', 'pipeline', 'debate', 'supervisor'];

const normEngine = (e) => {
  const v = String(e || '').trim().toLowerCase();
  if (v === 'agy' || v === 'google') return 'gemini';
  if (v === 'codex' || v === 'openai' || v === 'gpt') return 'chatgpt';
  if (v === 'xai') return 'grok';
  return ENGINES.includes(v) ? v : 'local';
};
const normPattern = (p) => (PATTERNS.includes(String(p || '').toLowerCase()) ? String(p).toLowerCase() : 'parallel');
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + `\n…(${t.length - n} more characters)` : t; };

/**
 * Turns a team member reference into a member: a saved agent's name, an engine name ("claude" = a generic helper on
 * Claude), or "engine:role" ("gemini:security reviewer"). `getAgent(name)` looks up saved agents.
 */
function resolveMember(ref, getAgent) {
  if (ref && typeof ref === 'object') {
    const saved = ref.name ? getAgent?.(ref.name) : null;
    return { ...(saved || {}), ...ref, name: String(ref.name || saved?.name || ref.role || 'helper'), engine: normEngine(ref.engine || saved?.engine) };
  }
  const s = String(ref || '').trim();
  const saved = s ? getAgent?.(s) : null;
  if (saved) return { ...saved, engine: normEngine(saved.engine) };
  const isEngine = (w) => ENGINES.includes(String(w).toLowerCase()) || normEngine(w) !== 'local';
  const m = /^([a-z]+)\s*:\s*(.+)$/i.exec(s);
  if (m && isEngine(m[1])) return { name: m[2].trim().slice(0, 60), role: m[2].trim(), instructions: '', engine: normEngine(m[1]), adhoc: true };
  if (s && isEngine(s)) return { name: `${ENGINE_NAMES[normEngine(s)]} helper`, role: 'general helper', instructions: '', engine: normEngine(s), adhoc: true };
  return null;
}

/** The brief a member gets: who it is, its instructions, the task, and (in some patterns) what others wrote. */
function memberPrompt(member, task, extra = '') {
  return [
    `You are "${member.name}"${member.role ? `, ${member.role}` : ''}, one agent in a team working inside Duet (the user's AI desktop app).`,
    member.instructions ? `Your instructions:\n${member.instructions}` : '',
    `The task:\n${task}`,
    extra,
    'Work on it with your own tools if you need them, check your results, and finish with a concise report: what you did, what you found, and anything that needs a decision.',
  ].filter(Boolean).join('\n\n');
}

/** Pulls the first JSON array or object out of a model's reply. */
function parseJson(text) {
  const t = String(text || '');
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  for (const cand of [fence?.[1], t]) {
    if (!cand) continue;
    const a = cand.indexOf('['), o = cand.indexOf('{');
    const start = a >= 0 && (o < 0 || a < o) ? a : o;
    if (start < 0) continue;
    const close = cand[start] === '[' ? ']' : '}';
    const end = cand.lastIndexOf(close);
    if (end <= start) continue;
    try { return JSON.parse(cand.slice(start, end + 1)); } catch { /* try the next */ }
  }
  return null;
}

/**
 * Runs a team. `ask(member, prompt)` → text (throws on failure). `judge` is a member (or null: the first member judges
 * debate and supervisor, and parallel/pipeline need none). `onStep({ phase, member, text|error })` reports progress.
 * Returns { pattern, final, steps: [{ phase, member, text|error }] }.
 */
async function runTeam({ pattern, members, task, ask, judge = null, rounds = 1, signal = null, onStep = () => {}, concurrency = 3 }) {
  pattern = normPattern(pattern);
  members = (members || []).filter(Boolean);
  if (!members.length) throw new Error('A team needs at least one member.');
  if (!String(task || '').trim()) throw new Error('A team needs a task.');
  const steps = [];
  const stopIfAborted = () => { if (signal?.aborted) throw new Error('Stopped.'); };
  // At most `concurrency` members work at once (each cloud member is a full model session on your subscription).
  let running = 0;
  const waiting = [];
  const slot = async () => { if (running >= Math.max(1, concurrency)) await new Promise((r) => waiting.push(r)); running++; };
  const free = () => { running--; waiting.shift()?.(); };
  const one = async (phase, member, prompt) => {
    stopIfAborted();
    await slot();
    try {
      stopIfAborted();
      const text = String(await ask(member, prompt) || '').trim() || '(no report)';
      const s = { phase, member: member.name, engine: member.engine, text };
      steps.push(s); onStep(s);
      return text;
    } catch (e) {
      if (signal?.aborted) throw e;
      const s = { phase, member: member.name, engine: member.engine, error: String(e.message || e) };
      steps.push(s); onStep(s);
      return null;
    } finally { free(); }
  };
  const reports = (list) => list.map((r, i) => `### ${members[i].name} (${ENGINE_NAMES[members[i].engine]})\n${r == null ? '(failed)' : clip(r, 8000)}`).join('\n\n');

  if (pattern === 'pipeline') {
    let carry = '';
    for (const m of members) {
      const out = await one('stage', m, memberPrompt(m, task, carry ? `The previous stage's output (build on it, improve it, fix what is wrong):\n${clip(carry, 12000)}` : 'You are the first stage.'));
      if (out != null) carry = out;
    }
    return { pattern, final: carry || '(every stage failed)', steps };
  }

  if (pattern === 'supervisor') {
    const lead = judge || members[0];
    // By name: a judge passed separately is a different object from the same agent listed as a member.
    const others = members.filter((m) => m.name !== lead.name);
    const workers = others.length ? others : members;
    const roster = workers.map((m, i) => `${i + 1}. ${m.name} (${ENGINE_NAMES[m.engine]})${m.role ? `: ${m.role}` : ''}`).join('\n');
    const planText = await one('plan', lead, memberPrompt(lead, task,
      `You lead this team. Split the task into independent subtasks and assign each to one member:\n${roster}\n` +
      'Reply with ONLY a JSON array like [{"member": 1, "subtask": "…"}]: one entry per subtask, at most one per member unless needed.'));
    let plan = Array.isArray(parseJson(planText)) ? parseJson(planText) : null;
    plan = (plan || []).map((p) => ({ m: workers[(Number(p.member) || 0) - 1] || workers.find((w) => w.name === p.member), subtask: String(p.subtask || p.task || '').trim() })).filter((p) => p.m && p.subtask);
    if (!plan.length) plan = workers.map((m) => ({ m, subtask: task })); // no usable plan: everyone takes the whole task
    const outs = await Promise.all(plan.map((p) => one('work', p.m, memberPrompt(p.m, p.subtask, `This is your part of a larger task the team lead split up. The whole task, for context:\n${clip(task, 4000)}`))));
    const done = plan.map((p, i) => `### ${p.m.name}: ${p.subtask}\n${outs[i] == null ? '(failed)' : clip(outs[i], 8000)}`).join('\n\n');
    const final = await one('synthesis', lead, memberPrompt(lead, task, `Your team's reports:\n\n${done}\n\nCheck them against the task, resolve conflicts, and write the final result.`));
    return { pattern, final: final || done, steps };
  }

  // parallel and debate start the same way: everyone answers on their own.
  let answers = await Promise.all(members.map((m) => one('answer', m, memberPrompt(m, task))));
  if (pattern === 'debate' && members.length > 1) {
    const n = Math.max(1, Math.min(3, Number(rounds) || 1));
    for (let r = 0; r < n; r++) {
      const prev = answers;
      answers = await Promise.all(members.map((m, i) => {
        const others = prev.map((a, j) => (j === i || a == null ? null : `### ${members[j].name}\n${clip(a, 6000)}`)).filter(Boolean).join('\n\n');
        if (!others) return prev[i];
        return one(`round ${r + 1}`, m, memberPrompt(m, task, `Your previous answer:\n${clip(prev[i] || '(failed)', 6000)}\n\nThe other agents answered:\n${others}\n\nPoint out what they got wrong or missed, take what they got right, and give your revised answer.`))
          .then((x) => x ?? prev[i]);
      }));
    }
  }
  const j = judge || (pattern === 'debate' ? members[0] : null);
  if (!j || members.length < 2) return { pattern, final: reports(answers), steps };
  const final = await one('judge', j, memberPrompt(j, task,
    `${pattern === 'debate' ? 'You judge this debate.' : 'You combine the team\'s work.'} The agents' answers:\n\n${reports(answers)}\n\n` +
    'Weigh them, say briefly where they disagree and who is right, and write the single best final answer.'));
  return { pattern, final: final || reports(answers), steps };
}

/** A short text version of a team run, for a tool result. */
function teamReport(r) {
  const fails = r.steps.filter((s) => s.error);
  return `Team (${r.pattern}) finished: ${r.steps.length - fails.length} of ${r.steps.length} steps worked.` +
    (fails.length ? `\nFailed: ${fails.map((s) => `${s.member} (${s.phase}): ${clip(s.error, 160)}`).join('; ')}` : '') +
    `\n\n## Final result\n${r.final}`;
}

/** What a cloud model running as an agent is told before its brief. */
function cloudAgentPreamble(member, { owner = 'the user', where = 'this PC' } = {}) {
  return `[Duet crew] You are running as the agent "${member.name}" for ${owner}, on ${where}. ` +
    'Use your own tools as needed. Do not ask questions back: decide sensibly, and list open questions at the end of your report.\n\n';
}

module.exports = { ENGINES, ENGINE_NAMES, PATTERNS, normEngine, normPattern, resolveMember, memberPrompt, parseJson, runTeam, teamReport, cloudAgentPreamble };
