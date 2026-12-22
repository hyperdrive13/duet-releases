/* Outbound delivery: Telegram bot and Discord webhook. Keys stay in the
   local data folder. */
import { store, audit } from './core.js';

export const integrations = store('integrations.json', {
  telegram: { token: '', chatId: '' },
  discord: { webhook: '' }
});

export function publicIntegrations() {
  const i = integrations.value;
  return {
    telegram: { configured: Boolean(i.telegram.token && i.telegram.chatId), chatId: i.telegram.chatId, tokenHint: i.telegram.token ? `…${i.telegram.token.slice(-4)}` : '' },
    discord: { configured: Boolean(i.discord.webhook), hint: i.discord.webhook ? i.discord.webhook.replace(/\/[^/]+$/, '/…') : '' }
  };
}

export function setIntegrations(patch) {
  const i = integrations.value;
  if (patch.telegram) {
    if (patch.telegram.token !== undefined) i.telegram.token = String(patch.telegram.token).trim();
    if (patch.telegram.chatId !== undefined) i.telegram.chatId = String(patch.telegram.chatId).trim();
  }
  if (patch.discord && patch.discord.webhook !== undefined) {
    const w = String(patch.discord.webhook).trim();
    if (w && !/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//.test(w)) throw new Error('that is not a Discord webhook URL');
    i.discord.webhook = w;
  }
  integrations.save();
  audit('owner', 'integrations', 'delivery settings changed');
}

/* Sends text to telegram | discord | local. Local is a no-op here (the
   caller keeps the result in the app). */
export async function deliver(target, text, title = 'Duet Matrix') {
  const body = `${title}\n\n${String(text)}`.slice(0, 3900);
  const t = String(target || 'local').toLowerCase();
  if (t === 'telegram') {
    const { token, chatId } = integrations.value.telegram;
    if (!token || !chatId) throw new Error('Telegram is not set up · add a bot token and chat id in Station → Schedules');
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: body }), signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error(`Telegram ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    audit('system', 'delivered', `telegram · ${title}`);
    return 'telegram';
  }
  if (t === 'discord') {
    const { webhook } = integrations.value.discord;
    if (!webhook) throw new Error('Discord is not set up · add a webhook URL in Station → Schedules');
    const r = await fetch(webhook, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: body.slice(0, 1990) }), signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error(`Discord ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    audit('system', 'delivered', `discord · ${title}`);
    return 'discord';
  }
  return 'local';
}
