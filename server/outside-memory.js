/* The owner's Claude and Gemini memories inside Duet's own memory, so the local models know what those know.
     Claude   ~/.claude/projects/<project>/memory/*.md   notes Claude Code keeps, one topic a file
     Gemini   ~/.gemini/antigravity-cli                  no memory file: its conversations are what it remembers. Each
              becomes one line of memory (what it was about, when), and its text goes to the library, word for word.
   One way: nothing is ever written to those folders. A note that changed there is updated here, one that was deleted
   there is forgotten here. Kept as owner_private: friends, partners and cloud models do not get them. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { store, audit, knobs } from './core.js';
import { addMemory, deleteMemory } from './memory.js';
import { addDoc, removeDoc } from './library.js';
import { ownConversations, PREMIUM_DIR } from './premium.js';

const state = store('outside-memory.json', { notes: {}, last: null });
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const TYPE = { user: 'preference', feedback: 'preference', project: 'project', reference: 'fact' };
const SCRATCH = /[\\/](temp|tmp|scratch[^\\/]*|testdata|duet-(test|clitest|perm|pickup)[^\\/]*)([\\/]|$)|scratch-\d{4}/i;

/* A note as pieces recall can use: whole paragraphs, each with the note's title so it stands alone. */
export function pieces(text, title, max = 700) {
  const out = []; let cur = '';
  for (const para of text.split(/\n\s*\n/).flatMap((p) => (p.length > max ? p.split(/(?<=[.!?])\s+(?=[A-Z0-9`])/) : [p])).map((p) => p.trim()).filter(Boolean)) {
    if (cur && cur.length + para.length > max) { out.push(cur); cur = ''; }
    cur = cur ? `${cur}\n${para}` : para;
  }
  if (cur) out.push(cur);
  return out.map((p) => `${title}: ${p}`.slice(0, 3900));
}
export function readNote(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const field = (k) => (m ? (new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm').exec(m[1]) || [])[1]?.trim().replace(/^["']|["']$/g, '') || '' : '');
  return { title: field('name') || path.basename(file, '.md'), about: field('description'), type: TYPE[field('type')] || 'fact', body: (m ? raw.slice(m[0].length) : raw).replace(/\[\[([^\]]+)\]\]/g, '$1').trim() };
}

/* Brings one outside item in line: what is new is added, what is gone is forgotten. */
function put(key, hash, make) {
  const was = state.value.notes[key];
  if (was?.hash === hash) return 0;
  const now = { hash, ids: [], docs: [] };
  make(now);
  if (was) { for (const id of was.ids) if (!now.ids.includes(id)) deleteMemory(id, 'outside memory'); for (const d of was.docs || []) if (!now.docs.includes(d)) removeDoc(d); }
  state.value.notes[key] = now;
  return 1;
}
const remember = (now, type, text, source, ref) => {
  try { const m = addMemory(type, text, source, { source, ref, scope: 'owner_private', verification: 'unverified' }); if (!now.ids.includes(m.id)) now.ids.push(m.id); }
  catch { /* looks like a secret, or empty: stays out */ }
};

export function importClaude(root = path.join(os.homedir(), '.claude', 'projects'), seen = new Set()) {
  let n = 0, dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return 0; }
  for (const d of dirs) {
    const dir = path.join(root, d.name, 'memory');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md'); } catch { continue; }
    for (const f of files) {
      const file = path.join(dir, f), key = `claude:${d.name}/${f}`;
      seen.add(key);
      let note; try { note = readNote(file); } catch { continue; }
      const text = [note.about, note.body].filter(Boolean).join('\n\n');
      n += put(key, sha(note.title + text), (now) => { for (const p of pieces(text, note.title)) remember(now, note.type, p, 'claude memory', key); });
    }
  }
  return n;
}

export function importGemini(root = path.join(os.homedir(), '.gemini', 'antigravity-cli'), seen = new Set()) {
  const file = path.join(root, 'conversation_summaries.db');
  if (!fs.existsSync(file)) return 0;
  const own = ownConversations(); let db, rows = [], n = 0;
  try { db = new DatabaseSync(file, { readOnly: true }); rows = db.prepare("SELECT conversation_id id, title, preview, last_modified_time at, workspace_uris ws FROM conversation_summaries WHERE parent_conversation_id = '' ORDER BY last_modified_time DESC LIMIT 500").all(); }
  catch { return 0; } finally { try { db?.close(); } catch { /* busy */ } }
  for (const r of rows) {
    const ws = (() => { try { return decodeURIComponent(r.ws || ''); } catch { return r.ws || ''; } })();
    if (own.has(r.id) || SCRATCH.test(ws) || ws.toLowerCase().includes(PREMIUM_DIR.replace(/\\/g, '/').toLowerCase())) continue;
    const key = `gemini:${r.id}`; seen.add(key);
    const said = [];
    try {
      for (const l of fs.readFileSync(path.join(root, 'brain', r.id, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8').split('\n')) {
        if (!l) continue;
        const j = JSON.parse(l);
        if (j.type === 'USER_INPUT' && j.content) said.push(`Owner: ${String(j.content).replace(/<\/?USER_REQUEST>/g, '').replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim()}`);
        else if (j.type === 'PLANNER_RESPONSE' && j.content) said.push(`Gemini: ${String(j.content).trim()}`);
      }
    } catch { /* only its summary is left */ }
    const title = String(r.title || r.preview || '').replace(/\s+/g, ' ').trim().slice(0, 160), day = String(r.at).slice(0, 10);
    if (!title && !said.length) continue;
    const text = said.join('\n\n');
    n += put(key, sha(title + text), (now) => {
      const asked = (said.find((s) => s.startsWith('Owner: ')) || '').slice(7, 300).replace(/\s+/g, ' ');
      remember(now, 'episode', `Gemini conversation ${day}: ${title || asked}${asked && asked !== title ? `. The owner asked: ${asked}` : ''}`, 'gemini memory', key);
      if (text.length > 80) { const d = addDoc({ kind: 'gemini', title: `Gemini ${day}: ${title}`, source: key, text }); if (d) now.docs.push(d.id); }
    });
  }
  return n;
}

export function syncOutside({ claudeRoot, geminiRoot } = {}) {
  if (knobs.settings?.premium_memory === false) return { off: true };
  const seen = new Set();
  const c = importClaude(claudeRoot, seen), g = importGemini(geminiRoot, seen);
  let gone = 0;
  for (const [k, v] of Object.entries(state.value.notes)) {
    // forget only what was really deleted: a folder that cannot be read right now is not a deletion
    const root = k.startsWith('claude:') ? claudeRoot || path.join(os.homedir(), '.claude', 'projects') : geminiRoot || path.join(os.homedir(), '.gemini', 'antigravity-cli');
    if (seen.has(k) || !fs.existsSync(root) || ![...seen].some((s) => s.slice(0, 7) === k.slice(0, 7))) continue;
    for (const id of v.ids) deleteMemory(id, 'outside memory');
    for (const d of v.docs || []) removeDoc(d);
    delete state.value.notes[k]; gone++;
  }
  state.value.last = new Date().toISOString(); state.save();
  if (c || g || gone) audit('system', 'outside memory', `Claude ${c} · Gemini ${g} · forgotten ${gone}`);
  return outsideStatus({ claude: c, gemini: g, gone });
}
export function outsideStatus(changed) {
  const v = Object.entries(state.value.notes), of = (p) => v.filter(([k]) => k.startsWith(p));
  return { last: state.value.last, claude: { notes: of('claude:').length, memories: of('claude:').reduce((a, [, x]) => a + x.ids.length, 0) }, gemini: { conversations: of('gemini:').length, texts: of('gemini:').reduce((a, [, x]) => a + (x.docs?.length || 0), 0) }, ...(changed ? { changed } : {}) };
}
let timer = null;
export function startOutside() {
  const go = () => { try { syncOutside(); } catch (e) { audit('system', 'outside memory failed', e.message); } };
  setTimeout(go, 15_000).unref(); timer ||= setInterval(go, 10 * 60_000); timer.unref();
}
