'use strict';
/**
 * The Toolbox: every tool the local model can use, in one place.
 *
 *   const box = new Toolbox();
 *   box.add({ id, defs(scope, ctx) => [def], run(name, args, ctx) => {output, exitCode} });
 *   const set = box.for('head' | 'agent' | 'quiet', ctx);
 *   set.defs                    the tool definitions the model is told about
 *   await set.run(name, args)   routed to the provider that declared it
 *
 * Scopes: head = the model answering you (everything); agent = a sub-agent it started (everything except starting
 * more agents); quiet = background asks (the head's list, sent with tool_choice none, so the engine's cached prompt
 * prefix is the same as a chat's and the model never writes a call to a tool nobody declared).
 *
 * A provider's run() gets the call's context ({ id, workspace, signal, onOutput, entry, ... }) merged over the set's.
 * Errors thrown by a provider come back as a failed tool result, so one broken tool never ends an answer.
 *
 * Two hooks (the tool galaxy uses both):
 *   box.lens = (defs, scope, ctx, owner) => declared   which tools are declared to the model; set.all keeps every
 *       tool, and set.run routes any of them, declared or not
 *   box.observe(fn)   fn({ name, scope, ok, ms, args, output }) after every call
 *   box.guard = (name, args, ctx) => { allow, reason }   checked before every call (governance); a refused call
 *       never reaches its provider
 */
const { validate } = require('./contracts');

class Toolbox {
  constructor() { this.providers = []; this.observers = []; this.lens = null; this.guard = null; }
  /**
   * Chains another guard after the current one (the first refusal or replay wins). A guard that crashes is skipped
   * (the call goes on), unless it is essential (a safety check): then the call is refused.
   */
  addGuard(fn, { essential = false } = {}) {
    const raw = fn;
    fn = (n, a, c) => { try { return raw(n, a, c); } catch (e) { console.error('tool guard failed:', e.message); return essential ? { allow: false, reason: `a safety check failed (${e.message}), so the call was not run` } : { allow: true }; } };
    const prev = this.guard;
    this.guard = prev ? (n, a, c) => { const g = prev(n, a, c); return g && (!g.allow || g.replay) ? g : fn(n, a, c); } : fn;
    return this;
  }
  observe(fn) { this.observers.push(fn); return this; }

  /** Adds (or replaces, by id) a provider. */
  add(p) {
    if (!p || !p.id || typeof p.defs !== 'function' || typeof p.run !== 'function') throw new Error('A tool provider needs id, defs() and run().');
    this.providers = this.providers.filter((x) => x.id !== p.id).concat(p);
    return this;
  }
  remove(id) { this.providers = this.providers.filter((x) => x.id !== id); return this; }

  /** The tools for one scope: their definitions and a router. The first provider to declare a name wins. */
  for(scope = 'head', ctx = {}) {
    const owner = new Map();
    const defs = [];
    for (const p of this.providers) {
      let list = [];
      try { list = p.defs(scope, ctx) || []; } catch (e) { console.error(`tools ${p.id}:`, e.message); }
      for (const d of list) {
        if (!d?.name || owner.has(d.name)) continue;
        // A worker's own tool list (ctx.allow) narrows every provider; ctx.alsoAllow adds read-only helpers (memory search, mailbox).
        if (Array.isArray(ctx.allow) && !ctx.allow.includes(d.name) && !(ctx.alsoAllow || []).includes(d.name)) continue;
        owner.set(d.name, p);
        defs.push(d);
      }
    }
    let shown = defs;
    if (this.lens) { try { shown = this.lens(defs, scope, ctx, owner) || defs; } catch (e) { console.error('tools lens:', e.message); } }
    const set = {
      scope, defs: shown, all: defs,
      names: () => shown.map((d) => d.name),
      has: (name) => owner.has(name),
      ownerOf: (name) => owner.get(name)?.id || null,
      run: async (name, args, call = {}) => {
        const p = owner.get(name);
        if (!p) return { output: `Tool ${name} is not available here. Available: ${shown.map((d) => d.name).join(', ')}.`, exitCode: -1 };
        // Arguments are checked against the tool's schema by Duet, never trusted from the model as written.
        const v = validate(defs.find((d) => d.name === name)?.parameters, args);
        if (!v.ok) return { output: `Invalid arguments for ${name}: ${v.errors.join('; ')}.`, exitCode: -1, invalid: true };
        args = v.args;
        if (this.guard) {
          const g = this.guard(name, args || {}, { ...ctx, ...call, scope, provider: p.id });
          if (g?.replay) return { ...g.replay, replayed: true };
          if (g?.ask) {
            // The mode says an owner decides: ask in the chat, or refuse when nobody is there to ask.
            const approve = call.approve || ctx.approve;
            let yes = false;
            if (approve) { try { yes = !!(await approve({ id: call.id || `${Date.now().toString(36)}`, name, args: { ...args, why: g.ask.reason } })); } catch { yes = false; } }
            try { g.answer?.(yes, ctx.actor || 'owner'); } catch { /* audit only */ }
            if (!yes) return { output: approve ? `Not run: an owner declined it (${g.ask.reason}).` : `Blocked: ${g.reason}. Nobody was asked (no one to approve here).`, exitCode: -1, blocked: true, declined: !!approve };
          } else if (g && !g.allow) return { output: `Blocked: ${g.reason}.`, exitCode: -1, blocked: true };
        }
        const t0 = Date.now();
        let r;
        try {
          r = await p.run(name, args || {}, { ...ctx, ...call, scope, tools: set });
          r = r && typeof r === 'object' ? r : { output: String(r ?? '') };
        } catch (e) {
          if (call.signal?.aborted || ctx.signal?.aborted) throw e;
          r = { output: `${name} failed: ${e.message}`, exitCode: -1 };
        }
        const ok = !(typeof r.exitCode === 'number' && r.exitCode !== 0);
        for (const fn of this.observers) { try { fn({ name, scope, ok, ms: Date.now() - t0, args, output: r.output, exitCode: r.exitCode, ctx: { ...ctx, ...call }, provider: p.id }); } catch { /* observer */ } }
        return r;
      },
    };
    return set;
  }
}

module.exports = { Toolbox };
