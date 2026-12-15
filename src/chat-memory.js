// Deleting a chat keeps what mattered: before it goes, a snapshot is queued (on disk, so a quit doesn't lose it) and
// compressed into one memory of its key points (facts, decisions, preferences, fixes that worked, open to-dos).
// The local model does it when it's loaded (private, nothing leaves the PC); otherwise Claude's small model.
const fs = require('fs');
const path = require('path');

const PROMPT = `This conversation is being deleted. Compress it into ONE memory of the key things worth remembering long term:
facts about the user, their setup and projects; decisions made; preferences and corrections they gave; solutions that worked
(exact commands, settings, file paths, versions); and anything left unfinished. Leave out small talk, dead ends and anything
that only mattered inside this chat. Write it for a future reader who never saw the chat.
If nothing is worth keeping, reply {"skip": true}.
Otherwise reply with ONLY a JSON object, no prose:
{"name":"kebab-case-topic","description":"one line saying what this memory is about","type":"project|user|feedback|reference","tags":["2-5 short tags"],"body":"markdown bullet points, at most about 25 lines"}`;

/** The chat as plain text for the summary: every prompt and reply, each clipped; long chats keep their start and end. */
function transcript(chat, max = 30000) {
  const lines = [];
  for (const t of chat.turns || []) {
    if (t.prompt) lines.push(`User: ${String(t.prompt).slice(0, 2500)}`);
    for (const e of t.entries || []) {
      const text = String(e.text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (text) lines.push(`${e.model || e.who || 'assistant'}: ${text.slice(0, 2500)}`);
    }
  }
  const all = lines.join('\n\n');
  if (all.length <= max) return all;
  const head = Math.floor(max * 0.3);
  return `${all.slice(0, head)}\n\n[… middle of the chat left out …]\n\n${all.slice(all.length - (max - head))}`;
}

/** Worth compressing: a real conversation (not Duet's own self-evolution runs) with some substance. */
function worthKeeping(chat) {
  if (!chat || chat.evolution || chat.evolutionReview) return false;
  const replies = (chat.turns || []).flatMap((t) => (t.entries || []).map((e) => String(e.text || ''))).join('');
  return replies.trim().length >= 200;
}

function parse(text) {
  const clean = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const m = /\{[\s\S]*\}/.exec(clean);
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

class ChatMemory {
  /** ask(prompt) → text (picks the model); onSaved(memory, snap) after each saved memory. */
  constructor({ dir, brain, ask, getSettings, onSaved = () => {}, log = () => {} }) {
    Object.assign(this, { brain, ask, getSettings, onSaved, log });
    this.file = path.join(dir, 'chat-memory-queue.json');
    this.queue = [];
    // Damaged: kept aside as chat-memory-queue.json.corrupt-<time>, so the next save cannot overwrite it.
    this.queue = require('./jsonstore').loadJson(this.file, []);
    if (!Array.isArray(this.queue)) { if (fs.existsSync(this.file)) require('./jsonstore').keepDamaged(this.file, 'not a list'); this.queue = []; }
    this.busy = false;
  }
  on() { return this.getSettings()?.chatDeleteToMemory !== false; }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.queue), 'utf8'); } catch { /* next time */ } }

  /** Called just before a chat is deleted. Returns true if it was queued. */
  enqueue(chat) {
    if (!this.on() || !worthKeeping(chat)) return false;
    this.queue.push({ id: chat.id, title: chat.title || '', createdAt: chat.createdAt, updatedAt: chat.updatedAt, text: transcript(chat), tries: 0 });
    this.save();
    this.drain();
    return true;
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const snap = this.queue[0];
        try {
          const mem = await this.compress(snap);
          if (mem) this.onSaved(mem, snap);
          this.queue.shift();
        } catch (e) {
          snap.tries = (snap.tries || 0) + 1;
          this.log(`chat memory for "${snap.title}" failed (${snap.tries}): ${e.message}`);
          if (snap.tries >= 3) this.queue.shift();
          else { this.save(); break; } // try again later (next delete or next start)
        }
        this.save();
      }
    } finally { this.busy = false; }
  }

  async compress(snap) {
    const when = new Date(snap.updatedAt || snap.createdAt || Date.now()).toISOString().slice(0, 10);
    const j = parse(await this.ask(`${PROMPT}\n\nChat title: ${snap.title}\nLast active: ${when}\n\n${snap.text}`));
    if (!j) throw new Error('no usable summary');
    if (j.skip || !String(j.body || '').trim()) { this.log(`chat "${snap.title}" had nothing worth keeping`); return null; }
    let name = String(j.name || snap.title || 'chat-notes').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'chat-notes';
    // Never overwrite an existing memory: a new name instead.
    for (let i = 2; this.brain.getMemory(name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
    const tags = [...new Set([...(Array.isArray(j.tags) ? j.tags : []), 'from-chat'])];
    return this.brain.saveMemory({
      name, description: String(j.description || snap.title).slice(0, 300), type: j.type, tags,
      body: `${String(j.body).trim()}\n\n_Kept from the chat "${snap.title}" (last active ${when}) when it was deleted._`,
      source: 'duet', origin: `chat:${snap.id}`,
    }, { by: 'duet', how: 'kept from a deleted chat', chatId: snap.id, chatTitle: snap.title });
  }
}

module.exports = { ChatMemory, transcript, worthKeeping, PROMPT };
