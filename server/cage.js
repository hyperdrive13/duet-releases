/* The cage: runs a registry tool (registry.js), a pure function run(input) -> output, for its tests and for every use.
   Three walls, so that one with a hole is not the end of it:
     1. its own Node process with every permission off (exam-grade.js sandbox: no files, no other programs; Node 25 and
        newer also refuse the network),
     2. in that process everything that could open a connection or load a module is taken away before the code is read
        (Node before 25 does not know a network permission),
     3. the code sees an empty JavaScript context: no require, process, fetch or timers, no object of the outside to
        climb out on, and no eval. Input and output cross as JSON text.
   Every call gets a fresh context, so a tool cannot keep anything from one call to the next. */
import { sandbox } from './exam-grade.js';

const PROGRAM = `
const vm = require('node:vm'), write = process.stdout.write.bind(process.stdout), exit = process.exit.bind(process), read = process.stdin;
process.on('unhandledRejection', () => {});
const no = () => { throw new Error('not available in a registry tool'); };
const net = require('node:net'), dgram = require('node:dgram'), M = require('node:module');
net.Socket.prototype.connect = net.connect = net.createConnection = net.Server.prototype.listen = no;
dgram.Socket.prototype.send = dgram.Socket.prototype.bind = dgram.Socket.prototype.connect = no;
for (const m of ['node:dns', 'node:http', 'node:https', 'node:http2', 'node:tls']) { const x = require(m); for (const k of Object.keys(x)) if (typeof x[k] === 'function') { try { x[k] = no; } catch { /* getter */ } } }
M._load = M.prototype.require = M.createRequire = no; process.binding = process._linkedBinding = process.dlopen = process.getBuiltinModule = no;
const run = vm.runInContext, make = vm.createContext, bare = vm.constants && vm.constants.DONT_CONTEXTIFY;
let b = ''; read.setEncoding('utf8'); read.on('data', (d) => { b += d; }); read.on('end', () => {
  const { code, inputs, ms } = JSON.parse(b);
  for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(Object.getPrototypeOf(f), 'constructor', { value: no });
  for (const k of ['require', 'module', 'exports', 'process', 'fetch', 'WebSocket', 'EventSource', 'Request', 'Response', 'BroadcastChannel', 'MessageChannel', 'WebAssembly', 'eval', 'Function', 'Buffer', 'navigator']) { try { delete globalThis[k]; } catch { /* fixed */ } }
  for (const i of inputs) {
    let r = '';
    try {
      const c = make(bare || Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
      run('var __run = (function () {\\n' + code + '\\n;return run; })();', c, { timeout: ms, filename: 'tool.js' });
      run('var __out = ""; (async () => { try { const r = await __run(JSON.parse(' + JSON.stringify(JSON.stringify(i)) + ')); __out = JSON.stringify({ ok: true, out: r === undefined ? null : r }); } catch (e) { __out = JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 400) }); } })(); 0', c, { timeout: ms });
      r = run('typeof __out === "string" ? __out : ""', c, { timeout: ms });
    } catch (e) { let m = ''; try { m = String(e.message); } catch { /* theirs */ } r = JSON.stringify({ ok: false, error: m.slice(0, 400) || 'the code failed' }); }
    if (typeof r !== 'string' || !r) r = '{"ok":false,"error":"no answer (does it wait for something that never comes?)"}';
    if (r.length > 200000) r = '{"ok":false,"error":"the answer is longer than 200,000 characters"}';
    write(r + '\\n');
  }
  write('', () => exit(0));
});`;

/* One result per input: { ok, out } or { ok: false, error }. */
export async function runCage(code, inputs, { ms = 2000 } = {}) {
  const { out } = await sandbox(PROGRAM, JSON.stringify({ code: String(code), inputs, ms }), 5000 + Math.min(60_000, inputs.length * ms * 3));
  const rows = out.split('\n').filter(Boolean);
  return inputs.map((_, i) => {
    try { const r = JSON.parse(rows[i]); return r.ok ? { ok: true, out: r.out } : { ok: false, error: String(r.error || 'failed') }; }
    catch { return { ok: false, error: 'stopped: took too long or used too much memory' }; }
  });
}
