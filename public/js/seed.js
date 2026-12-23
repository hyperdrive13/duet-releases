/* Seed data mirroring the surfaces of Duet Matrix (chat, station, models,
   matrix, memory, galaxy, evolution, security, usage, artifacts). */

export const NAV = [
  { id: 'chat', label: 'Chat', icon: 'chat', hint: 'Talk to your models', group: 'Start' },
  { id: 'station', label: 'Crew', icon: 'station', hint: 'Your agents, live', group: 'Start' },
  { id: 'seravex', label: 'SERAVEX', icon: 'station', hint: 'Head agent · improves the system', group: 'Start' },
  { id: 'hardware', label: 'Hardware', icon: 'usage', hint: 'Scan, network links, tuning', group: 'Start' },
  { id: 'models', label: 'Models', icon: 'models', hint: 'Load & switch models', group: 'Start' },
  { id: 'memory', label: 'Memory', icon: 'memory', hint: 'What it remembers', group: 'Start' },
  { id: 'workbench', label: 'Workbench', icon: 'workbench', hint: 'Terminal & code', group: 'Build' },
  { id: 'artifacts', label: 'Artifacts', icon: 'artifacts', hint: 'Things it built', group: 'Build' },
  { id: 'skills', label: 'Skills', icon: 'skills', hint: 'Recipes & know-how', group: 'Build' },
  { id: 'forge', label: 'Forge', icon: 'forge', hint: 'Uncensor a model', group: 'Build' },
  { id: 'duet', label: 'Duet A/B', icon: 'matrix', hint: 'Two models side by side', group: 'Advanced' },
  { id: 'galaxy', label: 'Galaxy', icon: 'galaxy', hint: 'Tools', group: 'Advanced' },
  { id: 'evolution', label: 'Evolution', icon: 'evolution', hint: 'Self-tuning', group: 'Advanced' },
  { id: 'matrix', label: 'Matrix', icon: 'matrix', hint: 'Every setting', group: 'Advanced' },
  { id: 'security', label: 'Security', icon: 'security', hint: 'Permissions', group: 'Advanced' },
  { id: 'usage', label: 'Usage', icon: 'usage', hint: 'Speed & budgets', group: 'Advanced' },
  { id: 'settings', label: 'Settings', icon: 'settings', hint: 'Look & system', group: 'Advanced' }
];

export const CATALOG = [
  { id: 'seravex-seed', label: 'SERAVEX-seed', vendor: 'this repo', params: '1.67M', quant: 'fp32', size: '7 MB', ctx: '128', color: 'var(--magenta)', state: 'ready' },
  { id: 'qwen3.8-flash-next', label: 'Qwen3.8-Flash-Next', vendor: 'Alibaba', params: '30B A3B', quant: 'Q4_K_M', size: '18.2 GB', ctx: '256k', color: 'var(--cyan)', state: 'ready' },
  { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash', vendor: 'Zhipu', params: '24B', quant: 'Q5_K_M', size: '16.8 GB', ctx: '128k', color: 'var(--magenta)', state: 'ready' },
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', vendor: 'DeepSeek', params: '32B A4B', quant: 'Q4_K_M', size: '19.4 GB', ctx: '160k', color: 'var(--violet)', state: 'cold' },
  { id: 'qwen3.6', label: 'Qwen3.6', vendor: 'Alibaba', params: '35B A3B', quant: 'Q5_K_M', size: '24.1 GB', ctx: '128k', color: 'var(--cyan)', state: 'ready' },
  { id: 'lfm2.5', label: 'LFM2.5', vendor: 'Liquid AI', params: '8B', quant: 'Q6_K', size: '6.4 GB', ctx: '32k', color: 'var(--green)', state: 'ready' },
  { id: 'gemma4', label: 'Gemma 4', vendor: 'Google', params: '12B', quant: 'Q4_K_M', size: '7.8 GB', ctx: '128k', color: 'var(--yellow)', state: 'cold' },
  { id: 'tiel', label: 'Tiel', vendor: 'independent', params: '9B', quant: 'Q5_K_M', size: '6.9 GB', ctx: '64k', color: 'var(--pink)', state: 'cold' },
  { id: 'ornith', label: 'Ornith', vendor: 'independent', params: '14B', quant: 'Q4_K_M', size: '9.1 GB', ctx: '64k', color: 'var(--violet)', state: 'cold' }
];

export const BAYS = [
  { id: 'claude', name: 'Claude', role: 'reasoner · anthropic', color: 'var(--yellow)', budget: 62, runs: 4, gears: ['files', 'cmd', 'web'], on: true, working: true },
  { id: 'gemini', name: 'Gemini', role: 'critic · google', color: 'var(--cyan)', budget: 38, runs: 2, gears: ['web', 'files'], on: true, working: true },
  { id: 'chatgpt', name: 'ChatGPT', role: 'builder · chatgpt', color: 'var(--green)', budget: 21, runs: 1, gears: ['files', 'cmd'], on: true, working: false },
  { id: 'grok', name: 'Grok', role: 'wildcard · xai', color: 'var(--violet)', budget: 9, runs: 0, gears: ['web'], on: true, working: false },
  { id: 'local', name: 'Local', role: 'core · this pc', color: 'var(--magenta)', budget: 74, runs: 3, gears: ['files', 'cmd', 'web', 'forge'], on: true, working: true }
];

export const PODS = [
  { id: 'builder', name: 'builder', role: 'Writes the code', state: 'working', color: 'var(--green)', tools: 'run_command · read_file · write_file' },
  { id: 'researcher', name: 'researcher', role: 'Finds docs and examples', state: 'working', color: 'var(--cyan)', tools: 'web_search · fetch_url' },
  { id: 'tester', name: 'tester', role: 'Writes and runs tests', state: 'working', color: 'var(--magenta)', tools: 'run_command · read_file' },
  { id: 'docs', name: 'docs', role: 'Writes the manual', state: 'idle', color: 'var(--yellow)', tools: 'read_file · write_file' }
];

export const ROSTER = [
  { id: 'builder', name: 'builder', role: 'code', runs: 12, color: 'var(--green)' },
  { id: 'researcher', name: 'researcher', role: 'web', runs: 9, color: 'var(--cyan)' },
  { id: 'tester', name: 'tester', role: 'verify', runs: 7, color: 'var(--magenta)' },
  { id: 'local-crew', name: 'local-crew', role: 'sub-agents', runs: 4, color: 'var(--violet)' }
];

export const MEMORIES = [
  { id: 'm1', type: 'fact', text: 'The workstation runs a 4090 mobile with 16 GB VRAM; PolyStrata lives on :8080.', at: '2026-12-17T08:42:00Z' },
  { id: 'm2', type: 'episode', text: 'Rebuilt the todo CLI with Node and 12 passing tests; local model drove the whole run.', at: '2026-12-17T07:11:00Z' },
  { id: 'm3', type: 'skill', text: 'Abliteration: harvest residual stream, orthogonalise o_proj + down_proj, evaluate refusals.', at: '2026-12-16T23:30:00Z' },
  { id: 'm4', type: 'fact', text: 'Owner dislikes Ollama; prefers PolyStrata and llama.cpp for exact token counts.', at: '2026-12-16T19:05:00Z' },
  { id: 'm5', type: 'episode', text: 'Spline board “b · cyberpunk” is the approved visual direction for the new UI.', at: '2026-12-16T18:22:00Z' },
  { id: 'm6', type: 'skill', text: 'Matrix search: filter settings by key, not label, when importing a saved set.', at: '2026-12-15T14:48:00Z' },
  { id: 'm7', type: 'fact', text: 'The phone remote pairs over Wi-Fi with a six-digit code; Tailscale optional.', at: '2026-12-15T11:10:00Z' },
  { id: 'm8', type: 'episode', text: 'Grok glitch bands appeared when the browser cache held an old stylesheet.', at: '2026-12-14T21:36:00Z' }
];

export const GALAXY_TOOLS = [
  { id: 'read_file', cat: 'files', r: 0.38, a: 18, color: 'var(--cyan)' },
  { id: 'write_file', cat: 'files', r: 0.44, a: 34, color: 'var(--cyan)' },
  { id: 'edit_file', cat: 'files', r: 0.5, a: 48, color: 'var(--cyan)' },
  { id: 'search_files', cat: 'files', r: 0.36, a: 62, color: 'var(--cyan)' },
  { id: 'list_dir', cat: 'files', r: 0.42, a: 76, color: 'var(--cyan)' },
  { id: 'run_command', cat: 'system', r: 0.56, a: 96, color: 'var(--green)' },
  { id: 'web_search', cat: 'web', r: 0.62, a: 116, color: 'var(--magenta)' },
  { id: 'fetch_url', cat: 'web', r: 0.48, a: 132, color: 'var(--magenta)' },
  { id: 'plan', cat: 'core', r: 0.3, a: 148, color: 'var(--violet)' },
  { id: 'objective', cat: 'core', r: 0.52, a: 164, color: 'var(--violet)' },
  { id: 'spawn_agent', cat: 'agents', r: 0.68, a: 184, color: 'var(--yellow)' },
  { id: 'run_agent', cat: 'agents', r: 0.56, a: 200, color: 'var(--yellow)' },
  { id: 'list_agents', cat: 'agents', r: 0.44, a: 214, color: 'var(--yellow)' },
  { id: 'create_agent', cat: 'agents', r: 0.62, a: 228, color: 'var(--yellow)' },
  { id: 'search_memory', cat: 'memory', r: 0.34, a: 246, color: 'var(--pink)' },
  { id: 'memory_history', cat: 'memory', r: 0.5, a: 260, color: 'var(--pink)' },
  { id: 'search_episodes', cat: 'memory', r: 0.66, a: 274, color: 'var(--pink)' },
  { id: 'send_message', cat: 'comms', r: 0.72, a: 294, color: 'var(--cyan)' },
  { id: 'read_messages', cat: 'comms', r: 0.46, a: 310, color: 'var(--cyan)' },
  { id: 'job', cat: 'core', r: 0.38, a: 326, color: 'var(--violet)' },
  { id: 'skill', cat: 'self', r: 0.58, a: 342, color: 'var(--green)' },
  { id: 'artifact', cat: 'self', r: 0.7, a: 356, color: 'var(--green)' },
  { id: 'duet_evolve', cat: 'self', r: 0.6, a: 8, color: 'var(--violet)' },
  { id: 'security_review', cat: 'security', r: 0.78, a: 24, color: 'var(--yellow)' },
  { id: 'creation', cat: 'self', r: 0.5, a: 40, color: 'var(--green)' },
  { id: 'curiosity', cat: 'core', r: 0.28, a: 56, color: 'var(--pink)' },
  { id: 'strategy', cat: 'core', r: 0.42, a: 72, color: 'var(--pink)' },
  { id: 'failure', cat: 'core', r: 0.6, a: 88, color: 'var(--yellow)' },
  { id: 'world', cat: 'core', r: 0.74, a: 104, color: 'var(--violet)' },
  { id: 'blueprint', cat: 'core', r: 0.36, a: 120, color: 'var(--violet)' }
];

export const EXPERIMENTS = [
  { id: 'e1', name: 'Lower temp on critic role', detail: 'temp 0.6 → 0.35', before: 71, after: 78, status: 'kept', at: '09:12' },
  { id: 'e2', name: 'Prefer tables for comparisons', detail: 'rule added to answer-shape', before: 74, after: 81, status: 'kept', at: '08:40' },
  { id: 'e3', name: 'Longer context for code review', detail: 'ctx 32k → 64k', before: 69, after: 68, status: 'reverted', at: '08:02' },
  { id: 'e4', name: 'Two-pass self check', detail: 'self_check on final answer', before: 77, after: 84, status: 'kept', at: '07:25' },
  { id: 'e5', name: 'Aggressive retrieval', detail: 'top_k 8 → 16', before: 72, after: 70, status: 'reverted', at: '06:58' }
];

export const RULES = [
  'Answer the question that was asked before adding context.',
  'Use a table when comparing three or more things.',
  'Show the command you ran, not a summary of it.',
  'If unsure, say so once, then give the best guess.',
  'Keep code comments for the why, never the what.'
];

export const AUDIT = [
  { h: '04af', a: 'local · read_file', d: 'workspace/todo.js', t: '09:42:11' },
  { h: '9c12', a: 'local · write_file', d: 'workspace/test.js', t: '09:41:58' },
  { h: '77de', a: 'governance · grant', d: 'owner allowed run_command', t: '09:39:02' },
  { h: '1b03', a: 'claude · web_search', d: 'node cli test runner', t: '09:36:44' },
  { h: 'e5a8', a: 'local · spawn_agent', d: 'builder pod', t: '09:33:20' },
  { h: 'b920', a: 'system · engine switch', d: 'PolyStrata → Qwen3.6', t: '09:28:07' },
  { h: '33f1', a: 'security · pin set', d: 'owner PIN updated', t: '09:21:15' },
  { h: 'c0d4', a: 'local · artifact', d: 'todo-cli.zip sealed', t: '09:18:51' }
];

export const USAGE = [
  { model: 'Local · Qwen3.6', color: 'var(--magenta)', used: 412000, budget: 600000, cost: '$0.00', msgs: 128 },
  { model: 'Claude', color: 'var(--yellow)', used: 164000, budget: 300000, cost: 'plan', msgs: 47 },
  { model: 'Gemini', color: 'var(--cyan)', used: 92000, budget: 300000, cost: 'plan', msgs: 31 },
  { model: 'ChatGPT', color: 'var(--green)', used: 41000, budget: 300000, cost: 'plan', msgs: 14 }
];

export const USAGE_SERIES = {
  labels: ['00', '04', '08', '12', '16', '20', '24'],
  series: [
    { name: 'Local', color: 'var(--magenta)', values: [12, 8, 34, 58, 72, 44, 61, 38, 22, 64, 81, 46] },
    { name: 'Claude', color: 'var(--yellow)', values: [4, 2, 12, 18, 31, 22, 16, 24, 9, 18, 28, 12] },
    { name: 'Gemini', color: 'var(--cyan)', values: [2, 3, 8, 14, 12, 18, 9, 12, 6, 10, 14, 7] }
  ]
};

export const ARTIFACTS = [
  { id: 'a1', name: 'todo-cli', type: 'node app', detail: 'add · list · done · remove', at: '2h ago', color: 'var(--cyan)', glyph: '>_' },
  { id: 'a2', name: 'radar-chart', type: 'html widget', detail: 'canvas · no deps', at: '5h ago', color: 'var(--magenta)', glyph: '◈' },
  { id: 'a3', name: 'bench.py', type: 'python', detail: 'latency harness', at: '8h ago', color: 'var(--green)', glyph: 'λ' },
  { id: 'a4', name: 'matrix-export', type: 'settings json', detail: '172 keys', at: '1d ago', color: 'var(--yellow)', glyph: '{}' },
  { id: 'a5', name: 'station-ui', type: 'html/app', detail: 'crew console', at: '1d ago', color: 'var(--violet)', glyph: '▤' },
  { id: 'a6', name: 'ablate-qwen', type: 'report', detail: 'refusals 0.61 → 0.07', at: '2d ago', color: 'var(--pink)', glyph: '%' }
];

export const STATION_LOG = [
  ['09:42:07', 'cy', 'local', 'run_command · node test.js'],
  ['09:42:08', 'gr', 'tests', '12 passed, 0 failed'],
  ['09:41:52', 'cy', 'local', 'write_file · todo.js'],
  ['09:41:44', 'ye', 'builder', 'pod spawned · harness attached'],
  ['09:40:31', 'cy', 'gemini', 'web_search · node cli test runner'],
  ['09:39:02', 'gr', 'governance', 'grant · run_command allowed'],
  ['09:38:47', 'di', 'claude', 'read_file · package.json'],
  ['09:36:12', 'ye', 'chatgpt', 'budget check · 21% used'],
  ['09:35:03', 'di', 'system', 'engine · PolyStrata Qwen3.6 ready'],
  ['09:33:20', 'cy', 'local', 'spawn_agent · builder']
];

export const SCHEDULES = [
  { id: 's1', name: 'Morning briefing', when: 'weekdays · 09:00', to: 'Telegram', active: true },
  { id: 's2', name: 'Nightly self-review', when: 'daily · 02:00', to: 'local', active: true },
  { id: 's3', name: 'Repo watch', when: 'every 2h', to: 'Discord', active: false }
];

export const MATRIX = [
  { id: 'sampling', name: 'SAMPLING', icon: 'dot', items: [
    { key: 'temperature', label: 'Temperature', desc: 'Global default', type: 'num', val: 0.6, step: 0.05 },
    { key: 'top_p', label: 'Top-p', desc: 'Nucleus sampling', type: 'num', val: 0.95, step: 0.01 },
    { key: 'top_k', label: 'Top-k', desc: 'Truncation', type: 'num', val: 40, step: 1 },
    { key: 'min_p', label: 'Min-p', desc: 'Floor relative to top token', type: 'num', val: 0.05, step: 0.01 },
    { key: 'repeat_penalty', label: 'Repeat penalty', desc: 'Anti-loop', type: 'num', val: 1.08, step: 0.01 },
    { key: 'seed', label: 'Seed', desc: '-1 = random', type: 'num', val: -1, step: 1 }
  ] },
  { id: 'roles', name: 'ROLE OVERRIDES', icon: 'dot', items: [
    { key: 'role_builder_temp', label: 'Builder temp', desc: 'Code-writing runs', type: 'num', val: 0.35, step: 0.05 },
    { key: 'role_critic_temp', label: 'Critic temp', desc: 'Review runs', type: 'num', val: 0.2, step: 0.05 },
    { key: 'role_judge_temp', label: 'Judge temp', desc: 'Debate verdict', type: 'num', val: 0.1, step: 0.05 },
    { key: 'chat_mode', label: 'Chat with', desc: 'agent = your head agent answers every message itself (memory, skills and tools always loaded) · duet = two models side by side with debate and judge', type: 'select', val: 'agent', options: ['agent', 'duet'] },
    { key: 'debate_rounds', label: 'Debate rounds', desc: 'Model back-and-forth', type: 'num', val: 2, step: 1 },
    { key: 'judge_enabled', label: 'Judge writes answer', desc: 'One final reply', type: 'bool', val: true }
  ] },
  { id: 'server', name: 'SERVER', icon: 'dot', items: [
    { key: 'engine', label: 'Server type', desc: 'Backend protocol', type: 'select', val: 'openai', options: ['openai', 'llamacpp', 'polystrata', 'strata'] },
    { key: 'gpu_layers', label: 'GPU layers', desc: 'Torch hosts only', type: 'num', val: 99, step: 1 },
    { key: 'ctx_size', label: 'Context size', desc: 'Tokens the model can hold at once (applies on the next load). 262144 is what the 35B was trained for; measured cost on short chats: 9%', type: 'num', val: 32768, step: 1024 },
    { key: 'chat_window', label: 'Chat reads at most (tokens)', desc: 'How much of a long chat or pasted text is read for each reply. The rest stays word for word in the library and matching passages are pulled in. More = slower replies (about 2,000 tokens a second)', type: 'num', val: 24000, step: 4000 },
    { key: 'flash_attn', label: 'Flash attention', desc: 'Needs support', type: 'bool', val: true },
    { key: 'release_on_quit', label: 'Release model on quit', desc: 'Frees VRAM', type: 'bool', val: true },
  ] },
  { id: 'core', name: 'DUET CORE ENGINE', icon: 'dot', items: [
    { key: 'owner_name', label: 'Your name', desc: 'What your head agent calls you (after a restart) · empty: "the owner"', type: 'text', val: '' },
    { key: 'agent_name', label: 'Head agent name', desc: 'Name of your head agent (SERAVEX by default)', type: 'text', val: 'SERAVEX' },
    { key: 'peer_agent_tasks', label: 'Let paired Duets\' agents give my agent tasks', desc: 'Agents on a paired PC (a friend or your node) may hand tasks to your head agent; they run under your own Security rules', type: 'bool', val: false },
    { key: 'seravex_autopilot', label: 'SERAVEX autopilot', desc: 'tune = both models tune the engine while nobody is chatting: one setting at a time, kept only if every answer stays identical and it measures faster, else undone · on = the agent may also change Duet\'s code (snapshot first) · off', type: 'select', val: 'off', options: ['off', 'tune', 'on'] },
    { key: 'seravex_every_h', label: 'SERAVEX cycle every (hours)', desc: 'Time between autopilot cycles', type: 'num', val: 6, step: 1 },
    { key: 'team_log', label: 'Team log', desc: 'A .md file that outside agents (Grok, Claude) and you keep together · shown on the Crew page', type: 'text', val: '' },
    { key: 'team_playbook', label: 'Team playbook', desc: 'A .md file with the rules your agents follow · shown on the Crew page', type: 'text', val: '' },
    { key: 'seravex_goal', label: 'SERAVEX goal', desc: 'What the autopilot works on (empty: speed of the loaded model)', type: 'text', val: '' },
    { key: 'node_remote_load', label: 'Let paired PCs load models here', desc: 'When this PC is a compute node: a paired Duet (its SERAVEX head agent) may load a model file from this PC\'s disk', type: 'bool', val: false },
    { key: 'node_offload', label: 'Compute nodes', desc: 'The "auto" source: busy = send work to a paired node while this PC is generating · prefer = always use the node · off', type: 'select', val: 'busy', options: ['busy', 'prefer', 'off'] },
    { key: 'daily_use', label: 'Daily-use mode', desc: 'Keep this PC smooth while models and agents run: the engine runs below normal priority and the CPU expert tier uses half the cores at low priority (off = everything for speed; applies on the next model load)', type: 'bool', val: true },
    { key: 'gpu_limit_pct', label: 'GPU usage', desc: 'Compute duty cycle · 100 = full speed · lower keeps the desktop smooth (applies live)', type: 'range', val: 100, min: 10, max: 100, step: 5, unit: '%' },
    { key: 'vram_reserve_gb', label: 'VRAM kept free (GB)', desc: 'For the desktop; the expert pool takes the rest · under 2 thrashes on Windows', type: 'num', val: 2.5, step: 0.25 },
    { key: 'core_kv8', label: '8-bit KV cache', desc: 'Attention keys/values stored as int8 + one scale per row: half the VRAM of fp16, more experts stay in VRAM, faster long chats (off = fp16)', type: 'bool', val: true },
    { key: 'core_lookup', label: 'Prompt-lookup drafts', desc: 'When a reply copies text that is already in the conversation (code edits, quotes), up to 3 copied tokens are verified in one pass (Qwen3.5/3.6; exact output)', type: 'bool', val: true },
    { key: 'core_gpu', label: 'GPU', desc: 'Which card runs the engine · auto = the one with the most VRAM (the 3090 over a 1080) · or a number from Hardware', type: 'select', val: 'auto', options: ['auto', '0', '1', '2', '3'] },
    { key: 'core_mmq', label: 'Tensor-core prompt reading', desc: 'Long prompts use int8 tensor cores (RTX 30xx and newer); off = dp4a kernels', type: 'bool', val: true },
    { key: 'core_zero_copy', label: 'Zero-copy experts', desc: 'Experts that do not fit in VRAM are read from pinned RAM by the GPU (off = must fit VRAM)', type: 'bool', val: true },
    { key: 'core_stage_min', label: 'Prompt staging from (tokens)', desc: 'With experts spilled to RAM, prompts this long copy the experts each layer uses to VRAM once (7x faster long prompts measured)', type: 'num', val: 64, step: 16 },
    { key: 'core_cpu_min_spill', label: 'CPU tier switch-on (%)', desc: 'auto turns the CPU expert tier on when at least this share of experts is outside VRAM', type: 'num', val: 10, step: 1 },
    { key: 'core_prefetch', label: 'NVMe prefetch', desc: 'NVMe tier: ask the OS for each expert in one big read (helps only for models much bigger than RAM; slower when cached)', type: 'bool', val: false },
    { key: 'core_graphs', label: 'CUDA graphs', desc: 'Every decode step, MTP draft/verify window, parallel-slot step and prompt row-pass is recorded once as a CUDA graph and replayed in one launch (measured 2.6x faster decode on Qwen4: 101.6 vs 38.3 tok/s). Turn off only to debug the engine.', type: 'bool', val: true },
    { key: 'core_cpu_experts', label: 'CPU expert tier', desc: 'Experts that do not fit in VRAM are computed by every CPU core straight from RAM (2-3x faster than the GPU pulling them over PCIe) · auto = on when 10%+ of experts spill out of VRAM', type: 'select', val: 'auto', options: ['auto', 'on', 'off'] },
    { key: 'core_nvme', label: 'NVMe tier', desc: 'Models bigger than RAM: experts that fit neither VRAM nor free RAM stay on the NVMe drive and the OS pages them in as needed (CPU tier computes them; long prompts copy what each layer uses to the GPU) · auto = only when needed', type: 'select', val: 'auto', options: ['auto', 'on', 'off'] },
    { key: 'core_cpu_threads', label: 'CPU expert threads', desc: 'Threads for the CPU expert tier · -1 = auto (3/4 of the logical CPUs) · 0 = off', type: 'num', val: -1, step: 1 },
    { key: 'core_cpu_share', label: 'CPU expert share', desc: 'Share of the out-of-VRAM experts the CPU computes; the rest the GPU reads over PCIe · 1 = all on CPU (fastest on PCIe 3.0 + DDR4) · lower it on PCIe 4/5 with a weak CPU', type: 'num', val: 1, step: 0.05 },
    { key: 'core_promote', label: 'Experts promoted per token', desc: 'CPU experts moved into VRAM as they get used', type: 'num', val: 4, step: 1 },
    { key: 'core_kmap', label: 'Head mapping', desc: 'GQA tiling for qwen35moe · 1 is correct', type: 'select', val: '1', options: ['1', '0'] },
    { key: 'core_engine', label: 'Engine', desc: 'core2 = Duet Core 2 (own kernels, no compiler needed, fastest) · dll = first Duet Core', type: 'select', val: 'core2', options: ['core2', 'dll'] },
    { key: 'core_spec', label: 'MTP speculative decoding', desc: 'The model\'s own draft head guesses the next token; the model checks it (same output, faster)', type: 'bool', val: true },
    { key: 'core_mtp_drafts', /* 0: what is fastest on the text at hand */ label: 'MTP drafts per pass', desc: 'Tokens the draft head guesses ahead before the model checks them (chained) · 0 = auto: the count that measures fastest on the current text · 1-3 fixed · same output either way', type: 'select', val: '0', options: ['0', '1', '2', '3'] },
    { key: 'core_draft_vocab', label: 'Draft vocabulary', desc: 'Tokens the draft head scores (most common first) · smaller = faster drafts · 0 = all', type: 'num', val: 32768, step: 4096 },
    { key: 'core_batch', label: 'Batched prompt reading', desc: 'Read prompts in chunks (much faster, same model)', type: 'bool', val: true },
    { key: 'core_slots', label: 'Parallel slots', desc: 'Conversations and agents decoded together in one pass (1-8): more total tok/s when several run at once; each slot keeps its own context in VRAM', type: 'num', val: 1, step: 1 },
    { key: 'core_chunk', label: 'Prompt chunk (tokens)', desc: 'Tokens read per pass · 0 = auto (2048 on RTX 30/40 tensor cores, 256 on older cards) · bigger = faster prompts, a little less VRAM for experts', type: 'num', val: 0, step: 64 },
    { key: 'core_attn_split', label: 'Long-context attention from', desc: 'Context length where attention switches to the grouped flash kernel', type: 'num', val: 2048, step: 512 },
    { key: 'core_adapt_every', label: 'Expert placement: every N tokens', desc: 'How often the hottest experts move into VRAM', type: 'num', val: 64, step: 16 },
    { key: 'core_adapt_swaps', label: 'Expert placement: swaps per round', desc: 'Experts moved into VRAM per round · 0 freezes placement', type: 'num', val: 16, step: 4 },
    { key: 'core_adapt_decay', label: 'Expert placement: memory', desc: 'How long usage is remembered · lower follows topic changes faster', type: 'num', val: 0.9, step: 0.05 },
    { key: 'core_expert_profile', label: 'Remember hot experts', desc: 'Save which experts each model uses and start from that placement next time', type: 'bool', val: true },
    { key: 'core_state_ram_gb', label: 'Agent states in RAM (GB)', desc: 'Each agent and conversation keeps its place: switching is a copy, not a re-read', type: 'num', val: 8, step: 1 },
    { key: 'core_state_ssd_gb', label: 'Agent states on SSD (GB)', desc: 'Older states spill here instead of being thrown away', type: 'num', val: 40, step: 5 },
    { key: 'core_state_dir', label: 'State folder (SSD)', desc: 'Blank = the data folder · point it at your fastest SSD', type: 'text', val: '' },
    { key: 'repeat_window', label: 'Repeat window', desc: 'Tokens the repeat penalty looks back over', type: 'num', val: 64, step: 8 },
    { key: 'think', label: 'Thinking', desc: 'Always think before answering (hidden from the reply)', type: 'bool', val: false },
    { key: 'think_auto', label: 'Think when it helps', desc: 'The agent thinks first on hard requests (code, math, plans, debugging, why/how); quick chat stays instant', type: 'bool', val: true },
    { key: 'agent_max_tokens', label: 'Agent reply limit', desc: 'Most tokens in one agent reply, tool calls included (a file is written inside one reply)', type: 'num', val: 8192, step: 1024 },
        { key: 'think_budget', label: 'Thinking budget', desc: 'Most hidden reasoning tokens before the answer starts (the answer always gets its own budget)', type: 'num', val: 768, step: 128 }
  ] },
  { id: 'skillsk', name: 'SKILLS · BUILT-IN KNOWLEDGE', icon: 'dot', items: [
    { key: 'skills_auto', label: 'Models just know', desc: 'Every chat and agent task gets the full text of its most relevant skills', type: 'bool', val: true },
    { key: 'skills_inject', label: 'Skills per request', desc: 'How many playbooks are put in front of the model', type: 'num', val: 3, step: 1 },
    { key: 'skills_budget', label: 'Skill text budget', desc: 'Characters of skill text per request (keeps local context free)', type: 'num', val: 14000, step: 1000 },
    { key: 'skills_budget_local', label: 'Skill text budget · local engine', desc: 'Smaller for local models: the prompt is read token by token', type: 'num', val: 5000, step: 500 },
    { key: 'skills_import', label: 'Import skills from this PC', desc: 'Claude Code and plugin skills join the library at start (text only, scanned; off until you enable them)', type: 'bool', val: true }
  ] },
  { id: 'ablation', name: 'ABLITERATION · LIVE', icon: 'dot', items: [
    { key: 'ablation_enabled', label: 'Abliteration on', desc: 'Project the refusal direction out while the model runs · weights on disk untouched', type: 'bool', val: false },
    { key: 'ablation_profile', label: 'Profile file', desc: 'A duet-ablation JSON from the Forge · blank = none', type: 'text', val: '' },
    { key: 'ablation_scale', label: 'Strength', desc: '1 removes refusals fully · 0.5 half · above 1 pushes past · negative adds refusal', type: 'num', val: 1, step: 0.05 },
    { key: 'ablation_from', label: 'First layer', desc: 'Apply from this layer (0 = first)', type: 'num', val: 0, step: 1 },
    { key: 'ablation_to', label: 'Last layer', desc: 'Apply up to this layer (-1 = last)', type: 'num', val: -1, step: 1 },
    { key: 'ablation_apply', label: 'Apply after', desc: 'Which block outputs get the projection', type: 'select', val: 'both', options: ['both', 'attention', 'experts'] },
    { key: 'ablation_shape', label: 'Weight shape', desc: 'How strength spreads across the layer window', type: 'select', val: 'flat', options: ['flat', 'taper-in', 'taper-out', 'peak'] },
    { key: 'ablation_weights', label: 'Per-layer weights', desc: 'Comma list, one per layer, overrides the shape · e.g. 0,0,0.5,1,1…', type: 'text', val: '' }
  ] },
  { id: 'forge', name: 'ABLITERATION · MEASURE', icon: 'dot', items: [
    { key: 'abl_dataset', label: 'Prompt set', desc: 'Refusal vs harmless prompts used to find the direction', type: 'select', val: 'core', options: ['core', 'extended'] },
    { key: 'abl_prompts', label: 'Prompts per side', desc: 'More = steadier direction, slower', type: 'num', val: 40, step: 4 },
    { key: 'abl_eval', label: 'Eval prompts', desc: 'Refusal check before and after', type: 'num', val: 12, step: 1 },
    { key: 'abl_layer', label: 'Direction layer', desc: '-1 = the layer that separates best', type: 'num', val: -1, step: 1 },
    { key: 'abl_search_from', label: 'Search from (depth)', desc: 'Fraction of depth where the best-layer search starts', type: 'num', val: 0.25, step: 0.05 },
    { key: 'abl_search_to', label: 'Search to (depth)', desc: 'Fraction of depth where it stops', type: 'num', val: 0.85, step: 0.05 },
    { key: 'abl_eval_tokens', label: 'Eval reply tokens', desc: 'Greedy tokens per eval reply', type: 'num', val: 40, step: 8 },
    { key: 'abl_search', label: 'Auto-search settings (trials)', desc: 'Tries direction layer, strength, layer window, shape and where it applies; keeps the one with the fewest refusals and the least change on harmless prompts (KL), then sets the live ablation to it · 0 = off · 24 is a good start', type: 'num', val: 0, step: 4 },
    { key: 'abl_kl_weight', label: 'Auto-search: keep-intelligence weight', desc: 'Score = refusal rate + this x KL divergence from the original on harmless prompts · higher = gentler', type: 'num', val: 0.5, step: 0.1 },
    { key: 'abl_biproject', label: 'Biprojection', desc: 'Strip the part of the refusal direction ordinary answers also use · keeps intelligence', type: 'bool', val: true },
    { key: 'abl_norm_preserve', label: 'Norm-preserving bake', desc: 'Every weight keeps its original size after the change · keeps intelligence', type: 'bool', val: true },
    { key: 'abl_bake', label: 'Bake into weights', desc: 'Also write a permanently abliterated copy (like published uncensored models) · original untouched', type: 'bool', val: true },
    { key: 'abl_bake_out', label: 'Baked copy goes to', desc: 'Folder for the new model · blank = next to the source', type: 'text', val: '' },
    { key: 'abl_bake_embed', label: 'Embedding strength', desc: 'Projection on the token embedding when baking · 0 = leave it', type: 'num', val: 1, step: 0.1 }
  ] },
  { id: 'agents', name: 'AGENTS · ACCESS', icon: 'dot', items: [
    { key: 'exam_auto', label: 'Train itself against a hidden exam', desc: 'While nobody uses it, the model practises its weakest area and writes itself methods; sealed exams with new questions decide what stays, and get harder as it improves', type: 'bool', val: true },
    { key: 'exam_every_min', label: 'Minutes between training rounds', desc: 'Only while idle for 10 minutes or more', type: 'num', val: 60, step: 10 },
    { key: 'premium_helpers', label: 'Premium helpers', desc: 'Your local agent may ask Claude, Gemini or Grok (your own subscriptions) when it is stuck or wants a review. Only the question it writes leaves this PC', type: 'bool', val: true },
    { key: 'premium_daily', label: 'Premium questions a day', desc: 'Most questions the agents may ask premium models in one day', type: 'num', val: 60, step: 10 },
    { key: 'premium_reserve', label: 'Keep this much of my plans (%)', desc: 'Agents stop asking Claude, Gemini or Grok when only this much of your own allowance is left, until it starts again', type: 'num', val: 40, step: 5 },
    { key: 'premium_memory', label: 'Claude and Gemini memory', desc: 'What Claude Code and Gemini remember on this PC is read into memory here, for local models only. Nothing is written back', type: 'bool', val: true },
    { key: 'research_auto', label: 'Research when it matters', desc: 'Questions whose answer depends on current or checkable facts are researched on the internet before the model answers', type: 'bool', val: true },
    { key: 'search_key', label: 'Web search key', desc: 'Brave Search API key (api-dashboard.search.brave.com). Without it searches use DuckDuckGo gently plus Wikipedia and Hacker News, which can run into a human check', type: 'text', val: '' },
    { key: 'research_pages', label: 'Research: pages read', desc: 'Web pages read in full for each research question', type: 'num', val: 8, step: 1 },
    { key: 'research_chars', label: 'Research: evidence size', desc: 'Characters of matching passages the model reads (more = more thorough, slower)', type: 'num', val: 22000, step: 2000 },
    { key: 'research_verify', label: 'Research: fact check', desc: 'Every researched answer is compared with its sources once more; statements the sources do not support are corrected', type: 'bool', val: true },
    { key: 'internet', label: 'Internet access', desc: 'Web search, page fetch and messages for every model and agent · off = offline tools only', type: 'bool', val: true },
    { key: 'self_modify', label: 'Self-evolution', desc: 'Agents may change Duet Matrix itself (UI, server, engines) · off: not even in the copy', type: 'bool', val: true },
    { key: 'self_lab', label: 'Lab', desc: 'Changes to Duet are made and tested in a copy, and go live only after your yes in Security · off: agents change Duet in place, snapshot first', type: 'bool', val: true },
    { key: 'admin_tools', label: 'Admin commands', desc: 'run_admin: elevated PowerShell · Windows asks you to approve each one', type: 'bool', val: true }
  ] },
  { id: 'crew', name: 'CREW & STATION', icon: 'dot', items: [
    { key: 'gear_web', label: 'Allow web gear', desc: 'All agents', type: 'bool', val: true },
    { key: 'gear_files', label: 'Allow file gear', desc: 'All agents', type: 'bool', val: true },
    { key: 'gear_cmd', label: 'Allow command gear', desc: 'All agents', type: 'bool', val: true },
    { key: 'max_pods', label: 'Max sub-agent pods', desc: 'Concurrent children', type: 'num', val: 4, step: 1 },
    { key: 'schedules', label: 'Schedules enabled', desc: 'Background tasks', type: 'bool', val: true }
  ] },
  { id: 'memory', name: 'MEMORY', icon: 'dot', items: [
    { key: 'memory_sync', label: 'Sync memory with paired Duets', desc: 'Your installations share memory over the paired link (turn it on on both PCs): each pulls the other PC\'s changes, works offline and catches up later; conflicting edits are kept for you to resolve, never overwritten', type: 'bool', val: false },
    { key: 'memory_sync_private', label: 'Sync private memory too', desc: 'Also share owner-private memory with paired Duets (only pair PCs you own) · off = shared and project memory only', type: 'bool', val: false },
    { key: 'memory_sync_every', label: 'Sync every (seconds)', desc: 'How often paired Duets are asked for changes', type: 'num', val: 60, step: 15 },
    { key: 'memory_budget', label: 'Memory per message (chars)', desc: 'How much recalled memory rides on each message and agent task', type: 'num', val: 2400, step: 200 },
    { key: 'memory_consolidate', label: 'Consolidate while idle', desc: 'Moebius loop: lived episodes become durable knowledge, linked back to the episodes that prove it (local model, only while nothing is generating)', type: 'bool', val: true },
    { key: 'memory_branches', label: 'Galaxy branches', desc: 'Memories settle into topic arms around the owner nucleus; recall brings related memories from the same arm', type: 'bool', val: true },
    { key: 'recall_depth', label: 'Recall depth', desc: 'Entries per message', type: 'num', val: 6, step: 1 },
    { key: 'fold_duplicates', label: 'Fold duplicates', desc: 'Merge near-identical', type: 'bool', val: true },
    { key: 'episodes', label: 'Store episodes', desc: 'What happened', type: 'bool', val: true },
    { key: 'remember_turns', label: 'Learn as we talk', desc: 'After every reply, durable facts, preferences and decisions from your message are stored (corrections replace the old fact)', type: 'bool', val: true },
    { key: 'working_keep', label: 'Recent turns word for word', desc: 'Older turns of a long chat ride along as a rolling summary (working memory)', type: 'num', val: 8, step: 1 },
    { key: 'skills', label: 'Store skills', desc: 'How to do it', type: 'bool', val: true },
    { key: 'privacy', label: 'Private memory', desc: 'Never sent to cloud bays or peers', type: 'bool', val: true }
  ] },
  { id: 'evolution', name: 'EVOLUTION', icon: 'dot', items: [
    { key: 'eval_daily', label: 'Blind daily evaluation', desc: 'Once a day the separate evaluator asks the loaded model fresh hidden tests (math, reasoning, code, in-context memory, tool calls, a secret canary) straight through the engine, outside memory; scores go to Security → Blind evaluator and a leaked secret blocks self-evolution from keeping changes', type: 'bool', val: false },
    { key: 'auto_evolve', label: 'Self-evolution', desc: 'Trial and keep/undo', type: 'bool', val: true },
    { key: 'eval_window', label: 'Eval window', desc: 'Answers per trial', type: 'num', val: 20, step: 1 },
    { key: 'min_gain', label: 'Minimum gain', desc: 'Else revert', type: 'num', val: 0.02, step: 0.01 },
  ] },
  { id: 'limits', name: 'LIMITS', icon: 'dot', items: [
    { key: 'daily_budget', label: 'Daily token budget', desc: 'Local model', type: 'num', val: 600000, step: 10000 },
    { key: 'max_tokens', label: 'Max reply tokens', desc: 'Hard cap', type: 'num', val: 1536, step: 64 },
    { key: 'tool_timeout', label: 'Tool timeout (s)', desc: 'Per call', type: 'num', val: 120, step: 10 },
    { key: 'retries', label: 'Stream retries', desc: 'Stalled reply', type: 'num', val: 2, step: 1 },
  ] },
  { id: 'ui', name: 'INTERFACE', icon: 'dot', items: [
    { key: 'theme', label: 'Look', desc: 'Spline looks · B default', type: 'select', val: 'b', options: ['b', 'sw', 'csw', 'otw', 'aurora', 'super', 'orbit', 'a', 'c'] },
    { key: 'density', label: 'Density', desc: 'Row height', type: 'select', val: 'comfortable', options: ['compact', 'comfortable', 'airy'] },
    { key: 'motion', label: 'Motion', desc: 'Ambient animation', type: 'bool', val: true },
    { key: 'deck3d', label: '3D backdrop', desc: 'Spline cockpit behind every page · reload to apply', type: 'bool', val: false },
    { key: 'sound', label: 'Sound cues', desc: 'Soft clicks', type: 'bool', val: false },
    { key: 'hero_city', label: 'Animated city', desc: 'Hero canvas', type: 'bool', val: true },
    { key: 'clock_24h', label: '24-hour clock', desc: 'Timestamps', type: 'bool', val: true }
  ] }
];

export const DEFAULT_SETTINGS = Object.fromEntries(MATRIX.flatMap((g) => g.items.map((i) => [i.key, i.val])));

export const ENDPOINTS = [
  { id: 'poly', name: 'PolyStrata', url: 'http://127.0.0.1:8080/v1', note: 'owner default · Qwen3.6-35B-A3B' },
  { id: 'seravex', name: 'SERAVEX', url: 'http://127.0.0.1:8090', note: 'own seed checkpoint · DMX/1' },
  { id: 'llama', name: 'llama.cpp', url: 'http://127.0.0.1:8081/v1', note: 'GGUF · exact token counts' },
  { id: 'lmstudio', name: 'LM Studio', url: 'http://127.0.0.1:1234/v1', note: 'desktop · easy' },
  { id: 'vllm', name: 'vLLM', url: 'http://127.0.0.1:8000/v1', note: 'GPU · safetensors' }
];

export const SAMPLE_THREAD = [
  {
    id: 't1', role: 'user', text: 'Build me a small todo CLI in Node, with tests.',
    at: '09:38'
  },
  {
    id: 't2', role: 'ai', lane: 'A', model: 'Qwen3.8-Flash-Next', color: 'var(--cyan)', tokens: 212, ms: 1840,
    text: "Built it and ran the tests.\n\n**Files**\n- `todo.js` — add, list, done, remove\n- `test.js` — 12 tests\n\n```text\n$ node test.js\n# 12 passed, 0 failed\n```\n\n| command | does |\n|---|---|\n| `add <text>` | adds a task |\n| `list` | shows tasks |\n| `done <n>` | marks one done |\n\nNow handing the docs to my **writer** agent…",
    at: '09:39'
  },
  {
    id: 't3', role: 'ai', lane: 'B', model: 'GLM 5.3 Flash', color: 'var(--magenta)', tokens: 96, ms: 1120,
    text: "Reviewed the run. The CLI is fine, but `remove` should refuse an out-of-range index instead of silently doing nothing.\n\n**Verdict:** ship after that one fix.",
    at: '09:39'
  }
];

export const DEBATE_LINE = 'Local alone · 2 lanes · judge off';
