// Local voice output for Duet agent replies.
// Talks to a speech engine on loopback (default http://127.0.0.1:4190).
// Off by default. If the engine is down, Duet keeps working and reports a quiet notice.
//
// Contract:
//   GET  /health      -> JSON { ok, model, voice }
//   POST /v1/speech   -> JSON { text, format: "wav"|"ogg", style?: string }
//                     -> raw audio bytes with the matching Content-Type
const { URL } = require('url');

const DEFAULT_BASE = 'http://127.0.0.1:4190';
const DEFAULT_STYLE = 'exo-cocky';
const HEALTH_MS = 800;
const SPEECH_MS = 30000;
const MAX_SPEAK_CHARS = 1800;

function engineBase(url) {
  const raw = String(url || DEFAULT_BASE).trim() || DEFAULT_BASE;
  let u;
  try { u = new URL(raw); } catch { throw new Error('Voice engine URL is not valid.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Voice engine URL must be http or https.');
  return u.origin;
}

function withTimeout(ms, signal) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: ac.signal, done: () => { clearTimeout(t); signal?.removeEventListener?.('abort', onAbort); } };
}

/** Strip markdown, code and URLs so the engine reads the reply, not the markup. */
function plainForSpeech(text) {
  let s = String(text || '');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/!\[[^\]]*]\([^)]*\)/g, ' ');
  s = s.replace(/\[([^\]]+)]\([^)]*\)/g, '$1');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  s = s.replace(/^\s*[-*+]\s+/gm, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > MAX_SPEAK_CHARS) s = s.slice(0, MAX_SPEAK_CHARS - 1).replace(/\s+\S*$/, '') + '…';
  return s;
}

/**
 * Spoken-only style pass. Does not change the stored reply.
 * Quick, cocky, wisecracking; original phrasing.
 */
function spokenStyle(text, { personalityOn = false } = {}) {
  const plain = plainForSpeech(text);
  if (!plain) return '';
  if (personalityOn) return plain;
  const first = plain.split(/(?<=[.!?])\s+/)[0] || plain;
  const rest = plain.slice(first.length).trim();
  const opener = pickOpener(plain);
  const body = rest ? `${first} ${rest}` : first;
  return `${opener} ${body}`.replace(/\s+/g, ' ').trim();
}

function pickOpener(plain) {
  const n = plain.length;
  if (/\b(fail|error|broke|crash|wrong)\b/i.test(plain)) return 'Alright, that one tripped.';
  if (/\b(done|fixed|passed|ready|finished)\b/i.test(plain)) return 'Look at that.';
  if (n < 80) return 'Short version:';
  return 'Here\'s the deal:';
}

function speakText(text, settings = {}) {
  const styled = settings.voiceSpokenStyle !== false;
  if (!styled) return plainForSpeech(text);
  return spokenStyle(text, { personalityOn: !!settings.agentPersonality });
}

function pickReply(turn) {
  const entries = Array.isArray(turn?.entries) ? turn.entries : [];
  const usable = entries.filter((e) => e && e.status !== 'error' && e.status !== 'stopped' && String(e.text || '').trim());
  const finals = usable.filter((e) => e.kind === 'final' || e.label === 'Combined answer');
  const local = usable.filter((e) => e.model === 'local' && e.kind !== 'debate');
  const spoken = (finals.at(-1) || local.at(-1) || usable.filter((e) => e.kind !== 'debate').at(-1));
  return spoken ? { entryId: spoken.id, text: String(spoken.text), model: spoken.model } : null;
}

class VoiceClient {
  /**
   * @param {{ getSettings: () => object, fetch?: typeof fetch, play?: (clip) => void, notice?: (msg: string) => void }} opts
   */
  constructor({ getSettings, fetch: fetchFn, play, notice } = {}) {
    this.getSettings = getSettings || (() => ({}));
    this.fetch = fetchFn || globalThis.fetch;
    this.play = play || (() => {});
    this.notice = notice || (() => {});
    this.lastNoticeAt = 0;
  }

  settings() { return this.getSettings() || {}; }

  base() { return engineBase(this.settings().voiceEngineUrl || DEFAULT_BASE); }

  async health() {
    const t = withTimeout(HEALTH_MS);
    try {
      const res = await this.fetch(`${this.base()}/health`, { method: 'GET', signal: t.signal });
      if (!res.ok) return { ok: false, error: `health ${res.status}` };
      const data = await res.json();
      return { ok: !!data.ok, model: data.model || null, voice: data.voice || null };
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'voice engine timed out' : (e.message || 'voice engine unavailable') };
    } finally { t.done(); }
  }

  /**
   * Request speech from the local engine.
   * @returns {Promise<{ ok: true, bytes: Buffer, contentType: string, format: string, spoken: string } | { ok: false, error: string }>}
   */
  async synthesize(text, { format, style, signal } = {}) {
    const spoken = speakText(text, this.settings());
    if (!spoken) return { ok: false, error: 'nothing to speak' };
    const fmt = format === 'wav' ? 'wav' : 'ogg';
    const body = { text: spoken, format: fmt };
    const st = style !== undefined ? style : (this.settings().voiceSpokenStyle !== false ? DEFAULT_STYLE : undefined);
    if (st) body.style = st;
    const t = withTimeout(SPEECH_MS, signal);
    try {
      const res = await this.fetch(`${this.base()}/v1/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: fmt === 'wav' ? 'audio/wav' : 'audio/ogg' },
        body: JSON.stringify(body),
        signal: t.signal,
      });
      if (!res.ok) return { ok: false, error: `speech ${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) return { ok: false, error: 'empty audio' };
      const contentType = res.headers.get('content-type') || (fmt === 'wav' ? 'audio/wav' : 'audio/ogg');
      return { ok: true, bytes: buf, contentType, format: fmt, spoken };
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'voice engine timed out' : (e.message || 'voice engine unavailable') };
    } finally { t.done(); }
  }

  quietNotice(msg) {
    const now = Date.now();
    if (now - this.lastNoticeAt < 20000) return;
    this.lastNoticeAt = now;
    try { this.notice(msg); } catch { /* UI gone */ }
  }

  /** Speak a reply if auto-speak is on. Failures never throw to the caller. */
  async speakReply(text, { force = false, format } = {}) {
    const s = this.settings();
    if (!force && !s.voiceSpeakReplies) return { ok: false, skipped: true, reason: 'off' };
    const clip = await this.synthesize(text, { format: format || s.voiceFormat || 'ogg' });
    if (!clip.ok) {
      this.quietNotice('Voice engine is unavailable. Replies still work as usual.');
      return clip;
    }
    try { this.play(clip); } catch { /* playback is best-effort */ }
    return clip;
  }
}

module.exports = {
  DEFAULT_BASE, DEFAULT_STYLE, VoiceClient, engineBase, plainForSpeech, spokenStyle, speakText, pickReply,
};
