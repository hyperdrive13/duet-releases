// Every llama-server option, read from the installed build's own `--help`, so the Control panel always matches the
// exact program Duet runs (new builds add flags; nothing is hard-coded). Also applies the user's overrides to the
// command line Duet builds, and lists the per-request sampling fields llama-server accepts.
'use strict';

/** Flags Duet always sets itself (or that only print and exit): shown read-only, never overridden. */
const MANAGED = new Set(['--model', '--host', '--port', '--help', '--version', '--list-devices', '--completion-bash', '--cache-list', '--usage']);

/**
 * Parses `llama-server --help` into [{ key, aliases, arg, choices, negatable, section, desc, def, env, removed }].
 * key is the canonical long flag (e.g. "--ctx-size").
 */
function parseHelp(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const out = [];
  let section = 'general';
  let cur = null;
  const push = () => { if (cur) { finish(cur); out.push(cur); cur = null; } };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const sec = /^-----\s*(.+?)\s*-----$/.exec(line);
    if (sec) { push(); section = sec[1].replace(/ params$/, ''); continue; }
    if (/^-/.test(line)) {
      push();
      // The flag part ends at the first run of 2+ spaces (or the line, when the description wraps to the next).
      // "-c,    --ctx-size N": the padding after an alias's comma is not the description gap.
      const m = /^(\S.*?)(?:\s{2,}(.*))?$/.exec(line.replace(/,\s{2,}/g, ', '));
      cur = { spec: m[1].trim(), desc: (m[2] || '').trim(), section };
      continue;
    }
    if (cur && /^\s{10,}\S/.test(line)) cur.desc += (cur.desc ? ' ' : '') + line.trim();
  }
  push();
  // De-duplicate by key (a few flags appear in two sections).
  const seen = new Map();
  for (const e of out) if (e.key && !seen.has(e.key)) seen.set(e.key, e);
  return [...seen.values()];
}

function finish(e) {
  // Split "-c,    --ctx-size N" / "--kv-offload, -nkvo, --no-kv-offload" / "-fa,   --flash-attn [on|off|auto]".
  const parts = e.spec.split(/,\s+/);
  const aliases = [];
  let arg = '';
  for (const p of parts) {
    const m = /^(--?[\w.-]+)(?:\s+(.+))?$/.exec(p.trim());
    if (!m) continue;
    aliases.push(m[1]);
    if (m[2]) arg = m[2].trim();
  }
  e.aliases = aliases;
  const longs = aliases.filter((a) => a.startsWith('--'));
  e.negatable = longs.some((a) => a.startsWith('--no-')) && longs.some((a) => !a.startsWith('--no-'));
  e.key = longs.find((a) => !a.startsWith('--no-')) || longs[0] || aliases[0] || null;
  e.arg = arg;
  // Choices from {a,b}, [a|b], <a|b>, or a bare comma list (--spec-type none,draft-simple,...).
  let choices = null;
  const brace = /^[{[<]([^}\]>]+)[}\]>]$/.exec(arg);
  if (brace && /[|,]/.test(brace[1])) choices = brace[1].split(/[|,]/).map((x) => x.trim()).filter(Boolean);
  else if (/^[\w-]+(,[\w-]+){2,}$/.test(arg)) { choices = arg.split(','); e.multi = true; }
  const allowed = /allowed values:\s*([\w\s,.-]+?)\s*\(default/i.exec(e.desc);
  if (!choices && allowed) choices = allowed[1].split(/,\s*/).map((x) => x.trim()).filter(Boolean);
  e.choices = choices;
  const def = /\(default:\s*([^)]*)\)/i.exec(e.desc);
  e.def = def ? def[1].trim() : null;
  const env = /\(env:\s*([A-Z0-9_]+)\)/.exec(e.desc);
  e.env = env ? env[1] : null;
  e.removed = /argument has been removed|deprecated/i.test(e.desc);
  e.managed = aliases.some((a) => MANAGED.has(a));
  e.numeric = !choices && /^(N|F|P|L|N\/F)$/.test(arg);
  e.desc = e.desc.replace(/\s*\(env:[^)]*\)/g, '').trim();
  delete e.spec;
}

/**
 * Applies overrides { "--ctx-size": 65536, "--mlock": true, "--kv-offload": false, ... } to a command line Duet
 * built. Any existing occurrence of the flag (under any alias) is removed first, so the override always wins.
 * true = flag present; false = its --no- form (or removed); '' / null = leave Duet's own value.
 */
function applyOverrides(args, overrides, catalog) {
  const byKey = new Map(catalog.map((e) => [e.key, e]));
  const out = [...args];
  const extra = [];
  for (const [key, val] of Object.entries(overrides || {})) {
    if (val === '' || val == null) continue;
    const e = byKey.get(key);
    if (!e || e.managed || e.removed) continue;
    const names = new Set(e.aliases);
    for (let i = 0; i < out.length; i++) {
      if (names.has(out[i])) { out.splice(i, e.arg && !e.negatable ? 2 : 1); i--; }
    }
    if (val === true) extra.push(e.key);
    else if (val === false) { const neg = e.aliases.find((a) => a.startsWith('--no-')); if (neg) extra.push(neg); }
    else if (e.arg) extra.push(e.key, String(val));
    else if (String(val) === 'on' || String(val) === 'true') extra.push(e.key);
  }
  return [...out, ...extra];
}

/**
 * Fields llama-server takes per request (POST /v1/chat/completions, same as /completion). Duet sends a role's profile
 * with each call: "head" for chat replies and agents, "background" for reflection, naming, titles and summaries.
 */
const REQUEST_FIELDS = [
  // group, key, type, hint
  ['Temperature', 'temperature', 'number', 'Randomness. 0 = always the most likely token.'],
  ['Temperature', 'dynatemp_range', 'number', 'Dynamic temperature: ± range around temperature (0 = off).'],
  ['Temperature', 'dynatemp_exponent', 'number', 'Dynamic temperature exponent.'],
  ['Truncation', 'top_k', 'int', 'Keep only the K most likely tokens (0 = off).'],
  ['Truncation', 'top_p', 'number', 'Nucleus sampling: smallest set with this total probability.'],
  ['Truncation', 'min_p', 'number', 'Drop tokens below this fraction of the top token\'s probability.'],
  ['Truncation', 'typical_p', 'number', 'Locally typical sampling (1 = off).'],
  ['Truncation', 'top_n_sigma', 'number', 'Keep tokens within N standard deviations of the top logit (-1 = off).'],
  ['Truncation', 'min_keep', 'int', 'Minimum tokens every sampler must keep.'],
  ['XTC', 'xtc_probability', 'number', 'Chance to exclude the top choices (0 = off).'],
  ['XTC', 'xtc_threshold', 'number', 'Probability above which tokens count as top choices.'],
  ['Repetition', 'repeat_penalty', 'number', 'Penalty for repeating recent tokens (1 = off).'],
  ['Repetition', 'repeat_last_n', 'int', 'How many recent tokens the penalty looks at (-1 = context).'],
  ['Repetition', 'presence_penalty', 'number', 'Penalty for any token already present.'],
  ['Repetition', 'frequency_penalty', 'number', 'Penalty growing with how often a token appeared.'],
  ['DRY', 'dry_multiplier', 'number', 'DRY anti-repetition strength (0 = off).'],
  ['DRY', 'dry_base', 'number', 'DRY exponential base.'],
  ['DRY', 'dry_allowed_length', 'int', 'Repeats shorter than this are free.'],
  ['DRY', 'dry_penalty_last_n', 'int', 'How far back DRY looks (-1 = context).'],
  ['DRY', 'dry_sequence_breakers', 'json', 'JSON array of strings that reset DRY matching, e.g. ["\\n", ":", "\\""]'],
  ['Mirostat', 'mirostat', 'int', '0 = off, 1 = Mirostat, 2 = Mirostat 2.0 (replaces the other samplers).'],
  ['Mirostat', 'mirostat_tau', 'number', 'Target entropy.'],
  ['Mirostat', 'mirostat_eta', 'number', 'Learning rate.'],
  ['Order & output', 'samplers', 'json', 'JSON array: sampler order, e.g. ["penalties","dry","top_n_sigma","top_k","typ_p","top_p","min_p","xtc","temperature"]'],
  ['Order & output', 'seed', 'int', 'Random seed (-1 = random). Fixed seed + temperature 0 = repeatable.'],
  ['Order & output', 'max_tokens', 'int', 'Most tokens one call may write (blank = no limit).'],
  ['Order & output', 'n_keep', 'int', 'Prompt tokens kept when the context fills (-1 = all).'],
  ['Order & output', 'n_probs', 'int', 'Return top-N token probabilities.'],
  ['Order & output', 'n_indent', 'int', 'Minimum line indentation for code.'],
  ['Order & output', 't_max_predict_ms', 'int', 'Time limit for writing, in ms (0 = none).'],
  ['Order & output', 'ignore_eos', 'bool', 'Keep writing past the end-of-text token.'],
  ['Order & output', 'stop', 'json', 'JSON array of stop strings.'],
  ['Order & output', 'logit_bias', 'json', 'JSON: [[token_id_or_string, bias], ...]'],
  ['Order & output', 'grammar', 'text', 'GBNF grammar that constrains every output.'],
  ['Order & output', 'json_schema', 'json', 'JSON schema the output must follow.'],
  ['Server', 'cache_prompt', 'bool', 'Reuse the cached prompt prefix (keep on for speed).'],
  ['Server', 'parallel_tool_calls', 'bool', 'Let the model call several tools in one step.'],
  ['Server', 'id_slot', 'int', 'Pin this role to a server slot (-1 = any).'],
  ['Server', 'timings_per_token', 'bool', 'Report timings with every token.'],
  ['Server', 'return_progress', 'bool', 'Report prompt-reading progress.'],
  ['Thinking', 'enable_thinking', 'bool', 'Chat-template switch: think before answering.'],
  ['Thinking', 'reasoning_effort', 'text', 'Chat-template effort: low, medium or high (gpt-oss style).'],
  ['Thinking', 'reasoning_budget', 'int', 'Thinking token budget for this role (-1 = unrestricted).'],
];

/** Turns a stored profile into request-body fields (types fixed, blanks dropped, template switches nested). */
function requestBody(profile) {
  const out = {};
  const kw = {};
  const types = Object.fromEntries(REQUEST_FIELDS.map((f) => [f[1], f[2]]));
  for (const [k, v] of Object.entries(profile || {})) {
    if (v === '' || v == null || !types[k]) continue;
    let val = v;
    const t = types[k];
    if (t === 'number' || t === 'int') { val = Number(v); if (!Number.isFinite(val)) continue; if (t === 'int') val = Math.round(val); }
    else if (t === 'bool') val = v === true || v === 'true' || v === 'on';
    else if (t === 'json') { if (typeof v === 'string') { try { val = JSON.parse(v); } catch { continue; } } }
    if (k === 'enable_thinking' || k === 'reasoning_effort') kw[k] = val;
    else out[k] = val;
  }
  if (Object.keys(kw).length) out.chat_template_kwargs = kw;
  return out;
}

module.exports = { parseHelp, applyOverrides, REQUEST_FIELDS, requestBody, MANAGED };
