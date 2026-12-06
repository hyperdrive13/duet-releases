// Artifacts: interactive pages (checklists, trackers, calculators, tables, diagrams) that a model makes in a reply.
// A model writes a ```duet-artifact block of HTML; Duet saves it under userData/artifacts/<id>/ with every version,
// and shows it in the Artifacts panel in a sandboxed frame served from duet-artifact://<id>/v<N>.
// Each artifact keeps its own saved data (ticked boxes, typed values, anything it stores with duet.state),
// shared across versions, so an updated checklist keeps what you already ticked.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEME = 'duet-artifact';
const MAX_STATE = 2 * 2 ** 20; // 2 MB of saved data per artifact
// A block starts with ```duet-artifact title="..." [id="..."] and ends at a ``` on its own line.
const BLOCK_RE = /(^|\n)[ \t]*```duet-artifact([^\n]*)\n([\s\S]*?)\n[ \t]*```[ \t]*(?=\n|$)/g;

const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
function attrs(info) {
  const out = {};
  for (const m of String(info).matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
  if (!out.title) { const bare = String(info).replace(/(\w+)\s*=\s*("[^"]*"|'[^']*'|\S+)/g, '').trim(); if (bare) out.title = bare; }
  return out;
}

/** Pulls artifact blocks out of a reply. Returns { clean, items: [{ id, title, html }] }. */
function extractArtifacts(text) {
  const items = [];
  const clean = String(text || '').replace(BLOCK_RE, (_m, lead, info, body) => {
    const a = attrs(info);
    const title = (a.title || 'Untitled').slice(0, 120);
    items.push({ id: slugify(a.id || title) || 'artifact', title, html: body });
    return lead;
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, items };
}

/** Wraps non-HTML content (plain text / markdown) so it still shows. */
function asHtml(body) {
  if (/<(html|body|div|table|ul|ol|form|input|svg|canvas|script|style|section|main|h[1-6]|p)\b/i.test(body)) return body;
  const esc = body.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<pre style="white-space:pre-wrap;font:14px/1.6 var(--font)">${esc}</pre>`;
}

class Artifacts {
  constructor(userDataDir) {
    this.dir = path.join(userDataDir, 'artifacts');
    fs.mkdirSync(this.dir, { recursive: true });
  }
  folder(id) {
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error('bad artifact id');
    return path.join(this.dir, id);
  }
  meta(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.folder(id), 'meta.json'), 'utf8')); } catch { return null; }
  }
  writeMeta(m) { fs.writeFileSync(path.join(this.folder(m.id), 'meta.json'), JSON.stringify(m, null, 2)); }

  list() {
    const out = [];
    for (const d of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const m = this.meta(d.name);
      if (m) out.push({ ...m, version: m.versions.length, hasData: fs.existsSync(path.join(this.dir, d.name, 'state.json')) });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Saves a new artifact, or a new version when the id already exists (from the same chat or any other). */
  save({ id, title, html, model, chatId }) {
    id = slugify(id || title) || 'artifact';
    let m = this.meta(id);
    const now = Date.now();
    if (!m) {
      fs.mkdirSync(this.folder(id), { recursive: true });
      m = { id, title, createdAt: now, updatedAt: now, model, chatId, versions: [] };
    }
    const v = m.versions.length + 1;
    fs.writeFileSync(path.join(this.folder(id), `v${v}.html`), html);
    m.versions.push({ v, at: now, model, chatId, hash: crypto.createHash('sha1').update(html).digest('hex').slice(0, 10) });
    m.title = title || m.title;
    m.updatedAt = now;
    this.writeMeta(m);
    return { id, title: m.title, version: v, isNew: v === 1, model };
  }

  /** Saves the artifacts in a reply and returns the reply without their code. */
  fromReply(text, { model, chatId }) {
    const { clean, items } = extractArtifacts(text);
    const saved = items.map((it) => this.save({ ...it, model, chatId }));
    return { clean, saved };
  }

  html(id, v) {
    const m = this.meta(id);
    if (!m) return null;
    const n = Math.min(Math.max(1, Number(v) || m.versions.length), m.versions.length);
    try { return { meta: m, v: n, html: fs.readFileSync(path.join(this.folder(id), `v${n}.html`), 'utf8') }; } catch { return null; }
  }
  getState(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.folder(id), 'state.json'), 'utf8')); } catch { return {}; }
  }
  setState(id, st) {
    if (!this.meta(id)) return false;
    const json = JSON.stringify(st ?? {});
    if (json.length > MAX_STATE) throw new Error('Artifact data is over 2 MB');
    fs.writeFileSync(path.join(this.folder(id), 'state.json'), json);
    return true;
  }
  clearState(id) { try { fs.rmSync(path.join(this.folder(id), 'state.json')); } catch { /* none */ } }
  remove(id) { fs.rmSync(this.folder(id), { recursive: true, force: true }); }

  /** The page served to the frame: Duet's palette, the duet.* bridge, then the model's HTML. */
  page(id, v) {
    const a = this.html(id, v);
    if (!a) return null;
    const boot = `<meta charset="utf-8"><meta name="color-scheme" content="dark">` +
      `<style>${BASE_CSS}</style><script>${BRIDGE.replace('__ID__', JSON.stringify(id)).replace('__STATE__', JSON.stringify(this.getState(id)).replace(/</g, '\\u003c'))}</script>`;
    let html = asHtml(a.html);
    if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (h) => h + boot);
    else if (/<html[^>]*>/i.test(html)) html = html.replace(/<html[^>]*>/i, (h) => h + '<head>' + boot + '</head>');
    else html = `<!doctype html><html><head>${boot}</head><body>${html}</body></html>`;
    return html;
  }
}

// Low-specificity defaults so a bare page already looks at home in Duet; the model's own CSS wins.
const BASE_CSS = `:where(:root){--bg:#1a1d21;--surface:#22262b;--surface-2:#2c3137;--border:rgba(170,190,210,.16);--text:#e8ebee;--text-2:#b0b9c3;--muted:#78828d;
--accent:#55c3ec;--claude:#e5a640;--gemini:#55c3ec;--local:#f07ba3;--ok:#6fbf8a;--danger:#e2686b;
--font:"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;--ui:"Bahnschrift","Segoe UI",sans-serif;color-scheme:dark}
:where(html){background:var(--bg);color:var(--text);font:15px/1.55 var(--font)}:where(body){margin:0;padding:20px}
:where(input,button,select,textarea){font:inherit;color:inherit}:where(a){color:var(--accent)}
:where(input[type=checkbox],input[type=radio]){accent-color:var(--accent);width:16px;height:16px}`;

// Runs inside the artifact before its own scripts. duet.state persists across reloads and new versions;
// plain form controls (checkboxes, text fields, selects) are also saved automatically.
const BRIDGE = `(() => {
  const id = __ID__; let st = __STATE__ || {}; let timer = null; let usedApi = false;
  const post = (m) => parent.postMessage(Object.assign({ __duet: 1, id }, m), '*');
  const flush = () => { clearTimeout(timer); timer = setTimeout(() => post({ type: 'state', state: st }), 150); };
  const listeners = [];
  const clone = (v) => v === undefined ? v : JSON.parse(JSON.stringify(v));
  window.duet = {
    state: {
      get(key) { usedApi = true; return key == null ? clone(st.data || {}) : clone((st.data || {})[key]); },
      set(key, value) { usedApi = true; st.data = st.data || {}; if (key && typeof key === 'object') Object.assign(st.data, clone(key)); else st.data[key] = clone(value); flush(); listeners.forEach((f) => f(clone(st.data))); },
      remove(key) { if (st.data) { delete st.data[key]; flush(); } },
      clear() { st.data = {}; flush(); },
      onChange(fn) { listeners.push(fn); },
    },
    /** Puts text in Duet's message box (you press Enter to send it). */
    send(text) { post({ type: 'send', text: String(text).slice(0, 20000) }); },
  };
  // Automatic saving of form controls, keyed by id/name or position.
  const keyOf = (el, i) => el.id ? '#' + el.id : (el.name ? el.name + '@' + i : el.tagName + ':' + i);
  const fields = () => [...document.querySelectorAll('input, select, textarea')].filter((el) => !/^(password|file|submit|button|reset|hidden)$/i.test(el.type || ''));
  // Pages that keep their own data with duet.state (dynamic lists) skip the automatic form saving.
  function saveForms() { if (usedApi) return; const f = {}; fields().forEach((el, i) => { f[keyOf(el, i)] = /^(checkbox|radio)$/i.test(el.type) ? el.checked : el.value; }); st.forms = f; flush(); }
  function restoreForms() {
    const f = st.forms; if (!f || usedApi) return;
    fields().forEach((el, i) => {
      const k = keyOf(el, i); if (!(k in f)) return;
      const isCheck = /^(checkbox|radio)$/i.test(el.type);
      if (isCheck ? el.checked === f[k] : el.value === f[k]) return;
      if (isCheck) el.checked = f[k]; else el.value = f[k];
      el.dispatchEvent(new Event(isCheck ? 'change' : 'input', { bubbles: true }));
    });
  }
  // Web links open in the browser (Duet hands window.open to the system browser); the frame never leaves the artifact.
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (a && /^https?:/i.test(a.href)) { e.preventDefault(); window.open(a.href, '_blank'); }
  }, true);
  document.addEventListener('input', saveForms, true);
  document.addEventListener('change', saveForms, true);
  const init = () => { restoreForms(); setTimeout(restoreForms, 60); setTimeout(restoreForms, 400); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.addEventListener('message', (e) => { if (e.source === parent && e.data && e.data.__duetReset) { st = {}; location.reload(); } });
})();`;

// Frame CSP: inline code and a few well-known CDNs for libraries; no requests to other sites.
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
  'font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com',
  'img-src data: blob: https:',
  'media-src data: blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** How a model makes artifacts; part of every model's context (CLAUDE.md, GEMINI.md, the local system prompt). */
const ARTIFACT_GUIDE = `## Interactive artifacts

When the user wants something to use rather than only read (a checklist, tracker, planner, calculator, form, quiz,
a table to sort or filter, a chart, a diagram or a small tool), make it an artifact: a self-contained HTML page that
Duet shows in its Artifacts panel, where the user can click, tick and type. Write it in your reply as:

\`\`\`duet-artifact title="Packing list" id="packing-list"
<!doctype html>
<html><head><style>...</style></head><body>...<script>...</script></body></html>
\`\`\`

- One block per artifact. Duet takes the code out of your reply and shows a card that opens it, so in prose just say
  briefly what you made. Don't create it with file tools or another artifact feature; this block is the only way it reaches Duet.
- To change an artifact, write a complete new version with the same id. The user's saved data carries over.
- Keep everything inline. Network requests are blocked; libraries may load from cdn.jsdelivr.net, cdnjs.cloudflare.com or unpkg.com.
- Use real form controls (<input type="checkbox">, text inputs, selects) for things the user ticks or fills in;
  they are accessible and work with keyboards.
- Saving: checkboxes, text fields and selects written in the HTML are saved automatically. When items are created by
  script (for example the user can add tasks), keep the data with duet.state.get(key) and duet.state.set(key, value)
  (JSON values, kept across reloads and new versions) and render from it. localStorage is not available.
- duet.send(text) puts text in Duet's message box, for buttons like "Ask about this".
- Dark theme: the CSS variables --bg, --surface, --surface-2, --border, --text, --text-2, --muted, --accent, --ok,
  --danger and --font are predefined; use them so the artifact matches Duet.
- Only make an artifact when interaction or a visual helps; answer ordinary questions in prose.
- In a debate, only the combined final answer's artifacts are saved; a draft may include one for the others to critique.
`;

// The head model's artifact tool: make, update, read and open artifacts directly (no need to put the page in the reply),
// including from an HTML file it built on disk.
const TOOL_DEF = {
  name: 'artifact',
  description: 'Duet\'s artifact panel (interactive HTML pages shown beside the chat). save: create or update an artifact (same id = new version) from html or from an .html file you built (path); ' +
    'it opens in the panel. list: every artifact with its versions. read: an artifact\'s HTML (latest or version v). open: show one in the panel. Pages can use duet.state (kept data) and duet.send(text).',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'read', 'save', 'open'] },
      id: { type: 'string', description: 'Artifact id: lowercase, digits, dashes (save, read, open)' },
      title: { type: 'string', description: 'save: title shown in the panel' },
      html: { type: 'string', description: 'save: the complete HTML page' },
      path: { type: 'string', description: 'save: instead of html, an .html file on disk to use' },
      v: { type: 'number', description: 'read / open: a version number (default: latest)' },
    },
    required: ['action'],
  },
};

function runTool(artifacts, a = {}, { model = 'local', chatId = null, emit = () => {}, cwd = null } = {}) {
  try {
    const action = a.action || 'list';
    if (action === 'list') {
      const l = artifacts.list();
      return { output: l.length ? l.map((x) => `${x.id} — ${x.title || ''} (v${x.version}, ${new Date(x.updatedAt).toISOString().slice(0, 16)}${x.hasData ? ', has saved data' : ''})`).join('\n') : 'No artifacts yet.' };
    }
    if (action === 'read') {
      const r = artifacts.html(String(a.id || ''), a.v);
      return r ? { output: `${r.meta.title} v${r.v} of ${r.meta.versions.length}\n\n${r.html.slice(0, 60000)}` } : { output: `No artifact ${a.id}.`, exitCode: 1 };
    }
    if (action === 'open') {
      const m = artifacts.meta(String(a.id || ''));
      if (!m) return { output: `No artifact ${a.id}.`, exitCode: 1 };
      emit({ type: 'artifacts-changed', saved: [{ id: m.id, version: Math.min(Number(a.v) || m.versions.length, m.versions.length) }], chatId });
      return { output: `Opened ${m.id} in the panel.` };
    }
    if (action === 'save') {
      let html = a.html;
      if (!html && a.path) html = fs.readFileSync(path.resolve(cwd || process.cwd(), String(a.path)), 'utf8');
      html = String(html || '');
      if (!html.trim()) return { output: 'Give html or path.', exitCode: 1 };
      if (html.length > 5e6) return { output: 'The page is over 5 MB.', exitCode: 1 };
      const r = artifacts.save({ id: a.id, title: a.title || a.id || 'Artifact', html, model, chatId });
      emit({ type: 'artifacts-changed', saved: [r], chatId });
      return { output: `${r.isNew ? 'Created' : 'Updated'} artifact ${r.id} (v${r.version}); it is open in the panel.` };
    }
    return { output: `Unknown action ${action}.`, exitCode: 1 };
  } catch (e) { return { output: e.message, exitCode: 1 }; }
}

module.exports = { Artifacts, extractArtifacts, SCHEME, CSP, slugify, ARTIFACT_GUIDE, TOOL_DEF, runTool };
