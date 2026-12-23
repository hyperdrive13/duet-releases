/* Local voice settings, playback, and Discord bot status. Loaded after app.js. Off by default. */
'use strict';

let voiceAudio = null;
let voiceObjectUrl = null;

function stopVoicePlayback() {
  try { voiceAudio?.pause(); } catch { /* already stopped */ }
  if (voiceObjectUrl) { URL.revokeObjectURL(voiceObjectUrl); voiceObjectUrl = null; }
  voiceAudio = null;
}

function playVoiceClip(ev) {
  if (!ev?.audio) return;
  stopVoicePlayback();
  const raw = atob(ev.audio);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const blob = new Blob([bytes], { type: ev.contentType || (ev.format === 'wav' ? 'audio/wav' : 'audio/ogg') });
  voiceObjectUrl = URL.createObjectURL(blob);
  voiceAudio = new Audio(voiceObjectUrl);
  voiceAudio.onended = stopVoicePlayback;
  voiceAudio.play().catch(() => toast('Could not play the spoken reply.'));
}

async function refreshVoiceSettings() {
  const s = state.settings || await api.getSettings();
  const setCheck = (id, on) => { const el = $(id); if (el) el.checked = !!on; };
  setCheck('#voiceSpeakReplies', s.voiceSpeakReplies);
  setCheck('#voiceSpokenStyle', s.voiceSpokenStyle !== false);
  setCheck('#agentPersonality', s.agentPersonality);
  setCheck('#discordVoiceEnabled', s.discordVoiceEnabled);
  if ($('#voiceEngineUrl')) $('#voiceEngineUrl').value = s.voiceEngineUrl || 'http://127.0.0.1:4190';
  if ($('#discordVoiceGuildId')) $('#discordVoiceGuildId').value = s.discordVoiceGuildId || '';
  if ($('#discordVoiceChannelId')) $('#discordVoiceChannelId').value = s.discordVoiceChannelId || '';
  try {
    const d = await api.voice.discordStatus();
    if ($('#discordVoiceState')) $('#discordVoiceState').textContent = d.enabled ? (d.configured ? (d.connected ? 'Ready' : 'Configured, not joined') : 'Needs token and channel IDs') : 'Off';
    if ($('#discordVoiceTokenNote')) $('#discordVoiceTokenNote').textContent = d.token?.set ? `Token set (${d.token.source === 'env' ? 'environment' : 'encrypted store'}).` : 'Token not set.';
  } catch { /* settings still usable */ }
}

async function saveVoicePatch(patch) {
  state.settings = await api.setSettings(patch);
}

$('#voiceSpeakReplies')?.addEventListener('change', (e) => saveVoicePatch({ voiceSpeakReplies: e.target.checked }));
$('#voiceSpokenStyle')?.addEventListener('change', (e) => saveVoicePatch({ voiceSpokenStyle: e.target.checked }));
$('#agentPersonality')?.addEventListener('change', (e) => saveVoicePatch({ agentPersonality: e.target.checked }));
$('#discordVoiceEnabled')?.addEventListener('change', async (e) => {
  await saveVoicePatch({ discordVoiceEnabled: e.target.checked });
  refreshVoiceSettings();
});
$('#voiceEngineUrl')?.addEventListener('change', (e) => saveVoicePatch({ voiceEngineUrl: e.target.value.trim() || 'http://127.0.0.1:4190' }));
$('#discordVoiceGuildId')?.addEventListener('change', (e) => saveVoicePatch({ discordVoiceGuildId: e.target.value.trim() }));
$('#discordVoiceChannelId')?.addEventListener('change', (e) => saveVoicePatch({ discordVoiceChannelId: e.target.value.trim() }));

$('#voiceHealth')?.addEventListener('click', async () => {
  const note = $('#voiceHealthNote');
  note.textContent = 'Checking…';
  try {
    const h = await api.voice.health();
    note.textContent = h.ok ? `Engine ready${h.voice ? ` · ${h.voice}` : ''}${h.model ? ` · ${h.model}` : ''}.` : `Engine unavailable${h.error ? `: ${h.error}` : ''}. Chat still works.`;
  } catch (err) {
    note.textContent = 'Engine unavailable. Chat still works.';
  }
});

$('#voiceSpeakLast')?.addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.currentId);
  const turn = chat?.turns?.at(-1);
  const entries = (turn?.entries || []).filter((e) => e.kind !== 'debate' && String(e.text || '').trim());
  const entry = entries.filter((e) => e.kind === 'final').at(-1) || entries.at(-1);
  if (!entry) { toast('There is no reply to speak yet.'); return; }
  const r = await api.voice.speak({ chatId: chat.id, entryId: entry.id, text: entry.text });
  if (!r?.ok) toast('Could not speak that reply. The engine may be down.');
});

$('#discordVoiceTokenSave')?.addEventListener('click', async () => {
  const input = $('#discordVoiceToken');
  const token = String(input?.value || '').trim();
  try {
    await api.voice.setDiscordToken(token);
    if (input) input.value = '';
    toast(token ? 'Discord bot token saved in the encrypted store.' : 'Discord bot token cleared.');
    refreshVoiceSettings();
  } catch (err) {
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') + ' You can also set DUET_DISCORD_BOT_TOKEN.');
  }
});

$('#openSettings')?.addEventListener('click', () => { refreshVoiceSettings(); });
api.onTurnEvent((ev) => {
  if (ev.type === 'voice-play') playVoiceClip(ev);
  if (ev.type === 'voice-notice' && ev.text) toast(ev.text);
});
refreshVoiceSettings();
