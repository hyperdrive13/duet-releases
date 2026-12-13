// Channels (src/channels.js) against stand-in Telegram, Discord and Slack servers on this PC: only allowed people get
// answers, tasks reach the crew and the answer goes back, commands work, long answers are split, and a channel that is
// off or has no token never polls. No real bot or network is used.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

let failed = 0;
const test = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '\n   ', e.stack.split('\n').slice(0, 4).join('\n    ')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(25); } return false; };

// ---- one stand-in server for all three platforms ----
const sent = { telegram: [], discord: [], slack: [] };
const queue = { telegram: [], discord: [], slack: [] };
let tgUpdate = 1, dcId = 1000n, slTs = 1700000000;
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => {
    const j = body ? JSON.parse(body) : {};
    const out = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/tg/botTOKEN-TG/getUpdates')) { const r = queue.telegram.filter((u) => u.update_id >= (j.offset || 0)); queue.telegram = queue.telegram.filter((u) => u.update_id >= (j.offset || 0)); return out({ ok: true, result: r }); }
    if (req.url.startsWith('/tg/botTOKEN-TG/sendMessage')) { sent.telegram.push(j); return out({ ok: true, result: {} }); }
    if (req.url.startsWith('/tg/')) return out({ ok: false, description: 'Unauthorized' }, 401);
    if (req.url.startsWith('/dc/')) {
      if (req.headers.authorization !== 'Bot TOKEN-DC') return out({ message: '401: Unauthorized' }, 401);
      if (req.url === '/dc/users/@me') return out({ id: '999' });
      if (req.method === 'POST') { sent.discord.push(j); return out({ id: String(++dcId) }); }
      if (/limit=1$/.test(req.url)) return out([{ id: '1000' }]);
      const after = BigInt(new URL('http://x' + req.url).searchParams.get('after'));
      return out(queue.discord.filter((m) => BigInt(m.id) > after));
    }
    if (req.url.startsWith('/sl/')) {
      if (req.headers.authorization !== 'Bearer TOKEN-SL') return out({ ok: false, error: 'invalid_auth' });
      const u = new URL('http://x' + req.url);
      if (u.pathname === '/sl/auth.test') return out({ ok: true, user_id: 'UBOT' });
      if (u.pathname === '/sl/chat.postMessage' && req.method === 'POST') { sent.slack.push(j); return out({ ok: true }); }
      // Slack's read methods take query arguments; a JSON body is ignored there, as on the real API.
      if (u.pathname === '/sl/conversations.history') {
        if (req.method !== 'GET' || !u.searchParams.get('channel')) return out({ ok: false, error: 'channel_not_found' });
        return out({ ok: true, messages: queue.slack.filter((m) => Number(m.ts) > Number(u.searchParams.get('oldest'))) });
      }
    }
    out({ error: 'unknown' }, 404);
  });
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.DUET_CHANNEL_BASE_TELEGRAM = `${base}/tg`;
  process.env.DUET_CHANNEL_BASE_DISCORD = `${base}/dc`;
  process.env.DUET_CHANNEL_BASE_SLACK = `${base}/sl`;
  process.env.DUET_CHANNEL_POLL_MS = '50';
  process.env.DUET_CHANNEL_TG_TIMEOUT = '0';
  const { Channels, chunks } = require('../src/channels');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-ch-'));
  const settings = { channels: { telegram: { on: true, allow: '42', target: '42' }, discord: { on: true, allow: '7', target: '555' }, slack: { on: false, allow: 'U1', target: 'C1' } } };
  const tokens = { 'channel-telegram': 'TOKEN-TG', 'channel-discord': 'TOKEN-DC', 'channel-slack': 'TOKEN-SL' };
  const tasks = [], events = [];
  let stopped = 0, powered = 0, release = null; const stoppedIds = [];
  const ch = new Channels({
    getSettings: () => settings, getToken: (id) => tokens[id] || '',
    runTask: async (t) => {
      tasks.push(t); t.onChat?.('chat-' + t.key);
      if (t.text === 'slow') await new Promise((r) => { release = r; });
      return { chatId: 'chat-' + t.key, text: t.text === 'big' ? 'x'.repeat(9000) : `done: ${t.text}` };
    },
    stopTask: (chatId) => { stopped++; stoppedIds.push(chatId); if (chatId && release) { release(); release = null; } return chatId ? 1 : 0; }, statusText: async () => 'Duet Matrix 0.3.2\nThe crew is idle.', powerOn: async () => { powered++; },
    onEvent: (e) => events.push(e), stateFile: path.join(dir, 'state.json'),
  });

  await test('chunks split long answers on line breaks, within the limit', async () => {
    const parts = chunks('a'.repeat(50) + '\n' + 'b'.repeat(50), 60);
    assert.deepStrictEqual(parts.map((p) => p.length), [50, 50]);
    assert.ok(chunks('z'.repeat(9000), 3900).every((p) => p.length <= 3900));
  });

  await test('only channels that are on and have a token poll (Slack is off)', async () => {
    ch.sync();
    assert.ok(ch.loops.telegram && ch.loops.discord && !ch.loops.slack);
    const info = ch.info();
    assert.strictEqual(info.slack.on, false);
    assert.strictEqual(JSON.stringify(info).includes('TOKEN'), false, 'tokens never appear in the status');
  });

  await test('Telegram: a stranger is ignored, nothing runs, their ID is reported for the allow-list', async () => {
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 1, chat: { id: 66 }, from: { id: 66, username: 'stranger' }, text: 'rm -rf everything' } });
    assert.ok(await until(() => events.some((e) => e.what === 'ignored' && e.user === '66')));
    assert.strictEqual(tasks.length, 0);
    assert.strictEqual(sent.telegram.length, 0);
  });

  await test('Telegram: an allowed person gives a task; it reaches the crew and the answer comes back', async () => {
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 2, chat: { id: 42 }, from: { id: 42, username: 'me' }, text: 'build a todo app' } });
    assert.ok(await until(() => sent.telegram.some((m) => m.text === 'done: build a todo app')));
    assert.strictEqual(tasks[0].text, 'build a todo app');
    assert.strictEqual(tasks[0].key, 'telegram:42');
    assert.ok(sent.telegram.some((m) => /On it/.test(m.text)), 'says it is working first');
  });

  await test('the same conversation keeps its Duet chat; /new starts a fresh one', async () => {
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 3, chat: { id: 42 }, from: { id: 42 }, text: 'and add tests' } });
    assert.ok(await until(() => tasks.length === 2));
    assert.strictEqual(tasks[1].chatId, 'chat-telegram:42');
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 4, chat: { id: 42 }, from: { id: 42 }, text: '/new' } });
    assert.ok(await until(() => sent.telegram.some((m) => /fresh conversation/.test(m.text))));
    assert.strictEqual(ch.state.chats['telegram:42'], undefined);
  });

  await test('commands: /help, /status, /on and /stop', async () => {
    for (const [i, t] of ['/help', '/status', '/on', '/stop'].entries()) queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 10 + i, chat: { id: 42 }, from: { id: 42 }, text: t } });
    assert.ok(await until(() => sent.telegram.some((m) => /Send a task/.test(m.text)) && sent.telegram.some((m) => /crew is idle/.test(m.text)) && powered === 1 && stopped === 1));
    assert.strictEqual(tasks.length, 2, 'commands are not tasks');
  });

  await test('/stop reaches the very first task of a fresh conversation (its chat is known as soon as it exists)', async () => {
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 30, chat: { id: 42 }, from: { id: 42 }, text: '/new' } });
    assert.ok(await until(() => sent.telegram.filter((m) => /fresh conversation/.test(m.text)).length >= 2));
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 31, chat: { id: 42 }, from: { id: 42 }, text: 'slow' } });
    assert.ok(await until(() => tasks.some((t) => t.text === 'slow')));
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 32, chat: { id: 42 }, from: { id: 42 }, text: '/stop' } });
    assert.ok(await until(() => sent.telegram.some((m) => m.text === 'Stopped.')));
    assert.strictEqual(stoppedIds.at(-1), 'chat-telegram:42');
    assert.ok(await until(() => sent.telegram.some((m) => m.text === 'done: slow')), 'the stopped task still reports back');
  });

  await test('a long answer is sent in pieces under Telegram\'s limit', async () => {
    const before = sent.telegram.length;
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 20, chat: { id: 42 }, from: { id: 42 }, text: 'big' } });
    assert.ok(await until(() => sent.telegram.length >= before + 4));
    assert.ok(sent.telegram.slice(before).every((m) => m.text.length <= 3900));
  });

  await test('Discord: starts from now, answers allowed users, ignores bots and itself, replies in the channel', async () => {
    await until(() => ch.state.offsets['discord:555']);
    queue.discord.push({ id: '1001', author: { id: '999', bot: true }, content: 'my own reply' });
    queue.discord.push({ id: '1002', author: { id: '8' }, content: 'not allowed' });
    queue.discord.push({ id: '1003', author: { id: '7', username: 'me' }, content: 'summarise the repo' });
    assert.ok(await until(() => sent.discord.some((m) => m.content === 'done: summarise the repo')));
    assert.ok(tasks.some((t) => t.key === 'discord:555' && t.text === 'summarise the repo'));
    assert.ok(!tasks.some((t) => t.text === 'not allowed' || t.text === 'my own reply'));
    assert.ok(sent.discord.every((m) => m.allowed_mentions && m.allowed_mentions.parse.length === 0), 'never pings anyone');
  });

  await test('Slack: switched on later, it starts from now and answers in a thread', async () => {
    settings.channels.slack.on = true; ch.sync();
    await until(() => ch.state.offsets['slack:C1']);
    const ts = String(Date.now() / 1000 + 5);
    queue.slack.push({ ts, user: 'UBOT', text: 'bot echo' }, { ts: String(Number(ts) + 1), user: 'U1', text: 'check the build' }, { ts: String(Number(ts) + 2), user: 'U1', subtype: 'channel_join', text: 'joined' });
    assert.ok(await until(() => sent.slack.some((m) => m.text === 'done: check the build' && m.thread_ts === String(Number(ts) + 1))));
    assert.ok(!tasks.some((t) => t.text === 'bot echo' || t.text === 'joined'));
  });

  await test('post() sends schedule results and notifications to the target; refuses a channel that is off', async () => {
    await ch.post('telegram', 'morning report');
    assert.ok(sent.telegram.some((m) => m.text === 'morning report' && String(m.chat_id) === '42'));
    settings.channels.discord.on = false;
    await assert.rejects(ch.post('discord', 'x'), /not set up/);
  });

  await test('restarting a channel (Save) does not answer a message twice', async () => {
    const before = tasks.filter((t) => t.text === 'once only').length;
    ch.stopLoop('telegram'); ch.sync(); ch.stopLoop('telegram'); ch.sync();
    queue.telegram.push({ update_id: tgUpdate++, message: { message_id: 40, chat: { id: 42 }, from: { id: 42 }, text: 'once only' } });
    assert.ok(await until(() => tasks.filter((t) => t.text === 'once only').length > before));
    await sleep(300);
    assert.strictEqual(tasks.filter((t) => t.text === 'once only').length, before + 1);
  });

  await test('a wrong token is an error the Station can show, not a crash; switching off stops polling', async () => {
    tokens['channel-telegram'] = 'WRONG'; ch.stopLoop('telegram'); ch.sync();
    assert.ok(await until(() => /Unauthorized/.test(ch.status.telegram.error || '')));
    ch.stopAll();
    assert.ok(!ch.loops.telegram && !ch.loops.slack);
  });

  await test('poll positions survive a restart (no message is answered twice)', async () => {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.ok(st.offsets.telegram > 1 && st.offsets['discord:555'] === '1003');
  });

  server.close();
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
