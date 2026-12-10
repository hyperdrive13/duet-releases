// Every model Duet can talk to, and which ones the user has turned on.
//   cli: a command-line app signed in with the user's subscription (no per-message cost).
//   api: an OpenAI-style web API with the user's own key (billed per use by that service).
// ChatGPT and Grok can use either; the choice is the setting `<id>Via`.

const PROVIDERS = [
  { id: 'claude', name: 'Claude', maker: 'Anthropic', via: ['cli'], cli: 'claude', app: 'Claude Code',
    setup: 'Install Claude Code, then run `claude auth login` once.' },
  { id: 'gemini', name: 'Gemini', maker: 'Google', via: ['cli'], cli: 'agy', app: 'Antigravity CLI (agy)',
    setup: 'Install the Antigravity CLI, then run `agy` once to sign in.' },
  { id: 'chatgpt', name: 'ChatGPT', maker: 'OpenAI', via: ['cli', 'api'], cli: 'codex', app: 'Codex CLI',
    setup: 'Subscription: install the Codex CLI (`npm install -g @openai/codex`), then run `codex login` and sign in with ChatGPT.',
    api: { base: 'https://api.openai.com/v1', keysUrl: 'https://platform.openai.com/api-keys', keyPrefix: 'sk-', prefer: [/^gpt-5(\.\d+)?$/, /^gpt-5/, /^gpt-4\.1$/, /^gpt-4o$/] } },
  { id: 'grok', name: 'Grok', maker: 'xAI', via: ['cli', 'api'], cli: 'grok', app: 'Grok Build',
    setup: 'Subscription (SuperGrok or X Premium): install Grok Build (`irm https://x.ai/cli/install.ps1 | iex` in PowerShell), then run `grok login`.',
    api: { base: 'https://api.x.ai/v1', keysUrl: 'https://console.x.ai', keyPrefix: 'xai-', prefer: [/^grok-\d+(\.\d+)?$/, /^grok-\d/, /^grok/] } },
  { id: 'local', name: 'Local', maker: 'your PC', via: ['local'], app: 'Ollama or LM Studio',
    setup: 'Pick or download a model in Models.' },
];

const IDS = PROVIDERS.map((p) => p.id);
const byId = Object.fromEntries(PROVIDERS.map((p) => [p.id, p]));
const DEFAULT_ENABLED = ['claude', 'gemini', 'local'];

// Whether cloud models may be used at all (an owner's switch in Governance; Duet sets this at start).
let externalAllowed = () => true;
function setExternalAllowed(fn) { externalAllowed = typeof fn === 'function' ? fn : () => true; }
const isExternal = (id) => id !== 'local';
function externalOn() { try { return externalAllowed() !== false; } catch { return false; } }

/** The models switched on, in display order (at least one). With cloud models off by an owner, only the local model. */
function enabledModels(settings = {}) {
  const list = Array.isArray(settings.enabledModels) ? settings.enabledModels.filter((m) => byId[m]) : DEFAULT_ENABLED;
  let out = IDS.filter((m) => list.includes(m));
  if (!externalOn()) out = out.filter((m) => !isExternal(m));
  return out.length ? out : (externalOn() ? DEFAULT_ENABLED.slice() : ['local']);
}

/** How a model connects right now: 'cli', 'api' or 'local'. */
function viaOf(id, settings = {}) {
  const p = byId[id];
  if (!p) return null;
  const want = settings[`${id}Via`];
  return p.via.includes(want) ? want : p.via[0];
}

/** The model name to ask for (blank = the app's or service's default). */
function modelSetting(id, settings = {}) {
  if (id === 'claude') return settings.claudeModel || '';
  if (id === 'gemini') return settings.agyModel || '';
  return settings[`${id}Model`] || '';
}

/** The API address (tests point it at a local mock with DUET_API_BASE_<ID>). */
function apiBase(id) {
  return process.env[`DUET_API_BASE_${String(id).toUpperCase()}`] || byId[id]?.api?.base || '';
}

/** Static info the window needs (no keys, no paths). */
function publicList() {
  return PROVIDERS.map(({ id, name, maker, via, app, setup, api }) => ({ id, name, maker, via, app, setup, keysUrl: api?.keysUrl || null, keyPrefix: api?.keyPrefix || null }));
}

module.exports = { PROVIDERS, IDS, byId, DEFAULT_ENABLED, enabledModels, setExternalAllowed, externalOn, isExternal, viaOf, modelSetting, publicList, apiBase };
