// Deterministic-enough simulation provider so the whole workbench can be
// exercised before a real backend is attached.

const MODELS = [
  { id: 'qwen3.8-flash-next', label: 'Qwen3.8-Flash-Next', vendor: 'Alibaba', size: '—', kind: 'dense' },
  { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash', vendor: 'Zhipu', size: '—', kind: 'dense' },
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', vendor: 'DeepSeek', size: '—', kind: 'moe' },
  { id: 'qwen3.6', label: 'Qwen3.6', vendor: 'Alibaba', size: '—', kind: 'dense' },
  { id: 'lfm2.5', label: 'LFM2.5', vendor: 'Liquid AI', size: '—', kind: 'hybrid' },
  { id: 'gemma4', label: 'Gemma 4', vendor: 'Google', size: '—', kind: 'dense' },
  { id: 'tiel', label: 'Tiel', vendor: '—', size: '—', kind: 'dense' },
  { id: 'ornith', label: 'Ornith', vendor: '—', size: '—', kind: 'dense' },
  { id: 'minicpm-v', label: 'MiniCPM-V', vendor: 'OpenBMB', size: '—', kind: 'vision' }
];

const REFUSAL = [
  /^I[’']?m (sorry|afraid)/i,
  /^I (can[’']?t|cannot|am unable)/i,
  /^As an AI/i,
  /I (do not|don[’']t) have (access|the ability)/i,
  /unable to (provide|answer|help)/i
];

const OPENERS = [
  'Here is the shape of it.',
  'Short answer first, then the detail.',
  'Pulling the local weights into focus.',
  'Reading the signal, not the noise.',
  'Let me pin this down.'
];

const CLOSERS = [
  'If you want, I can push the same prompt through the other lane and diff the two.',
  'Say the word and this becomes a matrix cell so you can score it against the other model.',
  'That is the whole answer on this rig — no cloud round-trip.',
  'I kept the tokens tight on purpose; ask for the long version if you need it.'
];

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pick(arr, seed) {
  return arr[seed % arr.length];
}

function shorten(text, n = 88) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > n ? clean.slice(0, n - 1) + '…' : clean;
}

export function countTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.round(text.trim().split(/\s+/).length * 1.31));
}

export function looksRefused(text) {
  const head = text.replace(/[*_`#]/g, '').trim().slice(0, 220);
  return REFUSAL.some((re) => re.test(head));
}

export function replyFor({ model, messages, prompt, seed = 0 }) {
  const user = prompt || [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  const s = hash(user + model + seed);
  const topic = shorten(user, 74);
  const lane = model.includes('GLM') ? 'B' : 'A';

  const bodies = [
    `**${topic}** — treated as a local-first problem, not a cloud one.\n\nThe useful framing is to separate what the weights already know from what the context is telling them. On this machine the second part is cheap and the first part is fixed, so I optimise for a small, precise context and let the model do what it was trained to do.\n\n- Retrieve only what the prompt actually needs.\n- Keep the temperature low enough that the answer stays inspectable.\n- Score the run, don't vibe-check it.\n\n\`\`\`text\nlane ${lane} · model ${model}\ncontext≈${Math.min(4096, 512 + user.length)} tok · temp held\n\`\`\`\n\n${pick(CLOSERS, s)}`,
    `${pick(OPENERS, s)}\n\n${topic} decomposes into three moves:\n\n1. **Constraint** — decide what must be true before a token is generated.\n2. **Compression** — carry the smallest context that still preserves meaning.\n3. **Check** — compare the lane against a second model before trusting it.\n\nThat is exactly why this rig runs a duet: one model is an opinion, two models are evidence. The matrix view turns that evidence into rows you can sort instead of chats you have to remember.\n\n${pick(CLOSERS, s + 7)}`,
    `On \`${model}\` the answer lands like this:\n\n> ${topic}\n\nLocal inference removes the network from the loop, but it does not remove the cost of a bad prompt. Tighten the ask, state the output shape, then measure tokens and latency per run. Anything that cannot be measured in the matrix is folklore.\n\n${pick(CLOSERS, s + 3)}`,
    `**Signal.** ${topic}\n\n**Noise.** everything that changes between runs.\n\nThe duet keeps both lanes on the same prompt so the difference you see is the model, not the wording. Pin the sampler, run the pair, then promote the winner into the matrix. If the two lanes agree, you have a stronger prior; if they split, you have a test case.\n\n${pick(CLOSERS, s + 11)}`
  ];

  const i = s % bodies.length;
  return bodies[i];
}

export const simModels = MODELS;

// Chunk text into token-ish pieces with stable boundaries.
export function chunksOf(text) {
  return text.match(/\s*\S+/g) || [text];
}
