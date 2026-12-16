'use strict';
// The engine registry: one entry per local inference engine ("kind" in settings.localKind). It holds what each
// engine is (who starts it, the wire format it speaks, its default address, how to tell it is up) so local.js,
// main.js and the Models panel ask one place instead of repeating "if (kind === ...)" facts.
//
//   managed:  Duet starts and stops it (llama.cpp, PolyStrata, Strata); the others are servers the user runs.
//   wire:     'openai' (/v1/chat/completions) or 'ollama' (/api/chat).
//   health:   the GET that answers when the server is up (managed engines report through their own classes).
//   stall:    the no-output watchdog applies (llama-server can hang mid-stream).
//
// PolyStrata stays the default engine. "openai" covers every OpenAI-compatible server; PRESETS only fill in its URL.

const ENGINES = Object.freeze({
  polystrata: { id: 'polystrata', label: 'PolyStrata', managed: true, wire: 'openai', defaultUrl: '', health: '/health', stall: false,
    startHint: 'Duet starts PolyStrata itself. Check its folder in Matrix → Local engine.' },
  llamacpp: { id: 'llamacpp', label: 'llama.cpp (run by Duet)', managed: true, wire: 'openai', defaultUrl: '', health: '/health', stall: true,
    startHint: 'Retry in a moment. Details are in llama-server.log in Duet\'s folder.' },
  strata: { id: 'strata', label: 'Strata', managed: true, wire: 'openai', defaultUrl: '', health: '/v1/models', stall: false,
    startHint: 'Start the preset again (Models → Local models), or check it in Strata.' },
  ollama: { id: 'ollama', label: 'Ollama', managed: false, wire: 'ollama', defaultUrl: 'http://127.0.0.1:11434', health: '/api/version', stall: false,
    startHint: 'Start Ollama (or your local server) and try again.' },
  openai: { id: 'openai', label: 'OpenAI-compatible server', managed: false, wire: 'openai', defaultUrl: 'http://127.0.0.1:1234', health: '/v1/models', stall: false,
    startHint: 'Start your local server and try again.' },
});

/** Address presets for localKind 'openai' (servers the user runs). Choosing one only fills in the URL. */
const PRESETS = Object.freeze([
  { id: 'lmstudio', label: 'LM Studio', kind: 'openai', url: 'http://127.0.0.1:1234' },
  { id: 'llama-server', label: 'llama.cpp llama-server you run', kind: 'openai', url: 'http://127.0.0.1:8081' },
  { id: 'ollama-openai', label: 'Ollama (OpenAI endpoint)', kind: 'openai', url: 'http://127.0.0.1:11434' },
  { id: 'jan', label: 'Jan', kind: 'openai', url: 'http://127.0.0.1:1337' },
  { id: 'vllm', label: 'vLLM', kind: 'openai', url: 'http://127.0.0.1:8000' },
]);

const has = (id) => Object.prototype.hasOwnProperty.call(ENGINES, id);
const get = (id) => (has(id) ? ENGINES[id] : ENGINES.ollama);
const list = () => Object.values(ENGINES);
const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

/** The URL for a server the user runs: the setting, else the engine's default. Managed engines report their own. */
function userUrl(kind, s = {}) { return trimUrl(s.localUrl) || get(kind).defaultUrl; }

/**
 * Is the server at url answering? One GET on the engine's health path with a timeout. Resolves to
 * { ok, kind, url, ms, status?, version?, models?, error? } and never throws. fetchFn: test seam.
 */
async function probe(kind, url, { timeoutMs = 2500, fetchFn = globalThis.fetch } = {}) {
  const e = get(kind);
  const base = trimUrl(url);
  const t0 = Date.now();
  const out = (o) => ({ kind: e.id, url: base, ms: Date.now() - t0, ...o });
  if (!base) return out({ ok: false, error: 'No server address yet (not started).' });
  if (!/^https?:\/\//i.test(base)) return out({ ok: false, error: 'The address must start with http:// or https://.' });
  try {
    const r = await fetchFn(base + e.health, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return out({ ok: false, status: r.status, error: 'The server answered ' + r.status + ' on ' + e.health + '.' });
    let j = null; try { j = await r.json(); } catch { /* health without JSON is still up */ }
    const models = Array.isArray(j?.data) ? j.data.map((m) => m.id) : Array.isArray(j?.models) ? j.models.map((m) => m.name || m.id) : undefined;
    return out({ ok: true, status: r.status, ...(j?.version ? { version: j.version } : {}), ...(models ? { models } : {}) });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return out({ ok: false, error: timedOut ? 'No answer within ' + timeoutMs + ' ms.' : 'Nothing is answering at ' + base + ' (' + (err?.cause?.code || err?.message || 'unreachable') + ').' });
  }
}

/**
 * Where a request goes when the chosen engine can't be reached: PolyStrata (the default engine), only for servers
 * the user runs, only when it is installed and set up, and only when the fallback is on. null = no fallback.
 */
function fallbackFor(kind, { enabled = true, polystrataReady = false } = {}) {
  if (!enabled || get(kind).managed || !has(kind)) return null;
  return polystrataReady ? 'polystrata' : null;
}

module.exports = { ENGINES, PRESETS, has, get, list, userUrl, probe, fallbackFor, trimUrl };
