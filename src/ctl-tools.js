// The tools duetctl offers (see ctl.js). Each is { help, run(args, { model, chatId }) } and returns text or { output, exitCode }.
// They reuse the same pieces the local model's own tools use, so every model controls Duet the same way.
const path = require('path');

const PANELS = ['code', 'artifacts', 'terminal', 'memory', 'models', 'matrix', 'evolution', 'handoff', 'usage', 'settings'];
const SECRET = /key|token|secret|password|passwd|auth|cookie|credential/i;
// Names that only mention a token or key: counts of tokens, a hotkey, a keyword weight, a display switch.
const NOT_SECRET = /^(quickKey|showTokenStats|memoryWeightKeyword)$|(Max|Min|Budget)Tokens$/;
/** A setting holding a secret is hidden from duetctl and locked; anything not known to be harmless counts as one. */
const isSecret = (k) => SECRET.test(k) && !NOT_SECRET.test(k);
const NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'the local model', user: 'you' };

function makeTools(d) {
  // d: { liveUi, artifacts, store, emit, findChat, chatProjectDir, selfupdate, evolution, strand, providers, version }
  const num = (v, def) => (v == null || v === '' ? def : Number(v));
  const projectOf = (chatId) => { const c = chatId && d.findChat(chatId); return (c && d.chatProjectDir(c)) || d.store.settings.projectDir || d.store.workspace; };
  return {
    status: {
      help: 'What Duet is running: version, models switched on, folders, live UI patches.',
      run: (_a, ctx) => {
        const s = d.store.settings;
        return [
          `Duet ${d.version()} · called by ${ctx.model === 'user' ? 'the user (or a model outside a Duet chat)' : NAMES[ctx.model] || ctx.model}${ctx.chatId ? ` · chat ${ctx.chatId}` : ''}`,
          `Models on: ${d.providers.enabledModels(s).join(', ')}`,
          `Workspace: ${d.store.workspace}${s.projectDir ? ` · project folder: ${s.projectDir}` : ''}`,
          `This chat's project folder: ${projectOf(ctx.chatId)}`,
          `Chat folders: ${(s.chatFolders || []).map((f) => f.name + (f.dir ? ` (${f.dir})` : '')).join(', ') || 'none'}`,
          `Live UI patches: ${d.liveUi.on() ? 'on' : 'off'} (${d.liveUi.list().filter((p) => p.on).length} active)`,
          `Panels: ${PANELS.join(', ')}`,
        ].join('\n');
      },
    },
    ui: {
      help: 'Change Duet\'s window live. Actions: list, read --name, css --name --code, js --name --code, eval --code, enable/disable/remove --name, reload. Use --code @file to read it from a file.',
      run: (a, ctx) => d.liveUi.run(a, ctx.model),
    },
    artifact: {
      help: 'Artifacts panel. Actions: list, read --id [--v], save --id --title (--html or --path file.html), open --id [--v].',
      run: (a, ctx) => require('./artifacts').runTool(d.artifacts, a, { model: ctx.model, chatId: ctx.chatId, emit: d.emit, cwd: projectOf(ctx.chatId) }),
    },
    code: {
      help: 'Code panel. Actions: open --file path [--line n] (shows a file to the user), folder --dir path (opens a folder in it).',
      run: (a, ctx) => {
        if (a.action === 'folder') { if (!a.dir) return { output: 'Give --dir.', exitCode: 2 }; d.emit({ type: 'duet-open', what: 'code-folder', dir: path.resolve(String(a.dir)) }); return `Opened ${a.dir} in the Code panel.`; }
        if (!a.file) return { output: 'Give --file (and optionally --line).', exitCode: 2 };
        const file = path.resolve(projectOf(ctx.chatId), String(a.file));
        d.emit({ type: 'duet-open', what: 'code-file', file, line: num(a.line, 0) });
        return `Showing ${file}${a.line ? ` at line ${a.line}` : ''} in the Code panel.`;
      },
    },
    panel: {
      help: `Open or close a panel. Actions: open --name <${PANELS.join('|')}>, close --name <code|artifacts|terminal>.`,
      run: (a) => {
        const name = String(a.name || '');
        if (!PANELS.includes(name)) return { output: `--name must be one of ${PANELS.join(', ')}.`, exitCode: 2 };
        d.emit({ type: 'duet-open', what: 'panel', name, close: a.action === 'close' });
        return `${a.action === 'close' ? 'Closed' : 'Opened'} ${name}.`;
      },
    },
    toast: {
      help: 'Show the user a short notice in Duet: --text "…".',
      run: (a, ctx) => { if (!a.text) return { output: 'Give --text.', exitCode: 2 }; d.emit({ type: 'duet-toast', text: String(a.text).slice(0, 300), by: ctx.model }); return 'Shown.'; },
    },
    settings: {
      help: 'Duet settings. Actions: get [--key k], set --key k --value v (JSON values allowed: true, 5, ["a"]). Keys holding secrets are hidden and locked.',
      run: (a) => {
        const s = d.store.settings;
        if (!a.action || a.action === 'get') {
          if (a.key) return isSecret(a.key) ? { output: 'That setting holds a secret; it is not shown.', exitCode: 1 } : JSON.stringify(s[a.key] ?? null, null, 1);
          return Object.keys(s).filter((k) => !isSecret(k)).sort().map((k) => `${k} = ${JSON.stringify(s[k])?.slice(0, 120)}`).join('\n');
        }
        if (a.action === 'set') {
          const k = String(a.key || '');
          if (!k) return { output: 'Give --key and --value.', exitCode: 2 };
          if (isSecret(k)) return { output: 'Settings that hold secrets (keys, tokens, passwords) can only be changed by the user.', exitCode: 1 };
          let v = a.value;
          if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* plain text */ } }
          const before = s[k];
          d.store.saveSettings({ [k]: v });
          d.emit({ type: 'settings-changed' });
          return `${k}: ${JSON.stringify(before)} -> ${JSON.stringify(v)}. Most settings apply from the next reply; model and server settings after a model restart.`;
        }
        return { output: 'Actions: get, set.', exitCode: 2 };
      },
    },
    chats: {
      help: 'Chats. Actions: list [--limit n], read [--id id|current] [--turns n] (the last turns as text).',
      run: (a, ctx) => {
        if (!a.action || a.action === 'list') {
          return d.store.chats.slice(0, num(a.limit, 30)).map((c) => `${c.id}  ${c.title}  (${(c.turns || []).length} turns, ${new Date(c.updatedAt || c.createdAt).toISOString().slice(0, 16)}${c.folderId ? ', in a folder' : ''})`).join('\n') || 'No chats.';
        }
        if (a.action === 'read') {
          const id = !a.id || a.id === 'current' ? ctx.chatId : a.id;
          const c = id && d.findChat(id);
          if (!c) return { output: 'No such chat (give --id; "current" works only from inside a chat).', exitCode: 1 };
          const turns = (c.turns || []).slice(-num(a.turns, 6));
          return `# ${c.title}\n\n` + turns.map((t) => `USER: ${t.prompt || ''}\n` + (t.entries || []).map((e) => `${(e.model || '').toUpperCase()}: ${String(e.text || '').slice(0, 4000)}`).join('\n')).join('\n\n');
        }
        return { output: 'Actions: list, read.', exitCode: 2 };
      },
    },
    memory: {
      help: 'Shared memory. Actions: search --query "…".',
      run: async (a, ctx) => {
        if (!d.strand) return { output: 'The memory core is not loaded.', exitCode: 1 };
        return d.strand.runTool('search_memory', { query: String(a.query || a.q || '') }, ctx.model);
      },
    },
    self_update: {
      help: 'Rebuild Duet from its source and restart into it (rolls back if it won\'t start). Actions: status, build --message "…", apply, rollback.',
      run: (a) => d.selfupdate.run({ action: a.action || 'status', message: a.message }),
    },
    route: {
      help: 'The local model router (CPU helper or main model, with reasons, escalation and a bounded queue). Actions: status; run --kind classify|summarize|extract|judge|plan|code|debug … --prompt "…" [--max_tokens n] [--risk high].',
      run: async (a) => {
        if (!d.router) return { output: 'The router is not loaded.', exitCode: 1 };
        if ((a.action || 'status') === 'status') {
          const st = d.router.status();
          const kinds = Object.entries(st.stats).map(([k, s]) => `${k}: helper ${s.helperOk}/${s.helper}, main ${s.mainOk}/${s.main}`).join('; ') || 'none yet';
          const last = st.decisions.slice(-10).map((x) => `${new Date(x.at).toISOString().slice(11, 19)} ${x.kind} → ${x.via || '-'}${x.escalated ? ` (escalated: ${x.escalated.reason})` : ''}${x.cancelled ? ' (stopped)' : ''} ${x.ms} ms: ${x.reasons.join('; ')}`);
          return [`Main model: ${st.running} running, ${st.waiting} waiting (at most ${st.mainLimit} running, ${st.queueLimit} waiting).`, `Outcomes by kind: ${kinds}`, ...last].join('\n');
        }
        if (a.action !== 'run') return { output: 'Actions: status, run.', exitCode: 2 };
        const prompt = String(a.prompt || '').trim();
        if (!prompt) return { output: 'run needs --prompt.', exitCode: 2 };
        const r = await d.router.run({ kind: String(a.kind || 'general'), risk: a.risk, maxTokens: num(a.max_tokens, 600), messages: [{ role: 'user', content: prompt }] });
        const head = `[${r.via || 'none'}${r.escalated ? `, escalated from the helper: ${r.escalated.reason}` : ''}; ${r.route.reasons.join('; ')}; ${r.ms} ms]`;
        return r.ok ? `${head}\n${r.output}` : { output: `${head}\n${r.error || 'no answer'}`, exitCode: 1 };
      },
    },
    evolve: {
      help: 'Self-evolution (rules, settings, code trials). Actions as in the Evolution panel: status, rule --text, setting --key --value, …',
      run: async (a) => { if (!d.evolution) return { output: 'Evolution is not loaded.', exitCode: 1 }; const r = await d.evolution.run(a); if (a.action && a.action !== 'status') d.emit({ type: 'evolve-changed' }); return r; },
    },
  };
}

module.exports = { makeTools, PANELS, SECRET, isSecret, NAMES };
