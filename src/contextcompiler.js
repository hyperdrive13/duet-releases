'use strict';
/**
 * The context compiler (directive section 9): what goes with a message besides the message itself.
 *
 *   compile({ budget, sections: [{ id, title, priority, max, items: [{ text, source, at, key }] } | { id, raw }] })
 *     → { text, manifest: [{ id, items, chars, dropped, duplicates }] }
 *
 * Sections go in by priority (lower first) until the character budget is used; inside a section newer items come
 * first, at most `max`. The same fact from two sources appears once (normalised text). Each item keeps its source.
 * `raw` blocks (already formatted and budgeted elsewhere, like recalled memories) pass through whole if they fit.
 * Nothing here decides relevance: each source returns only what matches the message (World.relevant,
 * Failures.relevant, Strand.recallBlock, PrivateMemory.block).
 */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function compile({ budget = 12000, sections = [] } = {}) {
  const seen = new Set();
  const manifest = [];
  let used = 0;
  const parts = [];
  for (const s of [...sections].sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9))) {
    const m = { id: s.id, items: 0, chars: 0, dropped: 0, duplicates: 0 };
    manifest.push(m);
    if (s.raw != null) {
      const raw = String(s.raw);
      if (!raw) continue;
      if (used + raw.length > budget) { m.dropped = 1; continue; }
      parts.push(raw); used += raw.length; m.items = 1; m.chars = raw.length;
      for (const line of raw.split('\n')) if (line.length > 20) seen.add(norm(line.replace(/^[-*]\s*/, '')));
      continue;
    }
    const items = [...(s.items || [])].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, s.max || Infinity);
    m.dropped += Math.max(0, (s.items || []).length - items.length);
    const head = s.title ? `## ${s.title}\n` : '';
    const lines = [];
    let size = head.length;
    for (const it of items) {
      const key = it.key || norm(it.text);
      if (seen.has(key)) { m.duplicates++; continue; }
      const line = `- ${it.text}${it.source ? ` (${it.source})` : ''}\n`;
      if (used + size + line.length > budget) { m.dropped++; continue; }
      seen.add(key); lines.push(line); size += line.length;
    }
    if (!lines.length) continue;
    const block = `${head}${lines.join('')}\n`;
    parts.push(block); used += block.length; m.items = lines.length; m.chars = block.length;
  }
  return { text: parts.join(''), manifest, used, budget };
}

module.exports = { compile };
