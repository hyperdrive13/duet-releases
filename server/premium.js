/* Premium models over the subscriptions the owner is already signed in to: Claude through Claude Code (claude -p),
   Gemini through Google's Antigravity CLI (agy -p), Grok through xAI's Grok CLI (grok -p). No API key is read or stored
   here: each CLI uses its own sign-in. Grok's can be renewed from a phone: signIn() gives the page to open.

   Two uses:
     - a bay: a chat or task runs on that model. Duet's tools are offered to it in the prompt, so every action still goes
       through governance and the Overseer. The CLI's own tools (files, commands, browser) are switched off.
     - a helper: the local agent asks one question with the ask_premium tool and goes on with the answer.
   What a helper is asked leaves this PC, so: a daily limit, no text that looks like a key, and an audit line per call. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DATA, store, audit, knobs, recordUsage } from './core.js';
import { killTree } from './platform.js';

export const PREMIUM_DIR = path.join(DATA, 'premium');      // an empty folder the CLIs run in
// what a call left behind that was cut off by a crash or a restart: the whole conversation in plain text. Only old ones, a second process may be asking right now (a call takes 5 minutes at most)
try { for (const f of fs.readdirSync(PREMIUM_DIR)) { const p = path.join(PREMIUM_DIR, f); if (/^(ask|sys|set)-/.test(f) && Date.now() - fs.statSync(p).mtimeMs > 10 * 60_000) fs.rmSync(p, { force: true }); } } catch { /* no folder yet */ }
const used = store('premium.json', { day: '', calls: {}, conversations: [] });

const HOME = os.homedir(), LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const EXE = process.platform === 'win32' ? '.exe' : '';
const PLACES = {
  claude: ['claude', [path.join(HOME, '.local', 'bin', `claude${EXE}`)]],
  gemini: ['agy', [path.join(LOCAL, 'agy', 'bin', `agy${EXE}`), path.join(HOME, '.local', 'bin', `agy${EXE}`)]],
  grok: ['grok', [path.join(HOME, '.grok', 'bin', `grok${EXE}`)]]
};
export const CLI = {
  claude: { name: 'Claude', via: 'Claude Code', model: 'opus', quick: 'haiku', models: ['opus', 'sonnet', 'haiku'], good: 'code review, hard bugs, plans, careful writing' },
  gemini: { name: 'Gemini', via: 'Antigravity CLI', model: 'gemini-helium-medium', quick: 'gemini-helium-low', models: ['gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'], good: 'a second opinion, long texts, facts to check against another model' },
  grok: { name: 'Grok', via: 'Grok CLI', model: 'grok-4.7-medium', quick: 'grok-4.7-low', models: ['grok-4.7-low', 'grok-4.7-medium', 'grok-4.7-high', 'grok-4.7-xhigh'], good: 'bug hunting, code, a fresh look when the others agree too easily' }
};
const found = new Map();
export function cliPath(who) {
  if (process.env.DUET_PREMIUM === '0' || !PLACES[who]) return null;
  const hit = found.get(who);
  if (hit && Date.now() - hit.at < 60_000) return hit.path;
  const [name, places] = PLACES[who];
  const p = [...places, ...String(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, name + EXE))].find((x) => { try { return fs.statSync(x).isFile(); } catch { return false; } }) || null;
  found.set(who, { at: Date.now(), path: p });
  return p;
}
export const cliReady = (who) => Boolean(cliPath(who));

/* ---- what is left of the owner's plan. The plan is theirs first: helpers and benchmarks stop while a reserve is left. */
const limits = () => (used.value.limits ||= {});
export const reserve = () => Math.max(0, Math.min(90, Number(knobs.settings?.premium_reserve ?? 40))) / 100;
export function noteLimit(who, { left, until }) { limits()[who] = { left, until: until || 0, at: Date.now() }; used.save(); }
/* "Resets in 158h18m8s" -> ms */
export const resetIn = (msg) => { const m = /resets? in\s+(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(String(msg)); return m ? ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 60_000 + Number(m[4] || 0) * 1000 : 0; };
/* "Gemini Models  Weekly Limit Remaining  0%  2026-12-28T23:23:44Z" lines -> the tightest one */
export function parseUsage(text) { let r = null; for (const m of String(text).matchAll(/(\d+(?:\.\d+)?)%\s+(\d{4}-\d\d-\d\dT[\d:.]+Z)?/g)) { const left = Number(m[1]) / 100; if (!r || left < r.left) r = { left, until: m[2] ? Date.parse(m[2]) : 0 }; } return r; }
/* Free to ask: false while it rests (used up, or down to the reserve) until its limit starts again. When nobody could say
   when that is, it is looked at again after six hours: resting for good would be the end of it. */
const LOOK_AGAIN = 6 * 3600_000;
export function rested(who, keep = reserve()) { const l = limits()[who]; return !l || l.left > keep || Date.now() > (l.until || l.at + LOOK_AGAIN); }
/* Fresh numbers: agy has a command for it; Claude Code tells with every answer (readEvent). */
export async function quota(who, maxAge = 10 * 60_000) {
  const l = limits()[who]; if (l && Date.now() - l.at < maxAge) return l; let p = null;
  if (who === 'gemini' && cliPath('gemini')) { const out = await new Promise((res) => { let o = ''; const c = spawn(cliPath('gemini'), ['usage'], { env: cleanEnv(), windowsHide: true }); const t = setTimeout(() => killTree(c), 30_000); c.stdout.on('data', (d) => { o += d; }); c.on('error', () => res('')); c.on('close', () => { clearTimeout(t); res(o); }); c.stdin.end(); }); p = parseUsage(out); if (p) noteLimit('gemini', p); }
  if (who === 'grok' && cliPath('grok')) { p = parseGrokUsage((await runGrok(['usage'], 30_000)).out); if (p) noteLimit('grok', p); }
  if (!p && who !== 'claude' && l && !l.until && l.left <= reserve()) noteLimit(who, l);      // still no number: it rests on, the reserve is the owner's
  return limits()[who] || null;
}
/* "Weekly limit: 7%" (used, not left) and "Next reset: December 28, 18:47"; of several limits the tightest one, with its own reset */
export function parseGrokUsage(text, now = new Date()) {
  const rows = [...String(text).matchAll(/limit:\s*(\d+(?:\.\d+)?)%((?:(?!limit:)[\s\S])*)/gi)].map((m) => ({ used: Number(m[1]), rest: m[2] })); if (!rows.length) return null;
  const top = rows.reduce((a, b) => (b.used > a.used ? b : a));
  const m = /reset:\s*([A-Z][a-z]+ \d+),?\s*(\d+:\d+)/.exec(rows.length > 1 ? top.rest : text); let until = m ? Date.parse(`${m[1]}, ${now.getFullYear()} ${m[2]}`) || 0 : 0;
  if (until && until < now.getTime() - 86400_000) until = Date.parse(`${m[1]}, ${now.getFullYear() + 1} ${m[2]}`);
  return { left: Math.max(0, 1 - top.used / 100), until };
}
function runGrok(args, ms) {
  return new Promise((res) => { let out = ''; const c = spawn(cliPath('grok'), args, { env: cleanEnv(), windowsHide: true }); const t = setTimeout(() => killTree(c), ms);
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { out += d; }); c.on('error', () => { clearTimeout(t); res({ code: -1, out }); }); c.on('close', (code) => { clearTimeout(t); res({ code, out }); }); c.stdin.end(); });
}
/* Grok's sign-in without a browser on this PC: the CLI prints a page, the owner opens it on any device. Asked for again,
   it gives the same page while that one still waits. */
let signing = null;
export function signIn() {
  if (!cliPath('grok')) return Promise.reject(new Error('the Grok CLI is not installed on this PC'));
  if (signing) return signing.page;
  const c = spawn(cliPath('grok'), ['login', '--device-auth'], { env: cleanEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }), me = signing = { page: null };
  const t = setTimeout(() => killTree(c), 15 * 60_000);
  me.page = new Promise((res, rej) => {
    let out = ''; const slow = setTimeout(() => { killTree(c); rej(new Error('the Grok CLI gave no sign-in page')); }, 40_000);
    const look = (d) => { out += d; const m = /https:\/\/(?:[\w-]+\.)*(?:cursor\.com|x\.ai|grok\.com)\/\S+(?=\s)/.exec(out); if (m) { clearTimeout(slow); res({ url: m[0] }); } };
    c.stdout.on('data', look); c.stderr.on('data', look); c.on('error', (e) => { clearTimeout(slow); rej(e); });
    c.on('close', (code) => { clearTimeout(slow); clearTimeout(t); if (signing === me) signing = null; audit('owner', 'Grok sign-in', code === 0 ? 'done' : 'ended without'); rej(new Error('the sign-in ended')); });
  });
  me.page.catch(() => {});
  return me.page;
}
export const signedIn = async () => cliPath('grok') ? { signedIn: (await runGrok(['whoami'], 20_000)).code === 0, waiting: Boolean(signing) } : { signedIn: false, waiting: false };

/* The environment the CLI gets: nothing from a Claude Code session Duet may itself have been started from. */
export function cleanEnv(env = process.env) {
  const e = { ...env };
  for (const k of Object.keys(e)) if (/^(CLAUDECODE$|CLAUDE_CODE_|ANTHROPIC_|DUET_)/.test(k)) delete e[k];
  return e;
}

/* The chat as one prompt: these CLIs take a system text and one message. */
export function flatten(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const talk = messages.filter((m) => m.role !== 'system');
  if (talk.length <= 1) return { system, text: String(talk[0]?.content || '') };
  const lines = talk.map((m) => `<${m.role === 'assistant' ? 'you' : 'user'}>\n${m.content}\n</${m.role === 'assistant' ? 'you' : 'user'}>`);
  return { system, text: `The conversation so far, oldest first. Write only your next reply, without tags.\n\n${lines.join('\n\n')}` };
}

export const GROK_TOOLS = 'run_terminal_command,read_file,search_replace,list_dir,grep,todo_write,search_tool,use_tool,send_feedback,write,exit_plan_mode,ask_user_question,image_gen,image_edit,image_to_video,reference_to_video,Delete,glob';
export const GROK_DENY = ['Bash', 'Edit', 'Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch'];
function command(who, model, system, text) {
  if (who === 'claude') {
    const sys = path.join(PREMIUM_DIR, `sys-${randomBytes(4).toString('hex')}.txt`);
    fs.writeFileSync(sys, system || 'You are a helpful assistant.');
    return { args: ['-p', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', model, '--system-prompt-file', sys], input: text, files: [sys] };
  }
  let prompt = system ? `${system}\n\n---\n\n${text}` : text;
  if (who === 'grok') {
    // It ignores an empty tool list and reads files even when it may not ask: every tool is taken away by name AND denied.
    const f = path.join(PREMIUM_DIR, `ask-${randomBytes(4).toString('hex')}.md`); fs.writeFileSync(f, prompt);
    return { args: ['--no-auto-update', '--no-memory', '--no-subagents', '--no-plan', '--disable-web-search', '--max-turns', '4', '--permission-mode', 'dontAsk', '--disallowed-tools', GROK_TOOLS,
      ...GROK_DENY.flatMap((r) => ['--deny', r]), '--output-format', 'streaming-json', '--model', model, '--prompt-file', f], input: null, files: [f] };
  }
  const deny = ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'], allow = [], files = [];
  if (prompt.length > 24000) {              // Windows limits a command line: a long prompt goes into a file it may read
    const f = path.join(PREMIUM_DIR, `ask-${randomBytes(4).toString('hex')}.md`);
    fs.writeFileSync(f, prompt); files.push(f);
    allow.push(`read_file(${f.replace(/^[a-z]:/i, '').replace(/\\/g, '/')})`);
    prompt = `Your full message is in this file: ${f}\nRead all of it, then answer it as if it had been sent to you directly. Do not mention the file.`;
  } else deny.push('read_file(*)');
  const set = path.join(PREMIUM_DIR, `set-${randomBytes(4).toString('hex')}.json`);
  fs.writeFileSync(set, JSON.stringify({ permissions: { allow, deny } })); files.push(set);
  if (/^-/.test(prompt)) prompt = ` ${prompt}`;
  return { args: ['-p', prompt, '--output-format', 'stream-json', '--disable-slash-commands', '--model', model, '--settings', set], input: null, files };
}

/* One line of either CLI's output -> { delta } | { usage } | { error } | { conversation } | null */
export function readEvent(who, line) {
  let j; try { j = JSON.parse(line.slice(line.indexOf('{'))); } catch { return null; }
  if (who === 'claude') {
    if (j.type === 'rate_limit_event') { const w = Object.values(j.rate_limit_info?.unifiedWindows || {}).filter((x) => Number.isFinite(x.utilization)).sort((a, b) => b.utilization - a.utilization)[0]; return w ? { limit: { left: 1 - w.utilization, until: (w.resetsAt || 0) * 1000 } } : null; }
    if (j.type === 'stream_event' && j.event?.delta?.type === 'text_delta') return { delta: j.event.delta.text };
    if (j.type === 'result') {
      const u = j.usage || {};
      if (j.is_error) return { error: String(j.result || j.subtype || 'failed') };
      return { usage: { prompt_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), completion_tokens: u.output_tokens || 0 }, full: String(j.result || '') };
    }
    return null;
  }
  if (who === 'grok') {
    if (j.type === 'text') return { delta: String(j.data || '') };
    if (j.type === 'error') return { error: String(j.message || 'failed') };
    if (j.type === 'end') { const u = j.usage || {}; return { usage: { prompt_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0), completion_tokens: u.output_tokens || 0 } }; }
    return null;      // thoughts, tool attempts, lists
  }
  const s = j.step_update;
  if (s?.step_type === 'agent_response' && s.text_delta) return { delta: s.text_delta, step: s.step_index };
  if (j.event === 'init') return { conversation: j.conversation_id };
  if (j.event === 'result') {
    const r = j.result || {}, u = r.usage || {};
    if (!/success/i.test(r.status || '')) return { error: String(r.error || r.message || r.status || 'failed') };
    return { usage: { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0 }, full: String(r.response || '') };
  }
  return null;
}

export async function* cliStream({ who, model, messages, signal, timeoutMs = 300_000 }) {
  const exe = cliPath(who);
  if (!exe) throw new Error(`${CLI[who]?.name || who} is not installed on this PC`);
  if (signal?.aborted) throw new Error('stopped');
  fs.mkdirSync(PREMIUM_DIR, { recursive: true });
  const { system, text } = flatten(messages);
  const c = command(who, model || CLI[who].model, system, text);
  const child = spawn(exe, c.args, { cwd: PREMIUM_DIR, env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const queue = []; let wake = () => {}, over = false, err = '', buf = '', why = '';
  const push = (ev) => { queue.push(ev); wake(); };
  const line = (l) => { const ev = readEvent(who, l); if (ev) push(ev); };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); } });
  child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  child.stdin.on('error', () => {});
  child.on('error', (e) => { why = e.message; over = true; wake(); });
  child.on('close', () => { if (buf) line(buf); over = true; wake(); });
  child.stdin.end(c.input ?? '');
  const stop = () => { why = 'stopped'; killTree(child); };
  const timer = setTimeout(() => { why = `${CLI[who].name} gave no answer in ${Math.round(timeoutMs / 1000)} s`; killTree(child); }, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  let said = '', done = false, step = null;
  try {
    for (;;) {
      while (queue.length) {
        const ev = queue.shift();
        if (ev.conversation) { used.value.conversations = [ev.conversation, ...used.value.conversations].slice(0, 2000); used.save(); }
        if (ev.limit) noteLimit(who, ev.limit);
        if (ev.error) { const e = plain(who, ev.error); if (/usage limit/.test(e)) noteLimit(who, { left: 0, until: Date.now() + (resetIn(ev.error) || (/overloaded|capacity|429/i.test(ev.error) ? 10 * 60_000 : 5 * 3600_000)) }); throw new Error(e); }
        if (ev.delta) { if (step !== null && ev.step !== step && said) { said += '\n\n'; yield { delta: '\n\n' }; } step = ev.step ?? null; said += ev.delta; yield { delta: ev.delta }; }
        if (ev.usage) { if (!said && ev.full) { said = ev.full; yield { delta: ev.full }; } done = true; yield { usage: ev.usage }; }
      }
      if (over) break;
      await new Promise((r) => { wake = r; if (queue.length || over) r(); });
    }
    if (why || !done) throw new Error(why || plain(who, err || 'it ended without an answer'));
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', stop);
    if (!over) killTree(child);
    for (const f of c.files) fs.rmSync(f, { force: true });
  }
}
function plain(who, msg) {
  const n = CLI[who].name, m = String(msg).trim();
  if (/limit|quota|capacity|exhausted|overloaded|429/i.test(m)) return `${n} has reached its usage limit for now: ${m.slice(0, 200)}`;
  if (/log ?in|sign ?in|authenticat|unauthori|401|expired/i.test(m)) return `${n} is not signed in: ${who === 'grok' ? 'Station, Grok, Sign in (works from your phone, too)' : `open a terminal and run "${who === 'claude' ? 'claude' : 'agy'}" once`}. (${m.slice(0, 160)})`;
  return `${n}: ${m.slice(0, 300)}`;
}

/* ------------------------------------------------------------------ helpers */
const SECRET = /\b(api[_-]?key|password|passwd|secret|token|authorization)\b\s*[:=]\s*\S{6,}|\bsk-[\w-]{16,}|\bxai-[\w-]{16,}|\bAIza[\w-]{20,}|\bgh[pousr]_\w{20,}|-----BEGIN [A-Z ]*PRIVATE KEY/i;
const today = () => new Date().toLocaleDateString('en-CA');
export const helperLimit = () => Math.max(0, Number(knobs.settings?.premium_daily ?? 60));
export const helpersOn = () => knobs.settings?.premium_helpers !== false && knobs.settings?.internet !== false;
export function helperUse() { return used.value.day === today() ? used.value.calls : {}; }
export const helpers = () => (helpersOn() ? Object.keys(CLI).filter((w) => cliReady(w) && rested(w)) : []);

const ROLE = {
  review: 'Review the work below like a strict senior engineer. List only real problems, most serious first, each with the fix. Say so plainly when it is fine.',
  debug: 'Find the cause of the problem below. Give the most likely cause, how to confirm it, and the fix.',
  plan: 'Write a short, concrete plan for the task below: steps in order, the risk in each, what to check.',
  check: 'Check the claims below. Say which are right, which are wrong and which you cannot confirm.',
  ask: 'Answer the question below.'
};
export async function askPremium({ who, role = 'ask', question, quick = false, signal, actor = 'agent' }) {
  const ready = helpers();
  for (const w of ['gemini', 'grok']) if (ready.includes(w)) await quota(w);
  if (!helpers().length) throw new Error('no premium helper is available (switched off, not installed, or down to the reserve kept for the owner)');
  const free = helpers(), w = free.includes(who) ? who : role === 'check' && free.includes('gemini') ? 'gemini' : free[0];      // the one asked for may be resting
  const q = String(question || '').trim();
  if (!q) throw new Error('the question is empty');
  if (SECRET.test(q)) throw new Error('not sent: the text looks like it holds a key or password. Take it out and ask again');
  if (used.value.day !== today()) { used.value.day = today(); used.value.calls = {}; }
  const n = Object.values(used.value.calls).reduce((a, b) => a + b, 0);
  if (n >= helperLimit()) throw new Error(`the daily limit of ${helperLimit()} premium questions is used up · go on without`);
  used.value.calls[w] = (used.value.calls[w] || 0) + 1; used.save();
  audit(actor, 'asked a premium model', `${CLI[w].name} · ${role} · ${q.length} characters · ${q.replace(/\s+/g, ' ').slice(0, 100)}`);
  const t0 = Date.now(); let text = '';
  for await (const ev of cliStream({ who: w, model: quick ? CLI[w].quick : undefined, signal, timeoutMs: 180_000, messages: [
    { role: 'system', content: `You help a local AI agent with one question. You see only this text and have no tools. ${ROLE[role] || ROLE.ask} Be brief and exact, no preamble.` }, { role: 'user', content: q.slice(0, 120_000) }] })) {
    if (ev.delta) text += ev.delta;
    if (ev.usage) recordUsage(CLI[w].name, ev.usage);
  }
  return { who: w, name: CLI[w].name, text: text.trim(), ms: Date.now() - t0 };
}
/* What the local agent is told about them. */
export function helpersBrief() {
  const r = helpers();
  return r.length ? `Premium helpers you can ask with ask_premium: ${r.map((w) => `${w} (${CLI[w].good})`).join('; ')}. Do the work yourself first. Ask when you failed twice at the same thing, before finishing risky or large code changes, or when the owner wants the best possible answer. They see only what you send: include the code and errors that matter, never private details about the owner. Their answers are advice: check them.` : '';
}
/* Conversations Duet itself opened in Gemini's history: never read back as memories. */
export const ownConversations = () => new Set(used.value.conversations);
export const premiumStatus = () => ({ on: helpersOn(), limit: helperLimit(), used: helperUse(), models: Object.entries(CLI).map(([id, c]) => ({ id, name: c.name, via: c.via, installed: cliReady(id), models: c.models, role: c.good, left: limits()[id]?.left ?? null, until: limits()[id]?.until || null, resting: !rested(id) })) });
