// Matrix: the settings you set in the Matrix panel are what the engine and every request actually use, and
// "Back to default" restores Duet's real default. Run: node test/matrixtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Store } = require(S + 'store.js');
const { LlamaCpp } = require(S + 'llamacpp.js');
const { PolyStrata } = require(S + 'polystrata.js');
const { applyRoleProfile } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-'));
const after = (a, flag) => { const i = a.indexOf(flag); return i < 0 ? undefined : a[i + 1]; };

(async () => {
  // A matrix like a creator's: engine sizes, sampling per role, a server option.
  const matrix = {
    localCtx: 65536, localBatch: 2048, localUbatch: 1024, localThreads: 0, localMlock: false, localFlashAttn: 'on', localKvType: 'f16', llamaSlots: 2,
    polystrataThreads: 8, polystrataPromptBatch: 1024,
    llamaRequest: { head: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 }, background: { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 } },
  };

  // ---- the Matrix saves and survives a restart ----
  const dir = tmp();
  let st = new Store(dir);
  st.saveSettings(matrix);
  st = new Store(dir);
  ok(Object.entries(matrix).every(([k, v]) => JSON.stringify(st.settings[k]) === JSON.stringify(v)), 'every Matrix value is saved and loaded again after a restart');

  // ---- Back to default (the Matrix sends null) ----
  const fresh = new Store(tmp());
  st.saveSettings({ localBatch: null, localMlock: null, helperModel: 'x.gguf' });
  st.saveSettings({ helperModel: null, cognitionCycle: null, notASetting: null });
  ok(st.settings.localBatch === fresh.settings.localBatch && st.settings.localMlock === fresh.settings.localMlock, 'reset batch size and RAM lock get the default for this PC, not a fixed 8192 / on');
  ok(st.settings.helperModel === fresh.settings.helperModel && st.settings.helperModel !== '', 'reset helper model restores the default helper (it used to blank it, which switched the CPU helper off)');
  ok(st.settings.cognitionCycle === fresh.settings.cognitionCycle && !('notASetting' in st.settings), 'reset of other settings restores their default; an unknown key is removed');
  ok(new Store(dir).settings.helperModel === fresh.settings.helperModel, 'the reset is saved');
  st.saveSettings({ chatFolders: [{ id: 'a' }] }); st.saveSettings({ chatFolders: null });
  st.defaults.chatFolders.push('changed');
  ok(Array.isArray(st.settings.chatFolders) && st.settings.chatFolders.length === 0, 'a restored list is a copy of the default, not the default itself');

  // ---- llama.cpp gets the matrix as server arguments ----
  const ll = new LlamaCpp({ dir: tmp(), getSettings: () => ({ ...matrix, localGpuLayers: 'auto', localCpuMoe: 'auto' }) });
  ll.flags = async () => ({ kvUnified: true, jinja: true, mlock: true });
  let a = await ll.args({ path: 'm.gguf' }, 8080);
  ok(after(a, '-c') === '65536' && after(a, '-b') === '2048' && after(a, '-ub') === '1024' && after(a, '-np') === '2', 'context, batch, micro-batch and slots reach llama-server');
  ok(after(a, '-fa') === 'on' && !a.includes('--mlock') && !a.includes('-t'), 'flash attention on, RAM lock off, threads 0 = llama.cpp decides');
  for (const kv of ['q8_0', 'q4_0', 'bf16']) {
    const l2 = new LlamaCpp({ dir: tmp(), getSettings: () => ({ ...matrix, localKvType: kv }) });
    l2.flags = async () => ({ kvUnified: true });
    a = await l2.args({ path: 'm.gguf' }, 8080);
    ok(after(a, '-ctk') === kv && after(a, '-ctv') === kv, `KV cache type ${kv} reaches llama-server`);
  }

  // ---- PolyStrata gets the matrix in its engine config ----
  const pd = tmp(); fs.mkdirSync(path.join(pd, 'terminal'));
  const cfg = path.join(pd, 'terminal', 'strata-test.json');
  fs.writeFileSync(cfg, JSON.stringify({ args: ['--model', 'm.gguf', '--max-context', '4096', '--kv', 'q8_0', '--threads', '2', '--lock-experts'], parallel: 1 }));
  fs.writeFileSync(path.join(pd, 'terminal', 'run-test.bat'), `engine.exe --config "${cfg}"\r\n`);
  const ps = new PolyStrata({ getSettings: () => ({ ...matrix, polystrataDir: pd }) });
  ps.syncMatrix();
  const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  ok(after(j.args, '--max-context') === '65536' && after(j.args, '--kv') === 'fp16' && after(j.args, '--threads') === '8' && after(j.args, '--prompt-batch') === '1024', 'PolyStrata config gets context, KV type, threads and prompt batch');
  ok(!j.args.includes('--lock-experts') && j.parallel === 2 && after(j.args, '--model') === 'm.gguf', 'RAM lock off removes --lock-experts, slots set parallel, the model is untouched');

  // ---- every request carries the role's sampling ----
  const head = applyRoleProfile({ messages: [] }, matrix, 'head', {});
  const bg = applyRoleProfile({ messages: [] }, matrix, 'background', { maxTokens: 40, think: false });
  ok(head.temperature === 0.6 && head.top_p === 0.95 && head.top_k === 20 && head.min_p === 0, 'replies use the head sampling profile');
  ok(bg.temperature === 0.7 && bg.presence_penalty === 1.5 && bg.max_tokens === 40 && bg.chat_template_kwargs?.enable_thinking === false, 'background jobs use the background profile, keeping their own token cap and thinking switch');
  const none = applyRoleProfile({ temperature: 0.3 }, { llamaRequest: { head: {}, background: {} } }, 'head', {});
  ok(none.temperature === 0.3, 'an empty profile leaves Duet\'s own values');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
