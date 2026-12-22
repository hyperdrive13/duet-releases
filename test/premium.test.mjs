// Premium models and outside memory: `node test/premium.test.mjs` (made-up folders and replies: nothing is sent anywhere).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-prem-'));
process.env.DUET_PREMIUM = '0';
const left0 = path.join(dir, 'premium'), long = new Date(Date.now() - 3600_000); fs.mkdirSync(left0); for (const n of ['ask-old.md', 'sys-old.txt', 'set-old.json', 'other.md', 'ask-new.md']) { fs.writeFileSync(path.join(left0, n), 'x'); if (n !== 'ask-new.md') fs.utimesSync(path.join(left0, n), long, long); }
const cli = await (await import('./fake-cli.mjs')).fakeClis(path.join(dir, 'home'));
const P = await import('../server/premium.js'), O = await import('../server/outside-memory.js'), M = await import('../server/memory.js'), L = await import('../server/library.js');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, x); } };
ok('prompts a crash left behind are gone, the one of a running call stays', fs.readdirSync(left0).sort().join() === 'ask-new.md,other.md', fs.readdirSync(left0));
ok('Claude text and totals are read', P.readEvent('claude', '{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hi"}}}').delta === 'hi' && P.readEvent('claude', '{"type":"result","is_error":false,"result":"hi","usage":{"input_tokens":2,"cache_read_input_tokens":5,"output_tokens":7}}').usage.prompt_tokens === 7);
ok('a Claude error is an error', /limit/.test(P.readEvent('claude', '{"type":"result","is_error":true,"result":"usage limit reached"}').error));
ok('Gemini text and totals are read', P.readEvent('gemini', '{"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response","text_delta":"yo"}}').delta === 'yo' && P.readEvent('gemini', '{"event":"result","result":{"status":"SUCCESS","response":"yo","usage":{"input_tokens":3,"output_tokens":4}}}').usage.completion_tokens === 4);
ok('Gemini tool steps are not text', P.readEvent('gemini', '{"event":"step_update","step_update":{"step_type":"tool","tool_name":"x"}}') === null);
ok('Grok text and totals are read, thoughts and tools are not text', P.readEvent('grok', '{"type":"text","data":"yo"}').delta === 'yo' && P.readEvent('grok', '{"type":"end","usage":{"input_tokens":3,"cache_read_input_tokens":4,"output_tokens":5}}').usage.prompt_tokens === 7
  && P.readEvent('grok', '{"type":"thought","data":"x"}') === null && P.readEvent('grok', '{"type":"tool_call","toolName":"read_file"}') === null && /no/.test(P.readEvent('grok', '{"type":"error","message":"no such model"}').error));
{ const u = P.parseGrokUsage('Plan: Premium\nWeekly limit: 7%\nNext reset: December 28, 18:47', new Date('2026-12-22T06:00:00')); ok('Grok names what is used, not what is left', Math.abs(u.left - 0.93) < 1e-9 && new Date(u.until).getDate() === 28);
  ok('a reset in January belongs to the next year', new Date(P.parseGrokUsage('Weekly limit: 1%\nNext reset: January 3, 08:00', new Date('2026-12-30T06:00:00')).until).getFullYear() === 2027); }
ok('every kind of tool is denied to Grok', ['Bash', 'Edit', 'Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch'].every((x) => P.GROK_DENY.includes(x)) && ['run_terminal_command', 'read_file', 'write', 'use_tool'].every((x) => P.GROK_TOOLS.split(',').includes(x)));
const e = P.cleanEnv({ PATH: 'p', ANTHROPIC_MODEL: 'auto', CLAUDE_CODE_X: '1', CLAUDECODE: '1', DUET_DATA: 'd', HOME: 'h' });
ok('session variables and keys do not reach the CLI', Object.keys(e).sort().join() === 'HOME,PATH');
ok('a long chat becomes one message', /oldest first/.test(P.flatten([{ role: 'system', content: 's' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]).text));
ok('what is left of a plan is read', Math.abs(P.readEvent('claude', '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0.33,"resetsAt":1797938400},"seven_day":{"utilization":0.9,"resetsAt":1798178400}}}}').limit.left - 0.1) < 1e-9 && P.parseUsage('Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-28T23:23:44Z').left === 0 && P.resetIn('Resets in 158h18m8s.') === (158 * 3600 + 18 * 60 + 8) * 1000);
P.noteLimit('gemini', { left: 0.35, until: Date.now() + 1e6 }); P.noteLimit('claude', { left: 0.7, until: Date.now() + 1e6 });
ok('a plan down to its reserve rests, the other goes on', !P.rested('gemini') && P.rested('claude')); P.noteLimit('gemini', { left: 0, until: Date.now() - 1000 }); ok('and comes back when its limit starts again', P.rested('gemini'));
{ const u = P.parseGrokUsage('5-hour limit: 10%\nNext reset: December 22, 18:47\nWeekly limit: 95%\nNext reset: December 28, 09:00', new Date('2026-12-22T06:00:00')); ok('of two limits the tightest one counts, with its own reset', Math.abs(u.left - 0.05) < 1e-9 && new Date(u.until).getDate() === 28, u); }
process.env.DUET_PREMIUM = '1'; await new Promise((q) => setTimeout(q, 5));
{ const limit = async (who) => P.quota(who, Infinity), hours = (n) => Date.now() - n * 3600_000;
  cli('grok', { usage: 'Weekly limit: 80%\nNext reset: today, 18:47' }); P.noteLimit('grok', { left: 0.1 }); const g = await limit('grok');
  ok('without a reset time it rests', !P.rested('grok')); g.at = hours(7);
  ok('and is looked at again after six hours', P.rested('grok')); await P.quota('grok');
  ok('the fresh number decides', Math.abs((await limit('grok')).left - 0.2) < 1e-9 && !P.rested('grok'), await limit('grok'));
  (await limit('grok')).at = hours(7); cli('grok', { usage: 'cannot say' }); await P.quota('grok');
  ok('no number: it rests on', !P.rested('grok'));
  const fails = async (msg) => { cli('claude', { reply: JSON.stringify({ type: 'result', is_error: true, result: msg }) }); try { for await (const x of P.cliStream({ who: 'claude', messages: [{ role: 'user', content: 'x' }] })) void x; } catch { /* that is what it does */ } return Math.round(((await limit('claude')).until - Date.now()) / 60_000); };
  const m = [await fails('Overloaded'), await fails('API Error 429'), await fails('usage limit reached'), await fails('Overloaded, resets in 1h0m')];
  ok('a crowded moment is a short rest, a used up plan a long one', m.join() === '10,10,300,60', m); }
process.env.DUET_PREMIUM = '0';
let err = ''; try { await P.askPremium({ question: 'hello' }); } catch (x) { err = x.message; }
ok('no CLI: a clear message', /no premium helper/.test(err), err);

const cl = path.join(dir, 'claude'), note = path.join(cl, 'C--proj', 'memory');
fs.mkdirSync(note, { recursive: true });
const w = (f, t) => fs.writeFileSync(path.join(note, f), t);
w('MEMORY.md', '- index'); w('short.md', '---\nname: short-answers\ndescription: The owner likes short replies\nmetadata:\n  type: feedback\n---\n\nKeep replies under five lines. See [[other]].');
w('big.md', `---\nname: big\ndescription: d\ntype: project\n---\n${Array.from({ length: 12 }, (_, i) => `Paragraph ${i} about the zephyr engine. ${'word '.repeat(60)}`).join('\n\n')}`);
w('key.md', '---\nname: key\n---\napi_key = abcdefgh12345678');
const ge = path.join(dir, 'gemini'), tr = (id, rows) => { const d = path.join(ge, 'brain', id, '.system_generated', 'logs'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n')); };
fs.mkdirSync(ge, { recursive: true });
const db = new DatabaseSync(path.join(ge, 'conversation_summaries.db'));
db.exec("CREATE TABLE conversation_summaries (conversation_id text, title text, preview text, last_modified_time text, workspace_uris text, parent_conversation_id text)");
const add = (id, t, ws) => db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)').run(id, t, '', '2026-12-20 10:00:00', ws, '');
add('g1', 'Garden irrigation timer', '["file:///D:/garden"]'); add('g2', 'helper chat', `["file:///${P.PREMIUM_DIR.replace(/\\/g, '/')}"]`); db.close();
tr('g1', [{ type: 'USER_INPUT', content: 'How long should the tomato beds be watered in July?' }, { type: 'PLANNER_RESPONSE', content: 'Forty minutes, early in the morning, every second day.' }]); tr('g2', [{ type: 'USER_INPUT', content: 'x' }]);
const go = () => O.syncOutside({ claudeRoot: cl, geminiRoot: ge });
let r = go();
ok('Claude notes and Gemini conversations come in', r.claude.notes === 3 && r.gemini.conversations === 1 && r.gemini.texts === 1, JSON.stringify(r));
ok('recall finds a Claude note', M.recall('zephyr engine paragraph', 5).some((m) => /zephyr/.test(m.text)));
ok('a note with a key in it stays out', !M.memories().some((m) => /abcdefgh12345678/.test(m.text)));
ok('long notes come in pieces that carry their title', M.memories().filter((m) => m.text.startsWith('big: ')).length > 2 && M.memories().every((m) => m.text.length < 3900));
ok('Gemini text is in the library word for word', L.searchLibrary('tomato beds watered July').some((h) => /Forty minutes/.test(h.text)));
ok('they are private to the owner', M.exportMemories().records.filter((x) => /claude|gemini/.test(x.source_type)).every((x) => x.scope === 'owner_private'));
const count = M.memories().length; r = go(); ok('a second run changes nothing', M.memories().length === count && !r.changed.claude && !r.changed.gemini);
w('short.md', '---\nname: short-answers\ndescription: The owner likes long replies\n---\nWrite at length.'); r = go();
ok('a changed note replaces the old text', M.memories().some((m) => /long replies/.test(m.text)) && !M.memories().some((m) => /five lines/.test(m.text)));
fs.rmSync(path.join(note, 'big.md')); r = go(); ok('a deleted note is forgotten', !M.memories().some((m) => m.text.startsWith('big: ')) && r.claude.notes === 2, JSON.stringify(r));
const left = M.memories().length; fs.renameSync(cl, cl + '-away'); go(); ok('a folder that cannot be read forgets nothing', M.memories().length === left);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
