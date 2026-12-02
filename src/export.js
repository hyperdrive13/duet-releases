// Export a chat as Markdown or PDF. The PDF is printed from a hidden window with scripts turned off.
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');

const NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'Local model' };
const strip = (t) => String(t || '')
  .replace(/```duet-(memory|artifact)[\s\S]*?```/g, '')
  .replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
  .replace(/<self_check>[\s\S]*?<\/self_check>/g, '').replace(/<\/?final>/g, '').trim();
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const fileName = (title, ext) => `${String(title || 'Duet chat').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Duet chat'}.${ext}`;

function who(turn, e, localName) {
  const n = e.model === 'local' ? localName || NAMES.local : NAMES[e.model] || e.model;
  if (e.kind === 'final' && turn.mode === 'collaborate') return `Combined answer (written by ${n})`;
  if (e.kind === 'debate') return `${n}: ${e.label || 'debate'}`;
  return n;
}

/** Markdown for a chat. */
function chatToMarkdown(chat, { debate = false, localName } = {}) {
  const out = [`# ${chat.title}`, '', `_Exported from Duet on ${when(Date.now())}. Started ${when(chat.createdAt)}._`, ''];
  for (const turn of chat.turns || []) {
    out.push('---', '', `### You`, `_${when(turn.createdAt)}_`, '');
    if (turn.prompt) out.push(turn.prompt, '');
    if (turn.attachments?.length) out.push(`Attached: ${turn.attachments.map((a) => a.name).join(', ')}`, '');
    const entries = (turn.entries || []).filter((e) => e.text && (debate || e.kind !== 'debate'));
    for (const e of entries) {
      out.push(`### ${who(turn, e, localName)}`, '');
      out.push(strip(e.text), '');
      if (e.artifacts?.length) out.push(`_Made artifact${e.artifacts.length > 1 ? 's' : ''}: ${e.artifacts.map((a) => a.title).join(', ')}_`, '');
    }
    if (turn.status === 'stopped') out.push('_Stopped._', '');
  }
  return out.join('\n');
}

/** A printable page for a chat (light theme), with attached images embedded. */
function chatToHtml(chat, { debate = false, localName, attachmentPath } = {}) {
  const parts = [];
  for (const turn of chat.turns || []) {
    let imgs = '';
    for (const a of turn.attachments || []) {
      const p = attachmentPath?.(a.file);
      if (a.image && p && fs.existsSync(p) && fs.statSync(p).size < 6 * 2 ** 20) imgs += `<img src="data:${a.mime};base64,${fs.readFileSync(p).toString('base64')}" alt="${esc(a.name)}">`;
      else imgs += `<span class="file">${esc(a.name)}</span>`;
    }
    parts.push(`<section class="you"><h3>You <small>${esc(when(turn.createdAt))}</small></h3>${imgs ? `<div class="att">${imgs}</div>` : ''}${turn.prompt ? marked.parse(turn.prompt) : ''}</section>`);
    for (const e of (turn.entries || []).filter((x) => x.text && (debate || x.kind !== 'debate'))) {
      parts.push(`<section class="reply ${esc(e.model)}${e.kind === 'debate' ? ' debate' : ''}"><h3>${esc(who(turn, e, localName))}</h3>${marked.parse(strip(e.text))}` +
        `${e.artifacts?.length ? `<p class="note">Made artifact: ${esc(e.artifacts.map((a) => a.title).join(', '))}</p>` : ''}</section>`);
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(chat.title)}</title><style>
  body{font:11pt/1.55 "Segoe UI",system-ui,sans-serif;color:#1d2125;margin:0}
  h1{font-size:20pt;margin:0 0 2pt} .meta{color:#6b7480;font-size:9pt;margin-bottom:14pt}
  section{margin:0 0 12pt;padding:8pt 12pt;border-left:3pt solid #c9ced4;break-inside:auto}
  section.you{background:#f3f5f7;border-left-color:#8a96a3} section.claude{border-left-color:#be851c}
  section.gemini{border-left-color:#2a9fd0} section.local{border-left-color:#d9507f} section.debate{opacity:.85}
  h3{font-size:10pt;margin:0 0 4pt;color:#3b434c} h3 small{font-weight:400;color:#7a838d;margin-left:6pt}
  pre{background:#f1f3f5;padding:8pt;border-radius:4pt;white-space:pre-wrap;word-break:break-word;font-size:9pt}
  code{font-family:"Cascadia Mono",Consolas,monospace;font-size:9pt} table{border-collapse:collapse} td,th{border:1px solid #d5dae0;padding:3pt 6pt}
  .att img{max-width:60%;max-height:220pt;border-radius:4pt;margin:2pt 6pt 6pt 0} .att .file{display:inline-block;border:1px solid #c9ced4;border-radius:4pt;padding:2pt 6pt;margin:0 6pt 6pt 0;font-size:9pt}
  .note{color:#6b7480;font-size:9pt;font-style:italic} p:first-child{margin-top:0} p:last-child{margin-bottom:0}
  </style></head><body><h1>${esc(chat.title)}</h1><div class="meta">Exported from Duet on ${esc(when(Date.now()))}. Started ${esc(when(chat.createdAt))}.</div>${parts.join('\n')}</body></html>`;
}

/** Prints HTML to a PDF file with a hidden, script-free window. */
async function htmlToPdf(BrowserWindow, html, outFile) {
  const tmp = path.join(require('os').tmpdir(), `duet-export-${Date.now()}.html`);
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true } });
  try {
    await w.loadFile(tmp);
    const pdf = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'custom', top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } });
    fs.writeFileSync(outFile, pdf);
  } finally {
    w.destroy();
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { chatToMarkdown, chatToHtml, htmlToPdf, fileName };
