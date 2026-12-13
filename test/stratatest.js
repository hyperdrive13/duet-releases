// Strata as a local engine choice (Models → Server type "Strata"), with a stand-in strata.cmd (scripts/fake-strata.cmd)
// on its own port. A real Strata is never started.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Strata, slug } = require('../src/strata');
const { LocalModel } = require('../src/local');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-strata-'));
process.env.FAKE_STRATA_DIR = tmp;
process.env.FAKE_STRATA_PORT = String(18400 + Math.floor(Math.random() * 500));
process.env.DUET_STRATA_SETTINGS_CMD = path.join(__dirname, '..', 'scripts', 'fake-strata-settings.js');
const FAKE = path.join(__dirname, '..', 'scripts', 'fake-strata.cmd');
fs.writeFileSync(path.join(tmp, 'presets.json'), JSON.stringify([
  { name: 'Duet Abliterated 128K', family: 'qwen3.6-35b-a3b', model: 'Q8_0', custom_label: 'Huihui Qwen3.6 35B A3B Abliterated', context: 131072, vision: 'gpu' },
  { name: 'UD-Q8_K_XL 128K', family: 'qwen4-35b-a3b', model: 'UD-Q8_K_XL', custom_label: null, context: 65536, vision: 'off' },
]));
const calls = () => { try { return fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const chats = () => calls().filter((c) => c.chat).map((c) => c.chat);

const settings = { localKind: 'strata', localModel: 'Duet Abliterated 128K', strataPath: FAKE, localParams: {}, localTools: 'full' };
const strata = new Strata({ getSettings: () => settings });
let armed = true;
const llama = { manual: () => true, get armed() { return armed; } };
const local = new LocalModel(() => settings, { strata, llama });
let failed = 0;
const test = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '\n   ', e.stack.split('\n').slice(0, 5).join('\n    ')); } };

(async () => {
  await test('Strata is a server type of its own; other types are unchanged', async () => {
    assert.strictEqual(local.cfg().kind, 'strata');
    assert.strictEqual(new LocalModel(() => ({ ...settings, localKind: 'openai', localUrl: 'http://127.0.0.1:1234' }), { strata }).cfg().kind, 'openai');
    assert.strictEqual(new LocalModel(() => ({ ...settings, localKind: 'llamacpp' }), { strata }).cfg().kind, 'llamacpp');
    assert.strictEqual(slug('Duet Abliterated 128K'), 'duet-abliterated-128k');
  });

  await test('status lists the saved presets as models; nothing serves yet', async () => {
    const st = await local.status();
    assert.strictEqual(st.installed, true);
    assert.strictEqual(st.serverUp, false);
    assert.deepStrictEqual(st.models.map((m) => m.name), ['Duet Abliterated 128K', 'UD-Q8_K_XL 128K']);
    assert.strictEqual(local.cfg().ctx, 131072, 'the preset\'s own context size is used');
    assert.deepStrictEqual(await local.loaded(), []);
  });

  await test('with manual start and the model off, Strata is never started', async () => {
    armed = false;
    await assert.rejects(local.chatOnce({ messages: [{ role: 'user', content: 'x' }] }), (e) => e.detail === 'off');
    assert.ok(!calls().some((c) => c.args?.includes('--preset')));
    armed = true;
  });

  await test('a message starts the preset (never tuning) and talks to it by its served name', async () => {
    const r = await local.chatOnce({ messages: [{ role: 'user', content: 'hello' }] });
    assert.strictEqual(r.content, 'Strata duet-abliterated-128k says hi');
    const launch = calls().find((c) => c.args?.includes('--preset'));
    assert.deepStrictEqual(launch.args, ['launch', '--preset', 'Duet Abliterated 128K', '--tune', 'skip', '--restart', '--yes', '--no-tui']);
    assert.strictEqual(chats()[0].model, 'served-duet-abliterated-128k');
  });

  await test('tools reach Strata, so the local model works as an agent there too', async () => {
    await local.chatOnce({ messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'run_command', description: 'run', parameters: { type: 'object', properties: {} } }] });
    assert.strictEqual(chats().at(-1).tools?.[0]?.function?.name, 'run_command');
  });

  await test('the running preset is reused, not started again', async () => {
    const before = calls().filter((c) => c.args?.includes('--preset')).length;
    await local.chatOnce({ messages: [{ role: 'user', content: 'again' }] });
    assert.strictEqual(calls().filter((c) => c.args?.includes('--preset')).length, before);
    const st = await local.status();
    assert.strictEqual(st.serverUp, true);
    assert.strictEqual(st.serving, 'Duet Abliterated 128K');
  });

  await test('picking another preset switches Strata to it', async () => {
    settings.localModel = 'UD-Q8_K_XL 128K';
    const r = await local.chatOnce({ messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(r.content, 'Strata ud-q8_k_xl-128k says hi');
  });

  await test('Release stops the preset Duet started', async () => {
    const r = await local.release();
    assert.deepStrictEqual(r.released, ['UD-Q8_K_XL 128K']);
    assert.ok(calls().some((c) => c.args?.includes('--stop')));
    assert.strictEqual((await local.status()).serverUp, false);
  });

  await test('a preset with an API key gets it as a Bearer token', async () => {
    fs.writeFileSync(path.join(tmp, 'key'), 'sekrit');
    process.env.FAKE_STRATA_KEY = 'sekrit';
    const r = await local.chatOnce({ messages: [{ role: 'user', content: 'k' }] });
    assert.ok(/says hi/.test(r.content));
    fs.rmSync(path.join(tmp, 'key'), { force: true });
    delete process.env.FAKE_STRATA_KEY;
    await local.release();
  });

  await test('Strata not installed: a clear message, nothing started', async () => {
    const s2 = { ...settings, strataPath: path.join(tmp, 'nope', 'strata.cmd') };
    const l2 = new LocalModel(() => s2, { strata: new Strata({ getSettings: () => s2 }), llama });
    assert.strictEqual((await l2.status()).installed, false);
    await assert.rejects(l2.chatOnce({ messages: [{ role: 'user', content: 'x' }] }), /Strata is not installed/);
  });

  try { await strata.stop(); } catch { /* already stopped */ }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
