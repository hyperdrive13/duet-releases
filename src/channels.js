// Channels: direct your crew from Telegram, Discord or Slack. Each one polls its platform's official bot API, so nothing
// on this PC is reachable from the internet and no port is opened.
//
// Safety:
//   - Off until an owner switches a channel on and saves its bot token (the token sits in keys.json, encrypted by
//     Windows for this account; it never reaches settings.json, the window or a backup).
//   - Only people on that channel's allow-list are answered. A message from anyone else is ignored; its sender ID is
//     shown in the Station log so you can add yourself.
//   - Tasks from a channel run unattended: a risky step is refused and queued for an owner, never asked about in the
//     channel, and governance (holds, the emergency stop, cloud models off) applies as in the window.
//
// Each conversation (a Telegram chat, a Discord channel, a Slack channel) maps to one Duet chat, so a thread of
// messages is one conversation in Duet too. Commands: /help, /status, /stop, /new.
const KINDS = ['telegram', 'discord', 'slack'];
const LIMIT = { telegram: 3900, discord: 1900, slack: 3500 };
const BASE = {
  telegram: () => process.env.DUET_CHANNEL_BASE_TELEGRAM || 'https://api.telegram.org',
  discord: () => process.env.DUET_CHANNEL_BASE_DISCORD || 'https://discord.com/api/v10',
  slack: () => process.env.DUET_CHANNEL_BASE_SLACK || 'https://slack.com/api',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chunks = (text, n) => { const out = []; let t = String(text || '').trim() || '(no text)'; while (t.length > n) { let cut = t.lastIndexOf('\n', n); if (cut < n / 2) cut = n; out.push(t.slice(0, cut)); t = t.slice(cut).replace(/^\n/, ''); } out.push(t); return out; };
const list = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const HELP = 'Duet Matrix crew. Send a task and the crew works on it in Duet, then replies here.\n/status  what the crew is doing\n/on  switch the local model on\n/stop  stop the task in this conversation\n/new  start a fresh conversation\n/help  this message';

class Channels {
  /**
   * @param {object} o
   * @param {() => object} o.getSettings  channels: settings.channels = { telegram: { on, allow, target }, ... }
   * @param {(id: string) => string} o.getToken  bot token by kind (from the encrypted key store)
   * @param {(t: {key: string, title: string, text: string, models?: string[]}) => Promise<{text: string, chatId: string}>} o.runTask
   * @param {(key: string) => number} o.stopTask   stops the task running for this conversation; returns how many stopped
   * @param {() => Promise<string>} o.statusText
   * @param {(ev: object) => void} [o.onEvent]  for the Station log
   * @param {string} [o.stateFile]  where poll offsets and conversation -> chat links are kept
   */
  constructor(o) {
    Object.assign(this, { getSettings: o.getSettings, getToken: o.getToken, runTask: o.runTask, stopTask: o.stopTask, statusText: o.statusText, powerOn: o.powerOn || null, onEvent: o.onEvent || (() => {}), stateFile: o.stateFile || null });
    this.loops = {};               // kind -> { stop: boolean }
    this.status = Object.fromEntries(KINDS.map((k) => [k, { running: false, error: null, lastIn: 0, lastOut: 0, me: null }]));
    this.state = this.load();
    this.busy = new Set();         // conversation keys with a task in progress
  }

  load() { try { return { offsets: {}, chats: {}, ...JSON.parse(require('fs').readFileSync(this.stateFile, 'utf8')) }; } catch { return { offsets: {}, chats: {} }; } }
  save() { if (!this.stateFile) return; try { const fs = require('fs'); fs.writeFileSync(this.stateFile + '.tmp', JSON.stringify(this.state)); fs.renameSync(this.stateFile + '.tmp', this.stateFile); } catch { /* next time */ } }
  cfg(kind) { return { on: false, allow: '', target: '', ...((this.getSettings().channels || {})[kind] || {}) }; }
  emit(kind, what, extra = {}) { try { this.onEvent({ type: 'channel-event', kind, what, at: Date.now(), ...extra }); } catch { /* window gone */ } }

  /** Starts or stops each channel's poller to match the settings. */
  sync() {
    for (const k of KINDS) {
      const c = this.cfg(k), want = !!c.on && !!this.getToken(`channel-${k}`);
      if (want && !this.loops[k]) this.start(k);
      if (!want && this.loops[k]) this.stopLoop(k);
    }
  }
  stopAll() { for (const k of KINDS) this.stopLoop(k); }
  stopLoop(k) { if (this.loops[k]) { this.loops[k].stop = true; delete this.loops[k]; } this.status[k].running = false; }
  info() { return Object.fromEntries(KINDS.map((k) => [k, { ...this.status[k], on: !!this.cfg(k).on, hasToken: !!this.getToken(`channel-${k}`) }])); }

  start(kind) {
    const loop = { stop: false };
    this.loops[kind] = loop;
    this.status[kind] = { ...this.status[kind], running: true, error: null };
    (async () => {
      let backoff = 2000;
      while (!loop.stop) {
        try {
          await this[`poll_${kind}`](loop);
          if (!loop.stop) { this.status[kind].error = null; backoff = 2000; }
        } catch (e) {
          if (loop.stop) break;   // a stopped loop's last request (e.g. Telegram's 409 after a restart) is not the new loop's error
          this.status[kind].error = String(e.message || e).slice(0, 300);
          this.emit(kind, 'error', { text: this.status[kind].error });
          await sleep(backoff); backoff = Math.min(backoff * 2, 60000);
        }
        if (kind !== 'telegram') await sleep(Number(process.env.DUET_CHANNEL_POLL_MS) || 4000);   // Telegram long-polls
      }
    })();
  }

  // ---------- HTTP ----------
  async call(kind, method, url, body, headers = {}) {
    const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(40000) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (r.status === 429) { const wait = Number(j?.retry_after || j?.parameters?.retry_after || 5); await sleep(Math.min(60, wait) * 1000); throw new Error(`${kind}: rate limited, waited ${wait} s`); }
    if (!r.ok || (kind !== 'discord' && j && j.ok === false)) throw new Error(`${kind}: ${j?.description || j?.error || j?.message || `HTTP ${r.status}`}`);
    return j;
  }
  tg(method, body) { return this.call('telegram', 'POST', `${BASE.telegram()}/bot${this.getToken('channel-telegram')}/${method}`, body); }
  dc(method, path, body) { return this.call('discord', method, `${BASE.discord()}${path}`, body, { authorization: `Bot ${this.getToken('channel-discord')}` }); }
  sl(method, body) { return this.call('slack', 'POST', `${BASE.slack()}/${method}`, body, { authorization: `Bearer ${this.getToken('channel-slack')}` }); }
  /** Slack's read methods take their arguments in the query string, not a JSON body. */
  slGet(method, args = {}) { const q = new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])); return this.call('slack', 'GET', `${BASE.slack()}/${method}${q.size ? `?${q}` : ''}`, null, { authorization: `Bearer ${this.getToken('channel-slack')}` }); }

  // ---------- pollers: each returns after one round ----------
  async poll_telegram(loop) {
    const off = this.state.offsets.telegram || 0;
    const r = await this.tg('getUpdates', { offset: off, timeout: Number(process.env.DUET_CHANNEL_TG_TIMEOUT ?? 25), allowed_updates: ['message'] });
    for (const u of r.result || []) {
      if (loop.stop) return;
      if (u.update_id < (this.state.offsets.telegram || 0)) continue;   // already handled (an overlapping poll after a restart)
      this.state.offsets.telegram = u.update_id + 1; this.save();
      const m = u.message;
      if (!m?.text) continue;
      this.incoming('telegram', { conv: String(m.chat.id), user: String(m.from?.id || ''), name: m.from?.username || m.from?.first_name || '', text: m.text, reply: (t) => this.sendTelegram(m.chat.id, t, m.message_id) });
    }
  }
  async sendTelegram(chatId, text, replyTo) {
    for (const part of chunks(text, LIMIT.telegram)) await this.tg('sendMessage', { chat_id: chatId, text: part, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
    this.status.telegram.lastOut = Date.now(); this.emit('telegram', 'out');
  }

  async poll_discord(loop) {
    const ch = list(this.cfg('discord').target)[0];
    if (!ch) throw new Error('discord: set the channel ID to watch');
    if (!this.status.discord.me) { const me = await this.dc('GET', '/users/@me'); this.status.discord.me = me?.id || null; }
    const after = this.state.offsets[`discord:${ch}`];
    if (!after) { const last = await this.dc('GET', `/channels/${ch}/messages?limit=1`); this.state.offsets[`discord:${ch}`] = last?.[0]?.id || '0'; this.save(); return; } // start from now
    const msgs = (await this.dc('GET', `/channels/${ch}/messages?after=${after}&limit=20`)) || [];
    for (const m of msgs.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
      if (loop?.stop) return;   // a restarted channel: the new loop handles what is left
      if (BigInt(m.id) <= BigInt(this.state.offsets[`discord:${ch}`] || '0')) continue;   // already handled
      this.state.offsets[`discord:${ch}`] = m.id; this.save();
      if (m.author?.bot || m.author?.id === this.status.discord.me || !m.content) continue;
      this.incoming('discord', { conv: ch, user: String(m.author?.id || ''), name: m.author?.username || '', text: m.content, reply: (t) => this.sendDiscord(ch, t, m.id) });
    }
  }
  async sendDiscord(ch, text, replyTo) {
    let first = true;
    for (const part of chunks(text, LIMIT.discord)) { await this.dc('POST', `/channels/${ch}/messages`, { content: part, allowed_mentions: { parse: [] }, ...(first && replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}) }); first = false; }
    this.status.discord.lastOut = Date.now(); this.emit('discord', 'out');
  }

  async poll_slack(loop) {
    const ch = list(this.cfg('slack').target)[0];
    if (!ch) throw new Error('slack: set the channel ID to watch');
    if (!this.status.slack.me) { const me = await this.slGet('auth.test'); this.status.slack.me = me?.user_id || null; }
    const oldest = this.state.offsets[`slack:${ch}`];
    if (!oldest) { this.state.offsets[`slack:${ch}`] = (Date.now() / 1000).toFixed(6); this.save(); return; } // start from now
    // Up to 100 at a time (Slack returns the newest first), so a burst between two polls is not lost.
    const r = await this.slGet('conversations.history', { channel: ch, oldest, limit: 100, inclusive: false });
    for (const m of (r.messages || []).sort((a, b) => Number(a.ts) - Number(b.ts))) {
      if (loop?.stop) return;
      if (Number(m.ts) <= Number(this.state.offsets[`slack:${ch}`])) continue;   // already handled
      this.state.offsets[`slack:${ch}`] = m.ts; this.save();
      if (m.bot_id || m.subtype || m.user === this.status.slack.me || !m.text) continue;
      this.incoming('slack', { conv: ch, user: String(m.user || ''), name: m.user || '', text: m.text, reply: (t) => this.sendSlack(ch, t, m.ts) });
    }
  }
  async sendSlack(ch, text, thread) {
    for (const part of chunks(text, LIMIT.slack)) await this.sl('chat.postMessage', { channel: ch, text: part, ...(thread ? { thread_ts: thread } : {}), unfurl_links: false });
    this.status.slack.lastOut = Date.now(); this.emit('slack', 'out');
  }

  // ---------- messages ----------
  allowed(kind, user) { return list(this.cfg(kind).allow).includes(String(user)); }

  incoming(kind, m) {
    this.status[kind].lastIn = Date.now();
    if (!this.allowed(kind, m.user)) { this.emit(kind, 'ignored', { user: m.user, name: m.name }); return; }
    this.emit(kind, 'in', { user: m.user, name: m.name, text: m.text.slice(0, 120) });
    this.handle(kind, m).catch((e) => { m.reply(`Duet could not run that: ${e.message}`).catch(() => {}); this.emit(kind, 'error', { text: e.message }); });
  }

  async handle(kind, m) {
    const key = `${kind}:${m.conv}`;
    const cmd = m.text.trim().split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
    if (cmd === '/help' || cmd === '/start') return m.reply(HELP);
    if (cmd === '/status') return m.reply(await this.statusText());
    if (cmd === '/on') { if (!this.powerOn) return m.reply('Turn the local model on in Duet.'); await this.powerOn(); return m.reply('Turning the local model on. Send /status to see when it is ready.'); }
    if (cmd === '/stop') { const n = this.stopTask(this.state.chats[key]); return m.reply(n ? 'Stopped.' : 'Nothing is running in this conversation.'); }
    if (cmd === '/new') { delete this.state.chats[key]; this.save(); return m.reply('Started a fresh conversation. Send a task.'); }
    if (this.busy.has(key)) return m.reply('The crew is still on the last task here. Send /stop to stop it, or wait for the answer.');
    this.busy.add(key);
    try {
      await m.reply('On it. The crew is working in Duet; the answer comes here.');
      // onChat: the Duet chat is known as soon as it exists, so /stop reaches even the first task in a conversation.
      const onChat = (id) => { if (id && this.state.chats[key] !== id) { this.state.chats[key] = id; this.save(); } };
      const r = await this.runTask({ key, chatId: this.state.chats[key] || null, title: `${kind[0].toUpperCase()}${kind.slice(1)}: ${m.text.replace(/\s+/g, ' ').slice(0, 50)}`, text: m.text, onChat });
      if (r?.chatId) { this.state.chats[key] = r.chatId; this.save(); }
      await m.reply(r?.text || 'Done (no text in the answer).');
    } finally { this.busy.delete(key); }
  }

  /** Sends a message to a channel's target (the conversation set in its settings): schedule results and notifications. */
  async post(kind, text) {
    const c = this.cfg(kind), t = list(c.target)[0];
    if (!c.on || !t || !this.getToken(`channel-${kind}`)) throw new Error(`${kind} is not set up (switch it on, save its token and set where to post).`);
    if (kind === 'telegram') return this.sendTelegram(t, text);
    if (kind === 'discord') return this.sendDiscord(t, text);
    return this.sendSlack(t, text);
  }
}

module.exports = { Channels, KINDS, chunks, HELP };
