/* The chat address most AI programs know (/v1/models, /v1/chat/completions), so other tools on this PC can use the loaded
   model. Only from this PC. A whole answer waits its turn like a crew member's (your own chat goes first); a streamed one
   counts as somebody reading along. Accepts OpenAI tools and returns tool_calls in OpenAI format; never executes tools. */
import { randomUUID } from 'node:crypto';
import { readBody, sendJson, audit } from './core.js';
import { streamChat, listModels, resolve, looseJSON, jsonEnd, looseCall } from './providers.js';

const fail = (res, code, message, type = 'invalid_request_error') => sendJson(res, code, { error: { message, type } });
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p?.type === 'text' ? String(p.text ?? '') : null)) : c == null ? '' : [null]);
const callId = () => `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

function normalizeTools(rawTools, rawFunctions) {
  const list = Array.isArray(rawTools) && rawTools.length
    ? rawTools
    : Array.isArray(rawFunctions) && rawFunctions.length
      ? rawFunctions.map((f) => ({ type: 'function', function: f }))
      : [];
  const out = [];
  for (const item of list) {
    const fn = item?.type === 'function' ? item.function : (!item?.type && item?.name ? item : null);
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name || !/^[\w.-]{1,128}$/.test(name)) return { error: 'each tool must define a valid function name' };
    out.push({ name, description: String(fn.description || '').slice(0, 800), parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} } });
  }
  return { tools: out };
}

function toolPrompt(tools, choice) {
  const lines = [
    '# Tools',
    'You can call tools. To call one, write exactly:',
    '<tool_call>\n{"name": "<tool name>", "arguments": {<arguments as JSON>}}\n</tool_call>',
    'You may make several calls in one reply. After your calls, stop and wait for the tool results. When no tool is needed, answer normally without any tool call.',
    'Available tools · name(arguments): what it does · arguments marked ? are optional:',
    ...tools.map((t) => {
      const pr = t.parameters?.properties || {};
      const req = new Set(Array.isArray(t.parameters?.required) ? t.parameters.required : []);
      const args = Object.keys(pr).map((k) => `${k}${req.has(k) ? '' : '?'}${Array.isArray(pr[k]?.enum) ? `: ${pr[k].enum.join('|')}` : ''}`).join(', ');
      return `- ${t.name}(${args}): ${t.description}`;
    })
  ];
  if (choice === 'required') lines.push('You MUST call at least one available tool in this reply.');
  else if (choice && typeof choice === 'object' && choice.name) lines.push(`You MUST call the tool "${choice.name}" in this reply.`);
  return lines.join('\n');
}

/* Parse <tool_call> blocks (JSON or Qwen XML) and bare JSON tool objects for declared tools only. Never runs anything. */
export function extractToolCalls(text, tools) {
  if (!tools?.length) return { content: text, tool_calls: [] };
  const names = new Set(tools.map((t) => t.name));
  const found = [];
  const rx = /<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|(?=<tool_call>)|$)/g;
  let m;
  while ((m = rx.exec(text))) {
    const at = text.indexOf('{', m.index + 11);
    if (at >= 0 && /^\s*(?:```(?:json)?\s*)?$/.test(text.slice(m.index + 11, at))) {
      const end = jsonEnd(text, at);
      let j = null;
      if (end > 0) { try { j = JSON.parse(text.slice(at, end)); } catch { /* fall through */ } }
      if (j?.name && names.has(String(j.name))) {
        const args = typeof j.arguments === 'string' ? (() => { try { return looseJSON(j.arguments); } catch { return {}; } })() : (j.arguments || j.parameters || {});
        found.push({ name: String(j.name), args });
        const close = /^\s*(?:```\s*)?<\/tool_call>/.exec(text.slice(end));
        rx.lastIndex = end + (close ? close[0].length : 0);
        continue;
      }
    }
    const raw = m[1].trim().replace(/^```(?:json)?\s*|\s*```$/g, '').replace(/(?:\s*<\/?(?:arg|invoke|antml|parameters?|arguments|tool)\b[^>]*>?)+\s*$/, '');
    if (!raw) { if (!m[0]) rx.lastIndex++; continue; }
    const fx = raw.match(/^<function=([\w.-]+)>([\s\S]*?)(?:<\/function>)?$/);
    if (fx && names.has(fx[1])) {
      const args = {};
      for (const pm of fx[2].matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*<\/parameter>/g)) {
        let v = pm[2];
        try { v = JSON.parse(v); } catch { /* plain text */ }
        args[pm[1]] = v;
      }
      found.push({ name: fx[1], args });
      continue;
    }
    try {
      const j = looseJSON(raw);
      const args = typeof j.arguments === 'string' ? looseJSON(j.arguments) : (j.arguments || j.parameters || {});
      if (j?.name && names.has(String(j.name))) found.push({ name: String(j.name), args });
    } catch {
      const c = m[2] ? looseCall(raw, tools) : null;
      if (c && names.has(c.name)) found.push({ name: c.name, args: c.args || {} });
    }
  }
  let visible = text.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|(?=<tool_call>)|$)/g, '');
  if (!found.length) {
    const spans = [];
    for (let i = visible.indexOf('{'); i >= 0; i = visible.indexOf('{', i + 1)) {
      const end = jsonEnd(visible, i);
      if (end < 0) break;
      try {
        const j = JSON.parse(visible.slice(i, end));
        if (j && names.has(j.name) && (j.arguments || j.parameters)) {
          const args = typeof j.arguments === 'string' ? JSON.parse(j.arguments) : (j.arguments || j.parameters || {});
          found.push({ name: j.name, args });
          spans.push([i, end]);
          i = end - 1;
        }
      } catch { /* not a tool call */ }
    }
    for (let k = spans.length - 1; k >= 0; k--) visible = visible.slice(0, spans[k][0]) + visible.slice(spans[k][1]);
  }
  const tool_calls = found.map((c) => ({ id: callId(), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }));
  const cleaned = visible.trim();
  return { content: tool_calls.length ? (cleaned || null) : text, tool_calls };
}

/* An OpenAI request -> { messages, params, stream, usage, tools } or { error }. */
export function readRequest(b) {
  if (!Array.isArray(b?.messages) || !b.messages.length) return { error: 'messages is missing' };
  if (b.n > 1) return { error: 'only n = 1 is supported' };
  const norm = normalizeTools(b.tools, b.functions);
  if (norm.error) return { error: norm.error };
  let choice = 'auto';
  if (b.tool_choice != null) {
    if (b.tool_choice === 'none' || b.tool_choice === 'auto' || b.tool_choice === 'required') choice = b.tool_choice;
    else if (b.tool_choice?.type === 'function' && typeof b.tool_choice?.function?.name === 'string') {
      const name = b.tool_choice.function.name.trim();
      if (!norm.tools.some((t) => t.name === name)) return { error: `tool_choice names unknown tool ${name}` };
      choice = { name };
    } else return { error: 'unsupported tool_choice' };
  }
  const activeTools = choice === 'none' ? [] : norm.tools;
  const messages = [];
  for (const m of b.messages) {
    const role = m?.role === 'developer' ? 'system' : m?.role, t = textOf(m?.content);
    if (!['system', 'user', 'assistant', 'tool'].includes(role)) return { error: `role ${String(m?.role).slice(0, 30)} is not supported` };
    if (Array.isArray(t) && t.includes(null)) return { error: 'only text is supported in messages' };
    let content = Array.isArray(t) ? t.join('\n') : t;
    if (role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.length) {
      const blocks = m.tool_calls.map((tc) => {
        const fn = tc?.function || {};
        let args = {};
        if (typeof fn.arguments === 'string') { try { args = JSON.parse(fn.arguments); } catch { args = { raw: fn.arguments }; } }
        else if (fn.arguments && typeof fn.arguments === 'object') args = fn.arguments;
        return `<tool_call>\n${JSON.stringify({ name: String(fn.name || ''), arguments: args })}\n</tool_call>`;
      });
      content = [content, ...blocks].filter(Boolean).join('\n');
    }
    if (role === 'tool') {
      const tag = m?.tool_call_id ? ` id="${String(m.tool_call_id).slice(0, 64)}"` : '';
      const block = `<tool_response${tag}>\n${content}\n</tool_response>`;
      const prev = messages.at(-1);
      if (prev?.role === 'user') prev.content += `\n\n${block}`;
      else messages.push({ role: 'user', content: block });
      continue;
    }
    messages.push({ role, content });
  }
  if (activeTools.length) {
    const block = toolPrompt(activeTools, choice);
    if (messages[0]?.role === 'system') messages[0].content = `${block}\n\n${messages[0].content}`;
    else messages.unshift({ role: 'system', content: block });
  }
  const params = {}, num = (k, to = k) => { if (Number.isFinite(b[k])) params[to] = b[k]; };
  num('temperature'); num('top_p'); num('max_tokens'); num('max_completion_tokens', 'max_tokens'); num('seed');
  if (b.stop) params.stop = [b.stop].flat().map(String).slice(0, 4);
  return { messages, params, stream: b.stream === true, usage: b.stream_options?.include_usage === true, tools: activeTools };
}

export async function openaiApi(req, res, p, reqCtx = {}) {
  if (reqCtx.remote) return fail(res, 403, 'only from this PC', 'forbidden');
  if (p === '/v1/models' && req.method === 'GET') {
    let ids = []; try { ids = await listModels(resolve('main')); } catch { /* nothing loaded */ }
    return sendJson(res, 200, { object: 'list', data: ids.map((m) => ({ id: String(m?.id || m), object: 'model', created: 0, owned_by: 'duet' })) });
  }
  if (p !== '/v1/chat/completions' || req.method !== 'POST') return fail(res, 404, 'not here: /v1/models and /v1/chat/completions');
  const q = readRequest(await readBody(req));
  if (q.error) return fail(res, 400, q.error);
  const id = `chatcmpl-${randomUUID()}`, created = Math.floor(Date.now() / 1000), ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  const piece = (delta, finish_reason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'duet', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  let text = '', usage = null, open = false, sent = 0, held = false;
  const openStream = () => {
    if (open) return;
    open = true;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write(piece({ role: 'assistant', content: '' }));
  };
  audit('local program', 'model asked', `/v1/chat/completions · ${q.messages.length} messages${q.tools.length ? ` · ${q.tools.length} tools` : ''}`);
  try {
    for await (const ev of streamChat({ source: 'main', messages: q.messages, params: q.params, signal: ac.signal, lane: q.stream ? '' : 'crew' })) {
      if (ev.restart) { text = ''; sent = 0; held = false; }
      if (ev.usage) usage = ev.usage;
      if (!ev.delta) continue;
      text += ev.delta;
      if (!q.stream) continue;
      if (!q.tools.length) {
        openStream();
        res.write(piece({ content: ev.delta }));
        sent = text.length;
        continue;
      }
      if (held) continue;
      const tagAt = text.indexOf('<tool_call', sent);
      if (tagAt >= 0) {
        if (tagAt > sent) { openStream(); res.write(piece({ content: text.slice(sent, tagAt) })); }
        sent = tagAt;
        held = true;
        continue;
      }
      let safeEnd = text.length;
      const tailStart = Math.max(sent, text.length - 10);
      const lt = text.lastIndexOf('<', text.length - 1);
      if (lt >= tailStart && '<tool_call'.startsWith(text.slice(lt))) safeEnd = lt;
      if (safeEnd > sent) {
        openStream();
        res.write(piece({ content: text.slice(sent, safeEnd) }));
        sent = safeEnd;
      }
    }
  } catch (err) {
    if (ac.signal.aborted) return undefined;
    if (!open) return fail(res, 502, String(err.message || err), 'server_error');
    res.end(`data: ${JSON.stringify({ error: { message: String(err.message || err), type: 'server_error' } })}\n\n`); return undefined;
  }
  const inTok = usage?.prompt_tokens || 0, outTok = usage?.completion_tokens || 0, u = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
  const parsed = q.tools.length ? extractToolCalls(text, q.tools) : { content: text, tool_calls: [] };
  const why = parsed.tool_calls.length ? 'tool_calls' : (q.params.max_tokens && outTok >= q.params.max_tokens ? 'length' : 'stop');
  if (!q.stream) {
    const message = parsed.tool_calls.length
      ? { role: 'assistant', content: parsed.content, tool_calls: parsed.tool_calls }
      : { role: 'assistant', content: parsed.content };
    return sendJson(res, 200, { id, object: 'chat.completion', created, model: 'duet', choices: [{ index: 0, message, finish_reason: why }], usage: u });
  }
  openStream();
  if (parsed.tool_calls.length) {
    for (let i = 0; i < parsed.tool_calls.length; i++) {
      const tc = parsed.tool_calls[i];
      res.write(piece({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } }] }));
    }
  } else if (sent < text.length) {
    res.write(piece({ content: text.slice(sent) }));
  }
  res.write(piece({}, why));
  if (q.usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'duet', choices: [], usage: u })}\n\n`);
  res.end('data: [DONE]\n\n'); return undefined;
}
