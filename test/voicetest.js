// Local voice client, spoken style, personality, and Discord bot path (mocked).
// Run: node test/voicetest.js
const http = require('http');
const S = require('path').join(__dirname, '..', 'src') + '/';
const voice = require(S + 'voice.js');
const personality = require(S + 'personality.js');
const discord = require(S + 'discord-voice.js');
const { localSystemPrompt } = require(S + 'orchestrator.js');

let pass = 0, fail = 0;
const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function addr(server) {
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

(async () => {
  // ---- personality ----
  ok(!personality.enabled({}), 'personality is off by default');
  ok(personality.promptBlock({}) === '', 'no personality block when off');
  ok(/cocky/.test(personality.promptBlock({ agentPersonality: true })) && /Do the actual work first/.test(personality.promptBlock({ agentPersonality: true })), 'personality block asks for swagger and the actual work');
  const samples = personality.sampleReplies();
  ok(samples.length >= 2 && samples.every((s) => s.user && s.reply), 'original sample replies exist');
  const banned = /guardian|cayde|ace of spades|nathan fillion|you're my favorite|hunter vanguard/i;
  ok(samples.every((s) => !banned.test(s.reply) && !banned.test(s.user)), 'samples do not copy Destiny or actor lines');

  const fakeLocal = { cfg: () => ({ model: 'local-test', tools: 'off' }) };
  const plain = localSystemPrompt({ local: fakeLocal, brain: null, settings: {}, workspace: '/tmp/duet', useBrain: false });
  const styled = localSystemPrompt({ local: fakeLocal, brain: null, settings: { agentPersonality: true }, workspace: '/tmp/duet', useBrain: false });
  ok(!/## Personality/.test(plain), 'local agent prompt stays plain when personality is off');
  ok(/## Personality/.test(styled) && /wisecrack/.test(styled), 'local agent prompt includes the personality when on');

  // ---- spoken style does not need the stored reply rewritten ----
  const stored = '## Result\nThe **build** failed on `src/voice.js`. See https://example.test/x';
  ok(voice.plainForSpeech(stored) === 'Result The build failed on src/voice.js. See', 'plain speech strips markdown, code and URLs');
  const spoken = voice.spokenStyle(stored, { personalityOn: false });
  ok(spoken !== stored && /failed|tripped|deal/i.test(spoken), 'spoken-only style pass restyles wording');
  ok(voice.speakText(stored, { voiceSpokenStyle: false }) === voice.plainForSpeech(stored), 'style pass can be turned off');
  ok(voice.speakText('Done. Tests passed.', { voiceSpokenStyle: true, agentPersonality: true }) === 'Done. Tests passed.', 'when personality already shaped the reply, speech stays close to the written text');

  ok(voice.pickReply({ entries: [{ id: 'a', kind: 'answer', model: 'local', text: 'Hello there.', status: 'done' }] }).text === 'Hello there.', 'picks the local agent reply');
  ok(voice.engineBase('http://127.0.0.1:4190') === 'http://127.0.0.1:4190', 'default engine URL is accepted');

  // ---- mocked engine ----
  const seen = [];
  const server = await listen((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, model: 'mock-exo', voice: 'original-gravel' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/speech') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        seen.push(body);
        const wav = body.format === 'wav';
        res.writeHead(200, { 'Content-Type': wav ? 'audio/wav' : 'audio/ogg' });
        res.end(Buffer.from(wav ? 'RIFFMOCKWAV' : 'OGGMOCK'));
      });
      return;
    }
    res.writeHead(404); res.end();
  });

  let settings = { voiceEngineUrl: addr(server), voiceSpeakReplies: false, voiceSpokenStyle: true, agentPersonality: false, voiceFormat: 'ogg' };
  const played = [];
  const notices = [];
  const client = new voice.VoiceClient({
    getSettings: () => settings,
    play: (clip) => played.push(clip),
    notice: (m) => notices.push(m),
  });

  const health = await client.health();
  ok(health.ok && health.model === 'mock-exo' && health.voice === 'original-gravel', 'health reads the mocked engine');

  const off = await client.speakReply('The build failed again.');
  ok(off.skipped && played.length === 0, 'auto-speak stays off by default');

  const clip = await client.synthesize('The build failed again.', { format: 'ogg' });
  ok(clip.ok && clip.bytes.toString() === 'OGGMOCK' && /ogg/.test(clip.contentType), 'speech returns ogg bytes from the mocked engine');
  ok(seen[0].format === 'ogg' && seen[0].style === 'exo-cocky' && /tripped|failed/i.test(seen[0].text), 'speech request sends styled text, ogg, and style');

  const wav = await client.synthesize('Done.', { format: 'wav' });
  ok(wav.ok && wav.format === 'wav' && seen[1].format === 'wav', 'wav format is requested when asked');

  settings = { ...settings, voiceSpeakReplies: true };
  const auto = await client.speakReply('Look at that, tests passed.');
  ok(auto.ok && played.length === 1, 'when enabled, a reply is requested and played');

  server.close();
  const down = await client.speakReply('Still here?', { force: true });
  ok(!down.ok && notices.length === 1, 'engine down: speak fails quietly with a notice');
  const healthDown = await client.health();
  ok(!healthDown.ok, 'health reports the engine down without throwing');

  // ---- Discord path stays off and never needs a real login ----
  ok(!discord.readyToConnect({}, ''), 'Discord voice is not ready with empty settings');
  ok(!discord.configOf({}).enabled, 'Discord voice is disabled by default');
  const tokenInfo = discord.tokenStatus({ env: {}, keys: { get: () => '' } });
  ok(tokenInfo.set === false && !('token' in tokenInfo), 'token status never returns the token');
  ok(discord.readToken({ env: { DUET_DISCORD_BOT_TOKEN: 'secret-token-value' } }) === 'secret-token-value', 'token can come from the environment');
  ok(!/secret-token-value/.test(discord.redact('Bot secret-token-value failed')), 'redact strips bot tokens from logs');

  let joins = 0, plays = 0;
  const fakeTransport = {
    connect: async () => { joins++; return { ok: true }; },
    play: async () => { plays++; return { ok: true }; },
    disconnect: async () => {},
  };
  const bot = new discord.DiscordVoiceBot({
    getSettings: () => ({ discordVoiceEnabled: false, discordVoiceGuildId: '1', discordVoiceChannelId: '2' }),
    getToken: () => 'should-not-be-used',
    voice: client,
    transport: fakeTransport,
  });
  const skipped = await bot.speakReply('Hello');
  ok(skipped.skipped && joins === 0 && plays === 0, 'disabled Discord path does not join or speak');

  const liveServer = await listen((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, model: 'm', voice: 'v' })); return; }
    if (req.url === '/v1/speech') {
      req.on('data', () => {});
      req.on('end', () => { res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end(Buffer.from('RIFFDISCORD')); });
      return;
    }
    res.writeHead(404); res.end();
  });
  const liveClient = new voice.VoiceClient({ getSettings: () => ({ voiceEngineUrl: addr(liveServer), voiceSpokenStyle: false }) });
  const enabledBot = new discord.DiscordVoiceBot({
    getSettings: () => ({ discordVoiceEnabled: true, discordVoiceGuildId: 'guild', discordVoiceChannelId: 'chan', voiceSpokenStyle: false }),
    getToken: () => 'test-token',
    voice: liveClient,
    transport: fakeTransport,
  });
  const spoke = await enabledBot.speakReply('Ship it.');
  ok(spoke.ok && joins === 1 && plays === 1, 'enabled Discord path joins through the mock transport and speaks');
  ok(!JSON.stringify(enabledBot.status()).includes('test-token'), 'Discord status does not include the token');

  let disconnects = 0;
  const failing = {
    connect: async () => { throw new Error('join failed'); },
    play: async () => {},
    disconnect: async () => { disconnects++; },
  };
  const failBot = new discord.DiscordVoiceBot({
    getSettings: () => ({ discordVoiceEnabled: true, discordVoiceGuildId: 'guild', discordVoiceChannelId: 'chan' }),
    getToken: () => 'test-token',
    voice: liveClient,
    transport: failing,
  });
  const failed = await failBot.speakReply('Nope');
  ok(!failed.ok && disconnects === 1 && !failBot.status().connected, 'a failed Discord connect is cleaned up');

  let stops = 0, reconnects = 0;
  let liveSettings = { discordVoiceEnabled: true, discordVoiceGuildId: 'guild', discordVoiceChannelId: 'chan', voiceSpokenStyle: false };
  const tracking = {
    connect: async ({ channelId }) => { reconnects++; tracking.channelId = channelId; return { ok: true }; },
    play: async () => { plays++; },
    disconnect: async () => { stops++; },
  };
  const liveBot = new discord.DiscordVoiceBot({
    getSettings: () => liveSettings,
    getToken: () => 'test-token',
    voice: liveClient,
    transport: tracking,
  });
  await liveBot.speakReply('One');
  liveSettings = { ...liveSettings, discordVoiceEnabled: false };
  const afterOff = await liveBot.speakReply('Two');
  ok(afterOff.skipped && stops === 1 && !liveBot.status().connected, 'turning Discord voice off leaves the channel');
  liveSettings = { discordVoiceEnabled: true, discordVoiceGuildId: 'guild', discordVoiceChannelId: 'chan', voiceSpokenStyle: false };
  await liveBot.speakReply('Three');
  liveSettings = { ...liveSettings, discordVoiceChannelId: 'other' };
  await liveBot.syncSettings();
  await liveBot.speakReply('Four');
  ok(reconnects === 3 && tracking.channelId === 'other', 'changing the voice channel leaves the old one and joins the new one');
  liveServer.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
