// Per-model retry and live "what is it doing" notes.
// - A model's reply that failed or was stopped gets a "Retry <model>" button: only that model runs again, in place,
//   with the same prompt. In a collaborate message the combined answer is then written again to include it.
// - The combined answer of a collaborate message that went ahead without some models lists them, with a button each.
// - While a model works without text yet, a line says what it is doing (thinking, writing a file, ...).

function rtFind(entryId) {
  for (const chat of state.chats) for (const turn of chat.turns || []) if (turn.entries.some((e) => e.id === entryId)) return { chat, turn };
  return null;
}

const rtFailed = (e) => e.status === 'error' || e.status === 'stopped';
const rtModel = (e) => e.handoff?.from || e.model;

function rtPhaseLabel(p) {
  if (!p || p === 'writing') return '';
  if (p === 'thinking') return 'Thinking';
  if (p.startsWith('tool:')) {
    const n = p.slice(5);
    return ({ Write: 'Writing a file', Edit: 'Editing a file', MultiEdit: 'Editing a file', NotebookEdit: 'Editing a file', Read: 'Reading files',
      Glob: 'Looking through files', Grep: 'Searching files', Bash: 'Running a command', PowerShell: 'Running a command',
      WebSearch: 'Searching the web', WebFetch: 'Reading a web page', Task: 'Starting a helper', Agent: 'Starting a helper',
      TodoWrite: 'Planning' })[n] || (n ? `Using ${n}` : 'Working');
  }
  return '';
}

/** "Thinking…" / "Writing a file…" under a running reply. */
function renderPhase(entry, el) {
  if (!el) return;
  let note = el.querySelector(':scope > .phase-note');
  const label = entry.status === 'running' ? rtPhaseLabel(entry.phase) : '';
  const dots = el.querySelector('.md .typing');
  if (dots) dots.style.display = label ? 'none' : '';
  if (!label) { note?.remove(); return; }
  if (!note) {
    note = document.createElement('div');
    note.className = 'phase-note';
    const md = el.querySelector(':scope > .md') || el.querySelector('.md');
    md.after(note);
  }
  note.innerHTML = `<span class="spinner"></span>${esc(label)}…`;
}

async function rtRetry(chat, turn, entryIds, btn) {
  if (state.busy.has(chat.id)) { toast('Wait for the current reply to finish.'); return; }
  if (btn) btn.disabled = true;
  try {
    await api.retryEntries({ chatId: chat.id, turnId: turn.id, entryIds });
  } catch (err) {
    if (btn) btn.disabled = false;
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

function rtButton(label, model, onClick, busy) {
  const b = document.createElement('button');
  b.className = 'small retry-btn';
  b.innerHTML = `<span class="retry-ico" aria-hidden="true">↻</span>${model ? `<i class="dot ${model}"></i>` : ''}${esc(label)}`;
  b.disabled = busy;
  if (busy) b.title = 'Wait for the current reply to finish.';
  b.onclick = (ev) => { ev.stopPropagation(); onClick(b); };
  return b;
}

/** Retry buttons on a failed reply, and on a combined answer written without some models. */
function renderRetry(entry, el) {
  if (!el) return;
  el.querySelector(':scope > .retry-row')?.remove();
  if (entry.status === 'running') return; // before the search below: this runs on every redraw
  // The open chat first (where nearly every entry is), then the rest.
  const cur = typeof currentChat === 'function' ? currentChat() : null;
  const t0 = cur?.turns?.find((t) => t.entries.some((e) => e.id === entry.id));
  const found = t0 ? { chat: cur, turn: t0 } : rtFind(entry.id);
  if (!found) return;
  const { chat, turn } = found;
  if (turn.status === 'running' || entry.status === 'running') return;
  const busy = state.busy.has(chat.id);
  const row = document.createElement('div');
  row.className = 'retry-row';

  if (rtFailed(entry)) {
    const m = rtModel(entry);
    row.appendChild(rtButton(`Retry ${NAMES[m] || m}`, m, (b) => rtRetry(chat, turn, [entry.id], b), busy));
    if (turn.mode === 'collaborate' && entry.kind === 'debate') {
      const note = document.createElement('span');
      note.className = 'rt-note';
      note.textContent = 'Only this part runs again, then the combined answer is rewritten to include it.';
      row.appendChild(note);
    }
  } else if (turn.mode === 'collaborate' && (entry.kind === 'final') && entry.status === 'done') {
    const missing = turn.entries.filter((e) => e.kind === 'debate' && rtFailed(e));
    if (!missing.length) return;
    const models = [...new Set(missing.map(rtModel))];
    const names = models.map((m) => NAMES[m] || m);
    const note = document.createElement('span');
    note.className = 'rt-note';
    note.textContent = `${names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0]} didn't finish, so this answer was written without ${models.length > 1 ? 'them' : 'it'}.`;
    row.appendChild(note);
    for (const m of models) {
      const ids = missing.filter((e) => rtModel(e) === m).map((e) => e.id);
      row.appendChild(rtButton(`Retry ${NAMES[m] || m}`, m, (b) => rtRetry(chat, turn, ids, b), busy));
    }
    if (models.length > 1) row.appendChild(rtButton(models.length === 2 ? 'Retry both' : 'Retry all', null, (b) => rtRetry(chat, turn, missing.map((e) => e.id), b), busy));
  } else return;

  const anchor = el.querySelector(':scope > .error-box') || el.querySelector(':scope > .md');
  anchor.after(row);
}

/** Re-draws retry buttons in the open chat (after a reply starts or ends anywhere in it). */
function refreshRetry(chatId) {
  const chat = currentChat();
  if (!chat || (chatId && chat.id !== chatId)) return;
  for (const turn of chat.turns) for (const e of turn.entries) { const el = entryEl(e.id); if (el) renderRetry(e, el); }
}
