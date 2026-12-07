// Never stuck on an empty answer: when the model only thinks and writes nothing (no text, no tool call), the agent
// loop asks once more with thinking off for that step. Run: node test/emptyreplytest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { LocalModel } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function model(replies) {
  const m = new LocalModel(() => ({}), {});
  const base = m.cfg();
  m.cfg = () => ({ ...base, kind: 'polystrata', model: 'test', tools: 'off', ctx: 32768 });
  m.calls = [];
  m.chatOnce = async (o) => {
    m.calls.push({ thinkOff: !!o.thinkOff, last: o.messages[o.messages.length - 1].content });
    const content = replies.shift() ?? '';
    if (content) o.onDelta?.(content);
    return { content, toolCalls: [], usage: { input: 1, output: 1 }, finish: 'stop' };
  };
  return m;
}

(async () => {
  let m = model(['', 'The answer is 42.']);
  let r = await m.runAgent({ system: 's', prompt: 'q', workspace: process.cwd() });
  ok(r.text === 'The answer is 42.', 'an empty reply is asked again and the second reply is the answer');
  ok(m.calls.length === 2 && !m.calls[0].thinkOff && m.calls[1].thinkOff, 'the retry runs with thinking off');
  ok(/reply was empty/.test(m.calls[1].last), 'and tells the model what went wrong');

  m = model(['', '']);
  r = await m.runAgent({ system: 's', prompt: 'q', workspace: process.cwd() });
  ok(m.calls.length === 2 && r.text === '', 'only once: a second empty reply ends the turn (no loop)');

  m = model(['Hello.']);
  r = await m.runAgent({ system: 's', prompt: 'q', workspace: process.cwd() });
  ok(m.calls.length === 1 && r.text === 'Hello.', 'a normal reply is not asked again');

  m = model(['<think>only thinking</think>', 'Done.']);
  r = await m.runAgent({ system: 's', prompt: 'q', workspace: process.cwd() });
  ok(r.text.trim().endsWith('Done.') && m.calls.length === 2, 'a reply that is only a thinking block counts as empty');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
