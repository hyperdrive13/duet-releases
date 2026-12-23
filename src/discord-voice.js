// Private Discord bot path: join a voice channel and speak Duet replies.
// A webhook cannot speak in a voice channel, so this is a bot.
// Disabled by default. Does not log in, join, or send unless explicitly enabled
// and configured. Token comes from DUET_DISCORD_BOT_TOKEN or the encrypted key store.
// Never logs or returns the token.
const dgram = require('dgram');
const { speakText } = require('./voice');

const TOKEN_ENV = 'DUET_DISCORD_BOT_TOKEN';
const KEY_ID = 'discordBot';

function redact(value) {
  return String(value || '')
    .replace(/Bot\s+\S+/gi, 'Bot [redacted]')
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .replace(/discord(?:app)?\.com\/api\/webhooks\/\S+/gi, '[redacted-webhook]');
}

function readToken({ env = process.env, keys } = {}) {
  const fromEnv = String(env[TOKEN_ENV] || '').trim();
  if (fromEnv) return fromEnv;
  try { return String(keys?.get?.(KEY_ID) || '').trim(); } catch { return ''; }
}

function tokenStatus({ env = process.env, keys } = {}) {
  const token = readToken({ env, keys });
  return { set: !!token, source: token ? (String(env[TOKEN_ENV] || '').trim() ? 'env' : 'store') : null };
}

function configOf(settings = {}) {
  return {
    enabled: !!settings.discordVoiceEnabled,
    guildId: String(settings.discordVoiceGuildId || '').trim(),
    channelId: String(settings.discordVoiceChannelId || '').trim(),
  };
}

function readyToConnect(settings, token) {
  const c = configOf(settings);
  return c.enabled && !!token && !!c.guildId && !!c.channelId;
}

/** Minimal Discord gateway + voice session. Tests inject a fake transport instead. */
class DiscordTransport {
  constructor({ fetch: fetchFn, WebSocket: WS, log } = {}) {
    this.fetch = fetchFn || globalThis.fetch;
    this.WebSocket = WS || globalThis.WebSocket;
    this.log = log || (() => {});
    this.gw = null;
    this.voiceWs = null;
    this.udp = null;
    this.seq = null;
    this.heartbeat = null;
    this.sessionId = null;
    this.userId = null;
    this.voice = null;
    this.guildId = null;
    this.channelId = null;
  }

  note(msg) { try { this.log(redact(msg)); } catch { /* ignore */ } }

  async connect({ token, guildId, channelId }) {
    if (!token) throw new Error('Discord bot token is not set.');
    this.guildId = guildId;
    this.channelId = channelId;
    const me = await this.rest(token, 'GET', '/users/@me');
    this.userId = me.id;
    await this.openGateway(token);
    await this.joinVoice(token);
    return { ok: true, userId: this.userId };
  }

  async rest(token, method, path, body) {
    const res = await this.fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Discord REST ${res.status}`);
    if (res.status === 204) return {};
    return res.json();
  }

  openGateway(token) {
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
      this.gw = ws;
      const fail = (e) => { this.note('Discord gateway failed'); reject(e instanceof Error ? e : new Error('Discord gateway failed')); };
      ws.addEventListener('error', fail);
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        if (msg.s != null) this.seq = msg.s;
        if (msg.op === 10) {
          const ms = msg.d.heartbeat_interval;
          this.heartbeat = setInterval(() => { try { ws.send(JSON.stringify({ op: 1, d: this.seq })); } catch { /* closed */ } }, ms);
          ws.send(JSON.stringify({
            op: 2,
            d: { token, intents: (1 << 0) | (1 << 7), properties: { os: process.platform, browser: 'duet', device: 'duet' } },
          }));
        } else if (msg.op === 0 && msg.t === 'READY') {
          resolve();
        } else if (msg.op === 0 && msg.t === 'VOICE_SERVER_UPDATE' && msg.d?.guild_id === this.guildId) {
          this.voice = { ...(this.voice || {}), token: msg.d.token, endpoint: msg.d.endpoint, guildId: msg.d.guild_id };
        } else if (msg.op === 0 && msg.t === 'VOICE_STATE_UPDATE' && msg.d?.user_id === this.userId) {
          this.sessionId = msg.d.session_id;
        }
      });
      setTimeout(() => { if (ws.readyState !== 1) fail(new Error('Discord gateway timed out')); }, 12000);
    });
  }

  joinVoice(token) {
    this.gw.send(JSON.stringify({
      op: 4,
      d: { guild_id: this.guildId, channel_id: this.channelId, self_mute: false, self_deaf: true },
    }));
    return this.waitForVoice().then(() => this.openVoiceSocket());
  }

  waitForVoice() {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (this.sessionId && this.voice?.token && this.voice?.endpoint) return resolve();
        if (Date.now() - start > 10000) return reject(new Error('Discord voice join timed out'));
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  openVoiceSocket() {
    return new Promise((resolve, reject) => {
      const endpoint = String(this.voice.endpoint || '').replace(/:80$/, '');
      const ws = new this.WebSocket(`wss://${endpoint}/?v=4`);
      this.voiceWs = ws;
      let ssrc, udpPort, address;
      const fail = (e) => reject(e instanceof Error ? e : new Error('Discord voice socket failed'));
      ws.addEventListener('error', fail);
      ws.addEventListener('message', async (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        if (msg.op === 8) {
          setInterval(() => { try { ws.send(JSON.stringify({ op: 3, d: Date.now() })); } catch { /* closed */ } }, msg.d.heartbeat_interval);
          ws.send(JSON.stringify({
            op: 0,
            d: { server_id: this.guildId, user_id: this.userId, session_id: this.sessionId, token: this.voice.token },
          }));
        } else if (msg.op === 2) {
          ssrc = msg.d.ssrc; udpPort = msg.d.port; address = msg.d.ip;
          this.voice.ip = address;
          this.voice.port = udpPort;
          this.udp = dgram.createSocket('udp4');
          const discovered = await discoverIp(this.udp, address, udpPort, ssrc);
          ws.send(JSON.stringify({
            op: 1,
            d: { protocol: 'udp', data: { address: discovered.ip, port: discovered.port, mode: 'aead_aes256_gcm_rtpsize' } },
          }));
        } else if (msg.op === 4) {
          this.voice.secret = msg.d.secret_key;
          this.voice.ssrc = ssrc;
          this.voice.mode = msg.d.mode;
          resolve();
        }
      });
    });
  }

  async play(audio) {
    if (!this.voiceWs || !this.udp || !this.voice?.secret) throw new Error('Discord voice is not connected.');
    const packets = encodeOpusPackets(audio);
    this.voiceWs.send(JSON.stringify({ op: 5, d: { speaking: 1, delay: 0, ssrc: this.voice.ssrc } }));
    let seq = 0, timestamp = 0, nonce = 0;
    for (const frame of packets) {
      const header = Buffer.alloc(12);
      header[0] = 0x80; header[1] = 0x78;
      header.writeUInt16BE(seq++ & 0xffff, 2);
      header.writeUInt32BE(timestamp >>> 0, 4);
      header.writeUInt32BE(this.voice.ssrc >>> 0, 8);
      timestamp += 960;
      const packet = encryptPacket(header, frame, this.voice.secret, nonce++);
      this.udp.send(packet, this.voice.port, this.voice.ip);
      await wait(20);
    }
    this.voiceWs.send(JSON.stringify({ op: 5, d: { speaking: 0, delay: 0, ssrc: this.voice.ssrc } }));
    return { ok: true, frames: packets.length };
  }

  async disconnect() {
    try { this.gw?.send(JSON.stringify({ op: 4, d: { guild_id: this.guildId, channel_id: null, self_mute: true, self_deaf: true } })); } catch { /* closed */ }
    clearInterval(this.heartbeat);
    try { this.voiceWs?.close(); } catch { /* closed */ }
    try { this.gw?.close(); } catch { /* closed */ }
    try { this.udp?.close(); } catch { /* closed */ }
    this.gw = this.voiceWs = this.udp = null;
  }
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function discoverIp(udp, address, port, ssrc) {
  return new Promise((resolve, reject) => {
    const packet = Buffer.alloc(74);
    packet.writeUInt16BE(1, 0);
    packet.writeUInt16BE(70, 2);
    packet.writeUInt32BE(ssrc >>> 0, 4);
    udp.once('message', (msg) => {
      const ip = msg.subarray(8, msg.indexOf(0, 8)).toString();
      const discoveredPort = msg.readUInt16BE(msg.length - 2);
      resolve({ ip, port: discoveredPort });
    });
    udp.send(packet, port, address, (err) => { if (err) reject(err); });
    setTimeout(() => reject(new Error('Discord UDP discovery timed out')), 5000);
  });
}

function encodeOpusPackets(audio) {
  let OpusScript;
  try { OpusScript = require('opusscript'); } catch { throw new Error('Discord voice needs the opusscript encoder.'); }
  const pcm = wavTo48kStereo(audio);
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const frames = [];
  const frameBytes = 960 * 2 * 2;
  for (let i = 0; i + frameBytes <= pcm.length; i += frameBytes) {
    frames.push(Buffer.from(encoder.encode(pcm.subarray(i, i + frameBytes), 960)));
  }
  encoder.delete?.();
  return frames;
}

function wavTo48kStereo(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.bytes || buf);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF') {
    // Not WAV: treat as already-PCM-ish silence rather than crashing Duet.
    return Buffer.alloc(960 * 2 * 2);
  }
  const channels = b.readUInt16LE(22);
  const rate = b.readUInt32LE(24);
  const bits = b.readUInt16LE(34);
  let offset = 12;
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    if (id === 'data') { offset += 8; return resampleTo48kStereo(b.subarray(offset, offset + size), { channels, rate, bits }); }
    offset += 8 + size;
  }
  return Buffer.alloc(960 * 2 * 2);
}

function resampleTo48kStereo(data, { channels, rate, bits }) {
  const srcCh = Math.max(1, channels || 1);
  const width = bits === 8 ? 1 : 2;
  const samples = Math.floor(data.length / (width * srcCh));
  const outSamples = Math.max(1, Math.round(samples * 48000 / (rate || 48000)));
  const out = Buffer.alloc(outSamples * 4);
  for (let i = 0; i < outSamples; i++) {
    const src = Math.min(samples - 1, Math.floor(i * (rate || 48000) / 48000));
    let sample = 0;
    if (width === 1) sample = (data[src * srcCh] - 128) << 8;
    else sample = data.readInt16LE(src * srcCh * 2);
    out.writeInt16LE(sample, i * 4);
    out.writeInt16LE(sample, i * 4 + 2);
  }
  return out;
}

function encryptPacket(header, payload, secret, nonce) {
  const crypto = require('crypto');
  const key = Buffer.from(secret);
  const nonceBuf = Buffer.alloc(12);
  nonceBuf.writeUInt32BE(nonce >>> 0, 0);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonceBuf);
  cipher.setAAD(header);
  const enc = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, enc, tag, nonceBuf.subarray(0, 4)]);
}

class DiscordVoiceBot {
  /**
   * @param {{ getSettings, getToken, voice, transport, notice, log }} opts
   */
  constructor({ getSettings, getToken, voice, transport, notice, log } = {}) {
    this.getSettings = getSettings || (() => ({}));
    this.getToken = getToken || (() => '');
    this.voice = voice;
    this.transport = transport || new DiscordTransport({ log });
    this.notice = notice || (() => {});
    this.log = log || (() => {});
    this.connected = false;
    this.connecting = null;
  }

  status() {
    const settings = this.getSettings() || {};
    const token = this.getToken();
    const cfg = configOf(settings);
    return {
      enabled: cfg.enabled,
      configured: readyToConnect(settings, token),
      connected: this.connected,
      guildId: cfg.guildId || null,
      channelId: cfg.channelId || null,
      tokenSet: !!token,
    };
  }

  async ensureConnected() {
    const settings = this.getSettings() || {};
    const token = this.getToken();
    if (!readyToConnect(settings, token)) return { ok: false, skipped: true, reason: 'disabled-or-unconfigured' };
    if (this.connected) return { ok: true };
    if (this.connecting) return this.connecting;
    const cfg = configOf(settings);
    this.connecting = this.transport.connect({ token, guildId: cfg.guildId, channelId: cfg.channelId })
      .then(() => { this.connected = true; return { ok: true }; })
      .catch((e) => {
        this.connected = false;
        this.notice('Discord voice could not connect. Duet keeps working.');
        this.log(redact(e.message || 'connect failed'));
        return { ok: false, error: redact(e.message || 'connect failed') };
      })
      .finally(() => { this.connecting = null; });
    return this.connecting;
  }

  /** Speak a reply in the configured voice channel. No-op unless enabled and configured. */
  async speakReply(text) {
    const settings = this.getSettings() || {};
    if (!settings.discordVoiceEnabled) return { ok: false, skipped: true, reason: 'off' };
    const joined = await this.ensureConnected();
    if (!joined.ok) return joined;
    if (!this.voice) return { ok: false, error: 'voice engine missing' };
    const clip = await this.voice.synthesize(text, { format: 'wav' });
    if (!clip.ok) {
      this.notice('Voice engine is unavailable. Discord stayed quiet.');
      return clip;
    }
    try {
      await this.transport.play(clip);
      return { ok: true, spoken: clip.spoken || speakText(text, settings) };
    } catch (e) {
      this.log(redact(e.message || 'play failed'));
      this.notice('Discord voice playback failed. The chat reply is still there.');
      return { ok: false, error: redact(e.message || 'play failed') };
    }
  }

  async stop() {
    this.connected = false;
    try { await this.transport.disconnect?.(); } catch { /* already down */ }
  }
}

module.exports = {
  TOKEN_ENV, KEY_ID, DiscordVoiceBot, DiscordTransport, readToken, tokenStatus, configOf, readyToConnect, redact,
};
