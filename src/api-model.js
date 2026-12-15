// OpenAI-style chat APIs (OpenAI for ChatGPT, xAI for Grok, and anything compatible) with the user's own key.
// Stateless: Duet keeps each chat's message history and sends it with every request.
const { CliError, CAPACITY } = require('./cli');

const trimBase = (b) => String(b || '').replace(/\/+$/, '');

function apiError(status, body, name) {
  let msg = '';
  try { const j = JSON.parse(body); msg = j.error?.message || j.message || j.error || ''; } catch { msg = body; }
  msg = String(msg || '').slice(0, 400);
  if (status === 401 || status === 403) return new CliError(`${name} did not accept the API key.`, { hint: 'Check the key in Settings → Models.', detail: msg });
  if (status === 429 || CAPACITY.test(msg)) return new CliError(`${name} has hit a usage or rate limit.`, { hint: 'capacity', detail: msg });
  if (status === 404 || /model/i.test(msg) && /not (found|exist)|does not exist|invalid/i.test(msg)) {
    return new CliError(`${name} does not offer that model.`, { hint: 'Pick another model in Settings → Models.', detail: msg });
  }
  if (status === 402 || /billing|insufficient|credit/i.test(msg)) return new CliError(`${name} needs credit on the account.`, { hint: 'capacity', detail: msg });
  return new CliError(`${name} failed (HTTP ${status}).`, { detail: msg });
}

/** Lists the account's chat models (newest-looking first). */
async function listModels({ base, key, name = 'The service', signal }) {
  if (!key) throw new CliError(`No API key for ${name}.`, { hint: 'Add one in Settings → Models.' });
  let r, body;
  try {
    r = await fetch(`${trimBase(base)}/models`, { headers: { Authorization: `Bearer ${key}` }, signal });
    body = await r.text();
  } catch (e) {
    // Stopped while the list was loading: a stop, not an error.
    if (signal?.aborted || e.name === 'AbortError') throw new CliError('Stopped.', { hint: 'aborted' });
    throw e;
  }
  if (!r.ok) throw apiError(r.status, body, name);
  let ids = [];
  try { ids = (JSON.parse(body).data || []).map((m) => m.id).filter(Boolean); } catch { /* not JSON */ }
  // Leave out models that can't chat.
  ids = ids.filter((id) => !/embed|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|search-preview|davinci|babbage|imagine|video/i.test(id));
  return ids.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/** The default model when none is chosen: the first that matches the provider's preferences. */
function pickDefault(ids, prefer = []) {
  for (const re of prefer) {
    const hit = ids.filter((id) => re.test(id) && !/mini|nano|fast|preview|beta|vision/i.test(id))[0] || ids.find((id) => re.test(id));
    if (hit) return hit;
  }
  return ids[0] || '';
}

/**
 * One streamed reply.
 * @returns {Promise<{text: string, usage: object|null, model: string}>}
 */
async function runApi({ base, key, model, messages, name = 'The service', timeoutMs = 600000, onDelta, signal }) {
  if (!key) throw new CliError(`No API key for ${name}.`, { hint: 'Add one in Settings → Models.' });
  const ctl = new AbortController();
  // An idle limit, not a total one: a long answer that keeps streaming is never cut off; silence for timeoutMs is.
  let timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs);
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs); };
  const onAbort = () => ctl.abort(new Error('stopped'));
  signal?.addEventListener('abort', onAbort, { once: true }); if (signal?.aborted) onAbort(); // stopped before it started
  try {
    let r;
    try {
      r = await fetch(`${trimBase(base)}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true } }),
        signal: ctl.signal,
      });
    } catch (err) {
      if (signal?.aborted) throw new CliError('Stopped.', { hint: 'aborted' });
      if (ctl.signal.aborted) throw new CliError(`${name} went quiet for ${Math.round(timeoutMs / 60000)} min and was stopped.`);
      throw new CliError(`Could not reach ${name}.`, { hint: 'Check your internet connection.', detail: err.message });
    }
    if (!r.ok) throw apiError(r.status, await r.text(), name);
    let text = '', usage = null, buf = '', got = model;
    const decoder = new TextDecoder();
    const handle = (line) => {
      const s = line.trim();
      if (!s.startsWith('data:')) return;
      const data = s.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev.error) throw apiError(500, JSON.stringify(ev), name);
      if (ev.model) got = ev.model;
      const d = ev.choices?.[0]?.delta?.content;
      if (d) { text += d; onDelta?.(d); }
      if (ev.usage) usage = ev.usage;
    };
    try {
      for await (const chunk of r.body) {
        bump();
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      if (buf) handle(buf);
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (signal?.aborted) throw new CliError('Stopped.', { hint: 'aborted' });
      if (ctl.signal.aborted) throw new CliError(`${name} went quiet for ${Math.round(timeoutMs / 60000)} min and was stopped.`);
      throw new CliError(`${name} stopped mid-reply.`, { detail: err.message });
    }
    if (!text.trim()) throw new CliError(`${name} sent an empty reply.`);
    return {
      text: text.trim(), model: got,
      usage: usage ? { modelName: got, input: usage.prompt_tokens || 0, output: usage.completion_tokens || 0, cacheRead: usage.prompt_tokens_details?.cached_tokens || 0 } : null,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

module.exports = { runApi, listModels, pickDefault, apiError };
