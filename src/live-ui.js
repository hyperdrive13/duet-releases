// Live UI: the head model changes Duet's window while it runs, without a rebuild.
//  - css patches: styles injected into the window (replace or remove them any time, instantly);
//  - js patches: scripts run in the window on every load (new buttons, panels, behaviour);
//  - eval: run a script once in the window and get its result back (inspect the DOM, try something out).
// Patches live in brain/ui (git-tracked with the brain, so every change has history) and are re-applied on every
// window load. Safety: a patch that throws is switched off; if the window crashes or freezes soon after patches ran,
// every js patch is switched off and the window reloads; Ctrl+Shift+Alt+U switches all patches off by hand; and the
// Matrix setting "Live UI patches" turns the whole thing off.
const fs = require('fs');
const path = require('path');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX = 200000;

class LiveUI {
  constructor({ dir, getWin, getSettings, onChange = () => {} }) {
    Object.assign(this, { dir, getWin, getSettings, onChange });
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'patches.json');
    this.patches = {};
    // Damaged: kept aside as patches.json.corrupt-<time>, so the next save cannot overwrite it.
    this.patches = require('./jsonstore').loadJson(this.file, {});
    if (!(this.patches && typeof this.patches === 'object' && !Array.isArray(this.patches))) { if (fs.existsSync(this.file)) require('./jsonstore').keepDamaged(this.file, 'not a patches object'); this.patches = {}; }
    this.cssKeys = new Map(); // name -> key from insertCSS (this window load)
    this.lastApply = 0;
  }
  on() { return this.getSettings()?.liveUi !== false; }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.patches, null, 1), 'utf8'); } catch { /* next time */ } this.onChange(); }
  src(name, kind) { return path.join(this.dir, `${name}.${kind}`); }
  read(name) { const p = this.patches[name]; try { return p ? fs.readFileSync(this.src(name, p.kind), 'utf8') : ''; } catch { return ''; } }
  wc() { const w = this.getWin(); return w && !w.isDestroyed() ? w.webContents : null; }

  /** Runs code in the window; returns { ok, value } or { ok: false, error }. */
  async exec(code, timeoutMs = 15000) {
    const wc = this.wc();
    if (!wc) return { ok: false, error: 'The Duet window is not open.' };
    const wrapped = `(async () => { try { const __r = await (async () => { ${code}\n })(); ` +
      `let __v; try { __v = JSON.parse(JSON.stringify(__r === undefined ? null : __r)); } catch { __v = String(__r); } return { ok: true, value: __v }; } ` +
      `catch (e) { return { ok: false, error: String((e && e.stack) || e).slice(0, 2000) }; } })()`;
    try {
      return await Promise.race([wc.executeJavaScript(wrapped, true), new Promise((r) => setTimeout(() => r({ ok: false, error: `No result within ${timeoutMs / 1000} s (the script may still be running).` }), timeoutMs))]);
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  /** A style patch is a <style data-duet-patch> at the end of <head>: it wins ties with Duet's own rules (as the last
   *  stylesheet) and the model can see it in the page. Removing or switching it off removes the element. */
  async applyCss(name) {
    if (!this.wc()) return;
    const p = this.patches[name];
    const css = p && p.kind === 'css' && p.on && this.on() ? this.read(name) : null;
    const r = await this.exec(`const id = ${JSON.stringify('duet-patch-' + name)};
      let el = document.getElementById(id);
      if (${JSON.stringify(css)} === null) { el?.remove(); return 0; }
      if (!el) { el = document.createElement('style'); el.id = id; el.dataset.duetPatch = ${JSON.stringify(name)}; }
      el.textContent = ${JSON.stringify(css)};
      document.head.appendChild(el); // (re)placed last
      return 1;`);
    if (!r.ok) throw new Error(r.error);
  }

  /** Every patch that is on, after each window load. */
  async applyAll() {
    this.cssKeys.clear();
    if (!this.on()) return;
    this.lastApply = Date.now();
    for (const [name, p] of Object.entries(this.patches)) {
      if (!p.on) continue;
      if (p.kind === 'css') { try { await this.applyCss(name); } catch { /* window gone */ } continue; }
      const r = await this.exec(this.read(name));
      if (!r.ok) { p.on = false; p.failed = r.error; p.failedAt = Date.now(); this.save(); }
    }
  }

  /** The window crashed or froze shortly after js patches ran: switch them off and reload. */
  onWindowTrouble(reason) {
    if (Date.now() - this.lastApply > 60000) return false;
    const js = Object.entries(this.patches).filter(([, p]) => p.kind === 'js' && p.on);
    if (!js.length) return false;
    for (const [, p] of js) { p.on = false; p.failed = `switched off: the window ${reason} right after it ran`; p.failedAt = Date.now(); }
    this.save();
    return true;
  }

  allOff() { for (const p of Object.values(this.patches)) p.on = false; this.save(); }

  list() {
    return Object.entries(this.patches).map(([name, p]) => ({ name, ...p, size: this.read(name).length }));
  }

  async set(name, on) {
    const p = this.patches[name];
    if (!p) throw new Error(`No patch ${name}.`);
    p.on = !!on;
    if (on) { delete p.failed; delete p.failedAt; }
    this.save();
    if (p.kind === 'css') await this.applyCss(name);
    else if (on) { const r = await this.exec(this.read(name)); if (!r.ok) { p.on = false; p.failed = r.error; this.save(); return r; } }
    return { ok: true, reloadNeeded: p.kind === 'js' && !on };
  }

  async remove(name) {
    const p = this.patches[name];
    if (!p) throw new Error(`No patch ${name}.`);
    if (p.kind === 'css') { p.on = false; await this.applyCss(name); }
    delete this.patches[name];
    try { fs.rmSync(this.src(name, p.kind), { force: true }); } catch { /* gone */ }
    this.save();
    return { reloadNeeded: p.kind === 'js' };
  }

  reload() { const wc = this.wc(); if (wc) wc.reload(); }

  // ---- the model's tool ----
  async run(a = {}, by = 'local') {
    const action = a.action || 'list';
    const nameOk = (n) => { if (!NAME_RE.test(String(n || ''))) throw new Error('name: lowercase letters, digits and dashes, e.g. "compact-sidebar".'); return n; };
    try {
      if (action === 'list') {
        const l = this.list();
        return { output: `${this.on() ? '' : 'Live UI patches are switched OFF in Matrix (liveUi); turn them on there.\n'}${l.length ? l.map((p) => `${p.name} [${p.kind}] ${p.on ? 'on' : 'off'}${p.failed ? ` — failed: ${String(p.failed).slice(0, 200)}` : ''} (${p.size} chars) — ${p.note || ''}`).join('\n') : 'No patches yet.'}` };
      }
      if (action === 'read') return { output: this.read(nameOk(a.name)) || `No patch ${a.name}.` };
      if (action === 'eval') {
        const r = await this.exec(String(a.code || ''), Math.min(60, Number(a.timeout_sec) || 15) * 1000);
        const v = r.ok ? JSON.stringify(r.value, null, 1) : r.error;
        return { output: (r.ok ? '' : 'Error: ') + String(v ?? 'null').slice(0, 12000), exitCode: r.ok ? 0 : 1 };
      }
      if (action === 'css' || action === 'js') {
        const name = nameOk(a.name);
        const code = String(a.code || '');
        if (!code.trim()) throw new Error('code is empty.');
        if (code.length > MAX) throw new Error(`code is over ${MAX} characters.`);
        const prev = this.patches[name];
        if (prev && prev.kind !== action) throw new Error(`${name} is a ${prev.kind} patch; pick another name.`);
        fs.writeFileSync(this.src(name, action), code, 'utf8');
        this.patches[name] = { kind: action, on: true, by, at: Date.now(), note: String(a.note || prev?.note || '').slice(0, 200) };
        this.save();
        if (!this.on()) return { output: `Saved ${name}, but live UI patches are switched off in Matrix, so it isn't shown.` };
        if (action === 'css') { await this.applyCss(name); return { output: `Style ${name} is live${prev ? ' (replaced the old version)' : ''}. Check it with duet_ui eval (e.g. getComputedStyle) if needed.` }; }
        const r = await this.exec(code);
        if (!r.ok) { this.patches[name].on = false; this.patches[name].failed = r.error; this.save(); return { output: `Script ${name} threw, so it is saved but switched off:\n${r.error}`, exitCode: 1 }; }
        return { output: `Script ${name} ran and runs on every window load from now on.${prev ? ' The old version already ran in this window: its effects stay until the window reloads (duet_ui reload), so write patches that clean up after themselves (remove their old element by id first).' : ''}${r.value != null ? `\nReturned: ${JSON.stringify(r.value).slice(0, 2000)}` : ''}` };
      }
      if (action === 'enable' || action === 'disable') {
        const r = await this.set(nameOk(a.name), action === 'enable');
        if (r.ok === false) return { output: `It threw, so it stays off:\n${r.error}`, exitCode: 1 };
        return { output: `${a.name} is ${action}d.${r.reloadNeeded ? ' A script\'s effects stay until the window reloads: use duet_ui reload.' : ''}` };
      }
      if (action === 'remove') {
        const r = await this.remove(nameOk(a.name));
        return { output: `${a.name} removed.${r.reloadNeeded ? ' Its effects stay until the window reloads: use duet_ui reload.' : ''}` };
      }
      if (action === 'reload') { this.pendingReload = true; return { output: 'The window reloads when this answer finishes (the chat and your reply are kept).' }; }
      return { output: `Unknown action ${action}.`, exitCode: 1 };
    } catch (e) { return { output: e.message, exitCode: 1 }; }
  }
}

const TOOL_DEF = {
  name: 'duet_ui',
  description: 'Change Duet\'s own window live, without a rebuild. css: add or replace a named style patch (instant). js: add or replace a named script that runs in the window now and on every load (new buttons, panels, behaviour; the page has `api` for Duet and the DOM; make it idempotent: remove your old element by id first). ' +
    'eval: run a script once in the window and get its JSON result (inspect elements, test). list / read / enable / disable / remove patches; reload: reload the window after this answer. ' +
    'Patches are kept in brain/ui with history. For a permanent change to Duet\'s source use duet_self_update instead.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'read', 'css', 'js', 'eval', 'enable', 'disable', 'remove', 'reload'] },
      name: { type: 'string', description: 'Patch name: lowercase, digits, dashes (css, js, read, enable, disable, remove)' },
      code: { type: 'string', description: 'css: the stylesheet; js / eval: the script body (may use await; return a value to see it)' },
      note: { type: 'string', description: 'What the patch is for (shown in the list)' },
      timeout_sec: { type: 'number', description: 'eval: seconds to wait for the result (default 15, max 60)' },
    },
    required: ['action'],
  },
};

module.exports = { LiveUI, TOOL_DEF };
