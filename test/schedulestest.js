// Schedules (src/schedules.js): when each one is next due, what the window may save, running due ones once, posting
// the result to a channel, and surviving a restart. Time is simulated.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Schedules, nextRun, describe, MIN_EVERY } = require('../src/schedules');

let failed = 0;
const test = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

(async () => {
  await test('daily: later today, else tomorrow; only on the chosen weekdays', async () => {
    const mon8 = at(2026, 12, 14, 8, 0);                                   // Monday 08:00
    assert.strictEqual(nextRun({ kind: 'daily', time: '09:00', days: [] }, mon8), at(2026, 12, 14, 9, 0));
    assert.strictEqual(nextRun({ kind: 'daily', time: '07:30', days: [] }, mon8), at(2026, 12, 15, 7, 30));
    assert.strictEqual(nextRun({ kind: 'daily', time: '09:00', days: [6] }, mon8), at(2026, 12, 19, 9, 0)); // Saturday
    assert.strictEqual(nextRun({ kind: 'daily', time: '25:00' }, mon8), null);
  });

  await test(`every N minutes, never more often than every ${MIN_EVERY}`, async () => {
    assert.strictEqual(nextRun({ kind: 'every', minutes: 30 }, 0), 30 * 60000);
    assert.strictEqual(nextRun({ kind: 'every', minutes: 1 }, 0), MIN_EVERY * 60000);
    assert.strictEqual(describe({ kind: 'every', minutes: 120 }), 'every 2 h');
    assert.strictEqual(describe({ kind: 'daily', time: '09:00', days: [1, 2] }), '09:00 on Mon, Tue');
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-sched-'));
  const file = path.join(dir, 'schedules.json');
  let now = at(2026, 12, 14, 8, 59);
  const ran = [], posted = [], events = [];
  let answer = { ok: true, text: 'All tests pass.', chatId: 'chat-1' };
  const mk = () => new Schedules({ file, now: () => now, runTask: async (s) => { ran.push(s.name); return answer; }, post: async (k, t) => { if (k === 'slack') throw new Error('slack is not set up'); posted.push([k, t]); }, onEvent: (e) => events.push(e) });
  let S = mk();

  await test('what the window sends is checked: a task is required, models are cleaned, odd times are refused', async () => {
    assert.throws(() => S.upsert({ prompt: '  ' }), /needs a task/);
    assert.throws(() => S.upsert({ prompt: 'x', models: ['<script>'] }), /at least one model/);
    const s = S.upsert({ name: 'Morning check', prompt: 'Run the tests', models: ['local', 'local', 'claude'], when: { kind: 'daily', time: '9:00', days: [] }, sendTo: 'telegram' });
    assert.deepStrictEqual(s.models, ['local', 'claude']);
    assert.strictEqual(s.when.time, '09:00');
    assert.strictEqual(s.nextRun, at(2026, 12, 14, 9, 0));
    const bad = S.upsert({ prompt: 'y', sendTo: 'email' });
    assert.strictEqual(bad.sendTo, '');
    S.remove(bad.id);
  });

  await test('nothing runs before it is due; at the time it runs once and posts the result', async () => {
    await S.tick(); assert.strictEqual(ran.length, 0);
    now = at(2026, 12, 14, 9, 0, 30);
    await S.tick(); await S.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(ran, ['Morning check']);
    assert.ok(posted.length === 1 && posted[0][0] === 'telegram' && /Morning check/.test(posted[0][1]) && /All tests pass/.test(posted[0][1]));
    const s = S.list()[0];
    assert.strictEqual(s.lastStatus, 'done');
    assert.strictEqual(s.chatId, 'chat-1');
    assert.strictEqual(s.nextRun, at(2026, 12, 15, 9, 0));
    assert.ok(events.some((e) => e.what === 'start') && events.some((e) => e.what === 'end'));
  });

  await test('a paused schedule does not run; Run now does', async () => {
    const id = S.list()[0].id;
    S.setEnabled(id, false);
    now = at(2026, 12, 15, 9, 1); await S.tick(); await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(ran.length, 1);
    await S.run(id);
    assert.strictEqual(ran.length, 2);
  });

  await test('a failed task or a channel that is not set up is recorded, not thrown', async () => {
    answer = { ok: false, text: 'It failed: the local model is off', chatId: 'chat-1' };
    const s = S.upsert({ name: 'To Slack', prompt: 'x', sendTo: 'slack', when: { kind: 'every', minutes: 10 } });
    await S.run(s.id);
    const r = S.list().find((x) => x.id === s.id);
    assert.strictEqual(r.lastStatus, 'done, not posted');
    assert.ok(/slack is not set up/.test(r.lastText));
  });

  await test('"every N minutes" counts from the end of a run, so a run longer than its interval does not start again at once', async () => {
    const S2 = new Schedules({ file: path.join(dir, 'long.json'), now: () => now, runTask: async () => { now += 25 * 60000; return { ok: true, text: 'x' }; } });
    const s = S2.upsert({ name: 'Long', prompt: 'x', when: { kind: 'every', minutes: 10 } });
    const start = now;
    await S2.run(s.id);
    const r = S2.list()[0];
    assert.strictEqual(r.nextRun, start + 25 * 60000 + 10 * 60000);
    await S2.tick(); await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(S2.list()[0].lastRun, start, 'not run again straight away');
  });

  await test('schedules survive a restart, with their chat and next time', async () => {
    S = mk();
    const names = S.list().map((s) => s.name).sort();
    assert.deepStrictEqual(names, ['Morning check', 'To Slack']);
    assert.ok(S.list().every((s) => s.nextRun));
  });

  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
