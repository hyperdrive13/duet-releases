/* Matrix (left rail): one grid for how the local model and Duet's internals behave.
   Rows are settings, grouped; sampling rows have a column per role (Head = replies and agents, Background =
   reflection, titles, summaries); everything else has one value. Blank = default. Each row says when a change takes
   effect. Search, group filter, changed-only, per-cell reset, save, save-and-restart, export and import.
   Uses app.js globals ($, esc, api, state, toast). Top-level names start with "mx". */
'use strict';

const mxDlg = $('#matrixDlg');
const MX_ROLES = [['head', 'Head', 'replies, tools and agents'], ['background', 'Background', 'reflection, titles, summaries']];
const NEXT = 'next reply';
const RESTART = 'restart model';
const AT_START = 'next Duet start';
const sel = (...o) => o; // choice lists

/* [group, path, label, type, default, effect, hint, choices]  type: number | int | bool | text | select | json */
const MX_ROWS = [
  ['Model & server', 'localCtx', 'Context length (tokens)', 'int', 32768, RESTART, 'How much the model can read at once (both slots share it with kv-unified).'],
  ['Model & server', 'llamaSlots', 'Server slots', 'int', 2, RESTART, 'Parallel slots; background jobs use the second.'],
  ['Model & server', 'localBatch', 'Batch size', 'int', '', RESTART, 'Prompt tokens processed per batch. Default: 8192 with 64 GB of RAM or more, else 512.'],
  ['Model & server', 'localUbatch', 'Micro-batch size', 'int', 2048, RESTART, 'Physical batch on the GPU.'],
  ['Model & server', 'localThreads', 'CPU threads', 'int', Math.max(1, Math.floor((navigator.hardwareConcurrency || 8) / 2)), RESTART, 'Default: half the CPU threads.'],
  ['Model & server', 'localFlashAttn', 'Flash attention', 'select', 'on', RESTART, 'Faster attention with less memory.', sel('on', 'off', 'auto')],
  ['Model & server', 'localKvType', 'KV cache type', 'select', 'f16', RESTART, 'f16 keeps full quality; q8_0 halves the memory.', sel('f16', 'q8_0', 'q4_0', 'bf16')],
  ['Model & server', 'localMlock', 'Lock model in RAM', 'bool', '', RESTART, 'Stops Windows paging the model out. Default: on with 64 GB of RAM or more, else off.'],
  ['Model & server', 'localVision', 'Load vision', 'bool', true, RESTART, 'Load the model\'s image reader when it has one.'],
  ['Model & server', 'localAutoLoad', 'Load when Duet starts', 'bool', false, AT_START, 'The model is ready as soon as Duet opens.'],
  ['Model & server', 'localManualStart', 'Only start it myself', 'bool', true, NEXT, 'On: the model starts only when you press Power (or Load / speed test). Titles, suggestions, the memory loop and recall never start it, and after you turn it off (or the keep-loaded time ends) it stays off. Off: anything that needs it starts it.'],
  ['Model & server', 'releaseOnQuit', 'Unload when Duet closes', 'bool', true, NEXT, 'Frees the GPU when Duet closes.'],
  ['Model & server', 'localTools', 'Tool access', 'select', 'full', NEXT, 'full = acts on its own; ask = you approve each command; off = no tools.', sel('full', 'ask', 'off')],
  ['Agent behaviour', 'agentMaxSteps', 'Tool steps per answer', 'int', 0, NEXT, 'Tool calls the head model may make for one answer. 0 = unlimited (it stops by itself after 15 failures in a row).'],
  ['Agent behaviour', 'subAgentSteps', 'Tool steps per sub-agent', 'int', 0, NEXT, 'Limit for each agent run. 0 = the default of 25 (a worker always has a limit).'],
  ['Tool galaxy', 'galaxyMode', 'How tools are reached', 'select', 'galaxy', NEXT, 'galaxy = a small core orbit is declared and every other tool (and every tool the model forges) is reached through the galaxy tool, so the toolset grows without limit. flat = every tool declared on every request.', sel('galaxy', 'flat')],
  ['Tool galaxy', 'galaxyGrow', 'Grow by itself', 'bool', true, NEXT, 'Every few answers, if tools kept failing or the same steps keep repeating, the model forges a new tool in the background. Self-grown tools nobody uses retire after two weeks.'],
  ['Tool galaxy', 'galaxyGrowEvery', 'Growth check every N answers', 'int', 6, NEXT, 'How often it considers growing a new tool.'],
  ['Tool galaxy', 'galaxyPinMax', 'Stars gravity may pull in', 'int', 6, NEXT, 'How many often-used outer tools are moved into the declared core orbit automatically.'],
  ['Tool galaxy', 'galaxyHalfLifeDays', 'Gravity half-life (days)', 'int', 7, NEXT, 'How fast the pull of a tool fades when it is not used.'],
  ['Agent behaviour', 'localAutoContinue', 'Never run out of tokens', 'bool', true, NEXT, 'A reply that reaches the length limit continues where it stopped, as one answer. With the Möbius fold, compaction and trimming, a conversation never runs out of context either.'],
  ['Agent behaviour', 'localMaxContinues', 'Continuations per answer', 'int', 1000, NEXT, ''],
  ['Agent behaviour', 'localStallSec', 'Stall timeout (seconds)', 'int', 300, NEXT, 'A local reply that produces nothing for this long is stopped, the server restarted and the step retried once (at least 15 minutes for the first token). 0 = off.'],
  ['Agent behaviour', 'liveUi', 'Live UI patches', 'bool', true, NEXT, 'The head model can restyle and extend Duet\'s window live (duet_ui). Ctrl+Shift+Alt+U switches every patch off.'],
  ['Agent behaviour', 'localSelfCheck', 'Self-check before answering', 'bool', true, NEXT, 'It questions its draft (against its real action log) before you see it.'],
  ['Agent behaviour', 'selfCheckSteps', 'Self-check tool steps', 'int', 15, NEXT, 'Tool calls the self-check may use.'],
  ['Agent behaviour', 'localReflect', 'Reflect on what it learns', 'bool', true, NEXT, 'Every few replies it notes what it learned about you.'],
  ['Agent behaviour', 'localReflectEvery', 'Reflect every N replies', 'int', 5, NEXT, ''],
  ['Agent behaviour', 'compactRatio', 'Compact history at (share of context)', 'number', 0.5, NEXT, 'History is summarised once it fills this share.'],
  ['Agent behaviour', 'compactKeep', 'Messages kept word for word', 'int', 4, NEXT, 'Newest messages kept when compacting.'],
  ['Agent behaviour', 'historyClip', 'Characters kept per message', 'int', 8000, NEXT, ''],
  ['Agent behaviour', 'recapChars', 'Catch-up size in long chats (chars)', 'int', 24000, NEXT, 'How much of a long chat a model gets when it joins it.'],
  ['Memory', 'memoryMode', 'Memory mode', 'select', 'recall', NEXT, 'recall = core memories always, the rest recalled per message; full = every memory every time.', sel('recall', 'full')],
  ['Memory', 'chatDeleteToMemory', 'Keep key points of deleted chats', 'bool', true, NEXT, 'Deleting a chat first compresses its facts, decisions, preferences and fixes into one memory (local model if loaded, else Claude).'],
  ['Memory', 'memoryRecallK', 'Memories recalled per message', 'int', 6, NEXT, ''],
  ['Memory', 'memoryRecallPasses', 'Recall passes: 1 direct, 2 adds linked context, 3 adds contradicting memories', 'int', 3, NEXT, ''],
  ['Memory', 'memoryRecallBytes', 'Recall size (bytes)', 'int', 6000, NEXT, ''],
  ['Memory', 'contextBudgetBig', 'Memory briefing size (bytes)', 'int', 90000, NEXT, 'Local, Claude, ChatGPT and Grok.'],
  ['Memory', 'contextBudget', 'Gemini briefing size (bytes)', 'int', 20000, NEXT, ''],
  ['Memory', 'memoryHalfLifeDays', 'Unused memory half-life (days)', 'int', 30, NEXT, ''],
  ['Memory', 'memoryLoop', 'Background memory loop', 'bool', true, NEXT, 'Distils skills, folds duplicates, commits the brain.'],
  ['Memory', 'memoryLoopEvery', 'Loop every N replies', 'int', 3, NEXT, ''],
  ['Memory', 'memoryCrossing', 'Share proven memories with every model', 'bool', true, NEXT, ''],
  ['Memory', 'memoryCap', 'Memory cap', 'int', 400, NEXT, 'Above this, the weakest are marked #fading.'],
  ['Evolution', 'curiosityAuto', 'Curiosity proposals', 'select', 'propose', NEXT, 'Propose: once a day the best gap it finds in its own records (repeated failures, contradictions, stale facts, missing tools) becomes an objective, which runs while the model is on and Duet is idle. Off: gaps are only listed in the Galaxy.', sel('propose', 'off')],
  ['Evolution', 'experimentThreshold', 'Experiment success threshold (%)', 'int', 97, NEXT, 'Measured success an experiment needs before it moves from experimental to beta or beta to stable. The security, integrity and critical checks must pass regardless.'],
  ['Evolution', 'releaseChannel', 'Release channel', 'select', 'stable', NEXT, 'Which experiment stages are switched on: stable only, beta and stable, or everything including experimental.', sel('stable', 'beta', 'experimental')],
  ['Evolution', 'identityMaturityDays', 'Identity maturity (days)', 'int', 30, NEXT, 'Meaningful days (three or more replies) before its identity counts as mature; consistent behaviour is needed too.'],
  ['Notifications', 'notifyLevel', 'Interrupt me for', 'select', 'normal', NEXT, 'The least important background news that shows a notification right away (objectives finished, experiments promoted, names chosen). The rest waits for the digest. Critical news (emergency stop, an update rolled back) always shows.', sel('low', 'normal', 'high', 'off')],
  ['Notifications', 'notifyQuietStart', 'Quiet hours start', 'text', '22:00', NEXT, 'From this time only critical news interrupts (24-hour HH:MM).'],
  ['Notifications', 'notifyQuietEnd', 'Quiet hours end', 'text', '07:00', NEXT, ''],
  ['Notifications', 'notifyMaxPerHour', 'Notifications per hour', 'int', 3, NEXT, 'More than this in an hour wait for the digest.'],
  ['Notifications', 'notifyDigestMin', 'Digest every (minutes)', 'int', 120, NEXT, 'Waiting news is summed up in one notification this often (not during quiet hours).'],
  ['Memory', 'contextBudgetTokens', 'Context per message (tokens)', 'int', 4000, NEXT, 'What goes with each message besides the message: recalled memories, private memories, the open plan, matching failure lessons and world facts, in that order of priority, until this budget is used.'],
  ['Memory', 'memoryMobius', 'Inverted Möbius fold', 'bool', true, NEXT, 'Each finished local task folds into a compact entry at the end of the cached prefix, instead of the raw exchange: the next message reads only the new fold and itself, so replies start sooner and long chats stay small.'],
  ['Memory', 'memoryFoldChars', 'Fold size (characters of the answer)', 'int', 3000, NEXT, ''],
  ['Memory', 'memoryHelix', 'Double helix (episodic strand)', 'bool', true, NEXT, 'Every finished turn becomes an episode, base-paired with the memories it recalled, used or wrote. Recall walks both strands and across the pairs.'],
  ['Memory', 'memoryHelixEpisodesK', 'Episodes per message', 'int', 3, NEXT, 'Matching earlier episodes shown to the model, and crossed to their paired memories.'],
  ['Memory', 'memoryHelixCap', 'Episodes kept', 'int', 3000, NEXT, 'The oldest go, with their pairs.'],
  ['Memory', 'memoryHelixConsolidate', 'Consolidate episodes into memories', 'bool', true, NEXT, 'The loop pass writes lasting facts from unpaired episodes as new memories (local model).'],
  ['Local engine', 'polystrataDir', 'PolyStrata folder', 'text', '', RESTART, 'Used when Models → Server type is PolyStrata. Duet runs terminal\\run-*.bat from here when you turn the local model on.'],
  ['Local engine', 'strataPath', 'Strata program', 'text', '', NEXT, 'Used when Models → Server type is Strata: the strata.cmd Duet runs (blank = %LOCALAPPDATA%\\Strata\\terminal\\current\\bin\\strata.cmd). Model to use = a saved Strata preset.'],
  ['Local engine', 'polystrataRun', 'Run script', 'text', '', RESTART, 'Blank = the newest run-*.bat setup wrote.'],
  ['Local engine', 'polystrataPort', 'Port', 'int', 0, RESTART, '0 = a free port chosen at startup (never 8080, which the original Duet uses).'],
  ['Local engine', 'polystrataStartSec', 'Start timeout (s)', 'int', 900, NEXT, 'A first load of a big MoE reads tens of GB from disk.'],
  ['Local engine', 'polystrataThreads', 'CPU threads (experts in RAM)', 'int', 10, RESTART, 'Context, KV cache type, slots and mlock come from Model & server above.'],
  ['Local engine', 'polystrataPromptBatch', 'Prompt batch', 'int', 2048, RESTART, 'Prompt tokens read at a time.'],
  ['Hand-off', 'failover', 'Hand off automatically', 'bool', true, NEXT, 'Paid models near their limit pass work to the local model.'],
  ['Hand-off', 'handoffAt.claude', 'Claude hands off at (%)', 'int', 90, NEXT, '0 = only when it really runs out.'],
  ['Hand-off', 'handoffAt.gemini', 'Gemini hands off at (%)', 'int', 90, NEXT, ''],
  ['Hand-off', 'handoffAt.chatgpt', 'ChatGPT hands off at (%)', 'int', 90, NEXT, ''],
  ['Hand-off', 'handoffAt.grok', 'Grok hands off at (%)', 'int', 90, NEXT, ''],
  ['Hand-off', 'compactChars', 'Brief written above (chars)', 'int', 12000, NEXT, 'Shorter chats are handed over word for word.'],
  ['Hand-off', 'capacityCooldownMin', 'Skip a model after a limit error (min)', 'int', 60, NEXT, ''],
  ['Hand-off', 'limitWarnPct', 'First limit warning at (%)', 'int', 80, NEXT, ''],
  ['Identity', 'nameMinDays', 'Name: at least days together', 'int', 7, NEXT, 'It chooses its own name over time; never sooner than this.'],
  ['Identity', 'nameMinReplies', 'Name: at least replies', 'int', 30, NEXT, 'Plus a random 0–20 more.'],
  ['Evolution', 'evolve', 'Self-evolution', 'select', 'auto', NEXT, 'auto = it reviews itself every few answers; tool = only when it decides to mid-answer.', sel('auto', 'tool', 'off')],
  ['Evolution', 'evolveEvery', 'Evolution pass every N answers', 'int', 6, NEXT, ''],
  ['Evolution', 'evolveTrial', 'Answers a change is measured over', 'int', 8, NEXT, 'Then it is kept, or undone if the score fell.'],
  ['Evolution', 'evolveEvalGate', 'Independent evaluator decides', 'bool', true, NEXT, 'A rule or sampling change is kept only if the same fresh tests score no worse with it than without (measured while the model is on and Duet is idle). Off: the behaviour score alone decides.'],
  ['Evolution', 'cognitionCycle', 'Inverted Möbius cognition', 'select', 'off', NEXT, 'auto = only where measurements show it helps (critical requests get it until there is evidence; run the comparison in the Galaxy). on = always for deep and critical requests. Deep and critical requests (decided by code) get a forward pass before acting and an inverted pass after the draft (opposite assumptions, contradicting evidence, overlooked failures, simpler paths, specialist views). Costs extra model calls: compare it with direct answers in the Galaxy first.', sel('off', 'auto', 'on')],
  ['Evolution', 'evaluatorDaily','Daily evaluator run', 'bool', true, NEXT, 'Once a day, while the model is on and Duet is idle, fresh tests measure it (history in the Galaxy).'],
  ['Evolution', 'evaluatorThink', 'Evaluator answers with thinking', 'bool', false, NEXT, 'Off: each test item is answered directly. On: the model thinks first, which can take thousands of tokens per item and keep the engine busy for hours. Runs with a different setting are not comparable.'],
  ['Evolution', 'evaluatorMaxTokens', 'Evaluator token cap per answer', 'int', 1024, NEXT, 'The most tokens one evaluator answer may use. The same cap for every run keeps them comparable.'],
  ['Evolution', 'updateEvalRollback', 'Roll back updates that measure worse', 'bool', true, NEXT, 'After a self-update the evaluator measures the new version against the last run before it; a regression beyond chance restores the previous version.'],
  ['Evolution', 'objectivesAuto', 'Objectives run by themselves', 'bool', true, NEXT, 'While the model is on and Duet is idle, the next objective gets a working session (checkpoints survive restarts).'],
  ['Evolution', 'objectivesModelStart', 'Model-created objectives start without approval', 'bool', true, NEXT, 'Off: an objective the model creates waits until an owner approves it in the Galaxy.'],
  ['Resources', 'bgTargetActive', 'Background budget while you use Duet (%)', 'int', 10, NEXT, 'Share of the last 10 minutes background work (evaluator, objectives, self-evolution) may run while you are using Duet. A workload target, not exact.'],
  ['Resources', 'bgTargetIdle', 'Background budget when idle (%)', 'int', 100, NEXT, ''],
  ['Resources', 'backgroundModelSlots', 'Model slots for background work', 'int', 1, NEXT, 'How many background model requests (reflection, memory loop, evaluator, curiosity, titles) may run at once. Keep it below the engine\'s parallel slots so your next message never waits: with two slots and two background requests, the first token took 8.8 s instead of 0.12 s. 0 = no limit.'],
  ['Resources', 'crashRestart', 'Start Duet again after a crash', 'bool', true, NEXT, 'A small watcher outside Duet starts it again when it ends without a clean quit (at most 3 times in 10 minutes), with the model switched on if it was on. Quitting Duet yourself never restarts it. Log: watchdog.log in the Duet data folder.'],
  ['Resources', 'helperEnabled', 'CPU helper model', 'bool', true, NEXT, 'A small model of the same family runs on the processor while the main model is on, and takes light background work (titles, summaries, reflection, memory passes) so the graphics card stays free for you. The evaluator and experiments always use the main model. Measured: the main model kept about 72% of its speed while the helper generated, against about 59% with a second background request on the graphics card.'],
  ['Resources', 'helperModel', 'Helper model', 'text', '', NEXT, 'A downloaded GGUF (its name in Models). Smaller is faster on the processor. Blank = Duet\'s default helper (Qwen3.5 4B heretic); turn the helper off with helperEnabled.'],
  ['Resources', 'helperThreadsBatch', 'Helper prompt-reading threads', 'int', 4, NEXT, 'Threads for reading the prompt (compute-bound), at least the CPU threads above. Measured: 2 threads read about 30 tokens/s.'],
  ['Resources', 'helperThreads', 'Helper CPU threads', 'int', 4, NEXT, 'Measured on a 10-core CPU: 2 threads 6.6 tok/s, 4 threads 8.1, 8 threads 8.3 (and slower main model). Memory bandwidth is the limit, not cores.'],
  ['Resources', 'helperCtx', 'Helper context (tokens)', 'int', 16384, NEXT, 'Longer requests go to the main model.'],
  ['Resources', 'duoMode', 'Duo review (both local models)', 'select', 'deep', NEXT, 'After the main model drafts an answer, the CPU helper reviews it and lists concrete problems; the main model checks each point (with tools if needed), fixes the real ones and the helper looks again, back and forth. The main model always writes the answer. deep = requests with code, several steps or more than a quick question; always = every answer (each round adds about half a minute to a minute); off = never.', sel('off', 'deep', 'always')],
  ['Resources', 'duoRounds', 'Duo review rounds', 'int', 2, NEXT, 'At most this many review-and-revise rounds; it stops sooner when the helper finds nothing more to fix.'],
  ['Resources', 'helperYieldSec', 'Helper waits for your answer (s)', 'int', 120, NEXT, 'While you are getting an answer the helper waits (it shares memory bandwidth with the main model), at most this long.'],
  ['Resources', 'bgActiveMin', 'Counts as using Duet for (min)', 'int', 5, NEXT, 'After your last message.'],
  ['Resources', 'bgMinFreeRamGB', 'Pause background work below free RAM (GB)', 'int', 4, NEXT, ''],
  ['Resources', 'bgMaxGpuTempC', 'Pause background work at GPU temperature (°C)', 'int', 85, NEXT, 'Read with nvidia-smi where it exists.'],
  ['Resources', 'workerMaxConcurrent', 'Sub-agents at once', 'int', 2, NEXT, 'Across all chats; they share one engine. More wait for a slot.'],
  ['Resources', 'workerMaxPerTurn', 'Sub-agents per answer', 'int', 6, NEXT, ''],
  ['Resources', 'workerMinutes', 'Time budget per sub-agent (min)', 'int', 20, NEXT, 'Stopped when it runs out; the answer continues with what it has.'],
  ['Evolution', 'evolveEvalN','Evaluator tests per trial', 'int', 30, NEXT, 'Run twice (without and with the change). Fewer than 30 cannot show a difference beyond chance.'],
  ['Evolution', 'evolveCode', 'Code changes', 'select', 'ask', NEXT, 'ask = only when you press Run now (nothing it wrote runs without you); idle = by themselves when Duet is idle.', sel('ask', 'idle', 'off')],
  ['Evolution', 'evolveAutonomous', 'Full autonomy', 'bool', true, NEXT, 'While the model is loaded and you are idle, it reviews and improves itself on its own, web research included.'],
  ['Evolution', 'evolveReviewMin', 'Minutes between self-reviews', 'int', 60, NEXT, ''],
  ['Evolution', 'evolveIdleMin', 'Idle minutes before it works on itself', 'int', 10, NEXT, 'Code changes and self-reviews wait until you have been idle this long.'],
  ['Evolution', 'evolveCodePerDay', 'Code changes it starts per day', 'int', 4, NEXT, ''],
  ['Evolution', 'evolveCountSelf', 'Score its self-evolution runs', 'bool', true, NEXT, 'Its own reviews and code changes count towards its score and trials, not only answers to you.'],
  ['Evolution', 'evolveTeachers', 'Teachers review', 'bool', true, NEXT, 'Claude, Gemini and ChatGPT (whichever are signed in and switched on) review how the local model is doing and give it rules, settings, skills and code goals. Each change is a trial, kept only if the score holds.'],
  ['Evolution', 'evolveTeachersHours', 'Hours between teachers reviews', 'int', 6, NEXT, 'Only while you are idle. Each review uses a little of your Claude / ChatGPT / Gemini plan.'],
  ['Cloud models', 'claudeFullAccess', 'Claude: full access', 'bool', true, NEXT, 'Works like Claude Code in a terminal: edits files, runs commands and downloads without asking. Off: Settings → Permissions decides (e.g. Ask me).'],
  ['Cloud models', 'geminiFullAccess', 'Gemini: full access', 'bool', true, NEXT, 'Works like agy in a terminal, with every tool permission approved.'],
  ['Cloud models', 'chatgptFullAccess', 'ChatGPT: full access', 'bool', true, NEXT, 'Codex runs commands without approval prompts or its sandbox, as in a terminal. Off: Settings → Permissions decides.'],
  ['Cloud models', 'grokFullAccess', 'Grok: full access', 'bool', true, NEXT, 'Grok Build\'s permission requests are approved. Off: Settings → Permissions decides (Ask me asks in the chat).'],
  ['Self-update', 'duetSourceDir', 'Duet source folder', 'text', '', NEXT, 'Blank = Documents\\Duet-Matrix-build. app is the self-edit repo (branch self-edit), playground is where the model edits, tests and live-checks before promoting.'],
  ['Self-update', 'updateHelperReview', 'Helper reviews every update', 'bool', true, NEXT, 'Before an update installs, the CPU helper model reads the change and lists concrete problems. Its points hold the update until the main model has checked them (fixed and built again, or judged wrong). Off: the tests alone decide.'],
  ['Self-update', 'updateLive', 'Live updates for the window', 'bool', true, NEXT, 'An update that changes only the window (screens, panels, the phone page) applies live: the window reloads, Duet keeps running and the models stay on. Changes to the engine still restart Duet when it is idle. If a live window does not load, the previous one comes back by itself.'],
  ['Self-update', 'selfUpdatePush', 'Push healthy updates to GitHub', 'bool', true, NEXT, 'After a self-update comes up healthy, push it to the fork. Held back if it adds a token, an email or your user folder.'],
  ['Self-update', 'selfUpdateRemote', 'Git remote to push to', 'text', 'origin', NEXT, 'The remote in the source folder\'s git repo (origin = your fork).'],
  ['Self-update', 'selfUpdateBranch', 'Branch to push to', 'text', 'self-edit', NEXT, ''],
];

const mx = { rows: [], vals: {}, orig: {}, req: [], flags: null, group: 'All', q: '', changedOnly: false };
const mxGet = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

function mxBuild() {
  const s = state.settings || {};
  mx.rows = [];
  for (const r of mx.req) mx.rows.push({ group: 'Sampling', key: r[1], label: r[1], sub: r[0], type: r[2] === 'int' ? 'int' : r[2], def: '', effect: NEXT, hint: r[3], roles: true });
  for (const [group, key, label, type, def, effect, hint, choices] of MX_ROWS) mx.rows.push({ group, key, label, type, def, effect, hint, choices });
  // llama-server options you have set, plus a row to add one.
  for (const [k, v] of Object.entries(s.llamaFlags || {})) mx.rows.push({ group: 'Server options', key: `llamaFlags.${k}`, label: k, type: typeof v === 'boolean' ? 'bool' : 'text', def: '', effect: RESTART, hint: mx.flags?.find((f) => f.key === k)?.desc || '', flag: true });
  mx.vals = {};
  for (const r of mx.rows) {
    if (r.roles) for (const [role] of MX_ROLES) mx.vals[`llamaRequest.${role}.${r.key}`] = mxGet(s, `llamaRequest.${role}.${r.key}`) ?? '';
    else {
      let v = mxGet(s, r.key);
      if (r.key.startsWith('handoffAt.') && (v == null || v === '')) v = '';
      mx.vals[r.key] = v ?? '';
    }
  }
  mx.orig = { ...mx.vals };
}

function mxCell(path, r) {
  const v = mx.vals[path];
  const changed = String(v) !== String(mx.orig[path]);
  const set = v !== '' && v != null;
  let input;
  if (r.type === 'bool') {
    input = `<select data-mx="${esc(path)}"><option value="">Default${r.def !== '' ? ` (${r.def ? 'on' : 'off'})` : ''}</option><option value="true"${v === true || v === 'true' ? ' selected' : ''}>On</option><option value="false"${v === false || v === 'false' ? ' selected' : ''}>Off</option></select>`;
  } else if (r.type === 'select') {
    input = `<select data-mx="${esc(path)}"><option value="">Default (${esc(r.def)})</option>${r.choices.map((c) => `<option${String(v) === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>`;
  } else {
    const shown = typeof v === 'object' && v !== null ? JSON.stringify(v) : v;
    input = `<input data-mx="${esc(path)}" ${r.type === 'int' || r.type === 'number' ? 'type="number" step="any"' : 'type="text" spellcheck="false"'} value="${esc(shown)}" placeholder="${esc(r.def === '' ? 'default' : r.def)}" />`;
  }
  return `<td class="mx-cell${set ? ' set' : ''}${changed ? ' changed' : ''}">${input}${set ? `<button type="button" class="mx-reset" data-reset="${esc(path)}" title="Back to default">↺</button>` : ''}</td>`;
}

function mxRender() {
  const q = mx.q.toLowerCase();
  const groups = ['All', ...new Set(mx.rows.map((r) => r.group))];
  $('#mxGroups').innerHTML = groups.map((g) => `<button type="button" data-group="${esc(g)}" class="${g === mx.group ? 'active' : ''}">${esc(g)}</button>`).join('');
  const rows = mx.rows.filter((r) => {
    if (mx.group !== 'All' && r.group !== mx.group) return false;
    if (q && !`${r.group} ${r.sub || ''} ${r.label} ${r.key} ${r.hint}`.toLowerCase().includes(q)) return false;
    if (mx.changedOnly) {
      const paths = r.roles ? MX_ROLES.map(([role]) => `llamaRequest.${role}.${r.key}`) : [r.key];
      if (!paths.some((p) => mx.vals[p] !== '' && mx.vals[p] != null)) return false;
    }
    return true;
  });
  let last = '';
  const body = rows.map((r) => {
    const ps = (state.settings || {}).localKind === 'polystrata';
    const note = ps && r.group === 'Server options' ? '<small class="mx-gnote">llama.cpp only: PolyStrata is your engine now</small>'
      : ps && r.group === 'Local engine' ? '<small class="mx-gnote on">in use</small>' : '';
    const head = r.group + (r.sub ? ` · ${r.sub}` : '') !== last ? `<tr class="mx-group"><th colspan="4">${esc(r.group)}${r.sub ? ` · ${esc(r.sub)}` : ''}${note}</th></tr>` : '';
    last = r.group + (r.sub ? ` · ${r.sub}` : '');
    const cells = r.roles ? MX_ROLES.map(([role]) => mxCell(`llamaRequest.${role}.${r.key}`, r)).join('') : mxCell(r.key, r).replace('<td class="mx-cell', '<td colspan="2" class="mx-cell');
    return `${head}<tr><td class="mx-name"><b>${esc(r.label)}</b>${r.roles || r.flag ? '' : ` <code>${esc(r.key)}</code>`}${r.hint ? `<small>${esc(r.hint)}</small>` : ''}</td>${cells}<td class="mx-effect">${esc(r.effect)}</td></tr>`;
  }).join('');
  $('#mxBody').innerHTML = body || '<tr><td colspan="4" class="mx-empty">Nothing matches.</td></tr>';
  $('#mxHead').innerHTML = rows.some((r) => r.roles)
    ? '<th>Setting</th><th>Head <small>replies, tools, agents</small></th><th>Background <small>reflection, titles, summaries</small></th><th>Takes effect</th>'
    : '<th>Setting</th><th colspan="2">Value</th><th>Takes effect</th>';
  $('#mxCount').textContent = `${rows.length} settings`;
  mxDirtyCount();
  if (typeof seRender === 'function') void seRender(mx.group);
}
function mxDirtyCount() {
  const n = Object.keys(mx.vals).filter((k) => String(mx.vals[k]) !== String(mx.orig[k])).length;
  $('#mxDirty').textContent = n ? `${n} unsaved change${n === 1 ? '' : 's'}` : '';
  $('#mxSave').classList.toggle('primary', !!n);
}
/** Redraws one cell after its value changed. Rebuilding the whole table on each change destroyed the field you were
 *  tabbing or clicking into, so that click was lost. */
function mxRedrawCell(path, td) {
  const r = mx.rows.find((x) => path === x.key || (path.endsWith(`.${x.key}`) && x.roles));
  if (!r || !td) return mxRender();
  const tmp = document.createElement('tbody');
  tmp.innerHTML = `<tr>${mxCell(path, r)}</tr>`;
  const cell = tmp.querySelector('td');
  if (td.colSpan > 1) cell.colSpan = td.colSpan;
  td.replaceWith(cell);
  mxDirtyCount();
}

function mxCoerce(path, raw) {
  const r = mx.rows.find((x) => path === x.key || path.endsWith(`.${x.key}`) && x.roles);
  if (raw === '' || raw == null) return '';
  if (r?.type === 'bool') return raw === 'true' || raw === true;
  if (r?.type === 'int' || r?.type === 'number') { const n = Number(raw); return Number.isFinite(n) ? n : raw; }
  if (r?.flag) return raw === 'true' ? true : raw === 'false' ? false : raw;
  return raw;
}

/** The settings patch for what changed. Blank = default: sampling fields and server options are removed, other settings are sent as null so the main process restores its own default. */
function mxPatch() {
  const s = state.settings || {};
  const patch = {};
  const nested = { llamaRequest: JSON.parse(JSON.stringify(s.llamaRequest || { head: {}, background: {} })), llamaFlags: { ...(s.llamaFlags || {}) }, handoffAt: { ...(s.handoffAt || {}) } };
  const touched = new Set();
  let restart = false;
  for (const [p, v] of Object.entries(mx.vals)) {
    if (String(v) === String(mx.orig[p])) continue;
    const row = mx.rows.find((x) => p === x.key || (x.roles && p.endsWith(`.${x.key}`)));
    if (row?.effect === RESTART) restart = true;
    const parts = p.split('.');
    if (parts[0] in nested) {
      touched.add(parts[0]);
      let o = nested[parts[0]];
      for (const k of parts.slice(1, -1)) o = o[k] ||= {};
      const leaf = parts[parts.length - 1];
      if (v === '') delete o[leaf]; else o[leaf] = v;
    } else patch[p] = v === '' ? null : v; // null: Duet's own default (src/store.js), which can depend on this PC
  }
  for (const k of touched) patch[k] = nested[k];
  return { patch, restart };
}

async function mxSave(restartNow) {
  const { patch, restart } = mxPatch();
  if (!Object.keys(patch).length) return toast('Nothing changed.');
  state.settings = await api.setSettings(patch);
  mxBuild();
  mxRender();
  if (restartNow && restart) {
    try { await api.control.restart(); toast('Saved, and the model restarted with the new settings.'); } catch (e) { toast(String(e.message || e)); }
  } else toast(restart ? 'Saved. Server settings apply when the model next loads, or use Save and restart model.' : 'Saved. Applies from the next reply.');
}

async function openMatrix() {
  if (!mxDlg.open) mxDlg.showModal();
  state.settings = await api.getSettings();
  if (!mx.req.length || !mx.flags) {
    try { const c = await api.control.catalog(); mx.req = c.request || []; mx.flags = c.flags || []; } catch { mx.req = mx.req || []; }
  }
  mxBuild();
  mxRender();
  const dl = $('#mxFlagList');
  if (dl && mx.flags) dl.innerHTML = mx.flags.filter((f) => !f.removed && !f.managed).map((f) => `<option value="${esc(f.key)}">${esc(f.desc.slice(0, 80))}</option>`).join('');
}

$('#openMatrix').onclick = openMatrix;
/** Opens the Matrix at one group (the Galaxy view links here). */
window.openMatrixAt = async (group) => { await openMatrix(); if (group) { mx.group = group; mxRender(); } };
$('#closeMatrix').onclick = () => mxDlg.close();
$('#mxSearch').oninput = (e) => { mx.q = e.target.value.trim(); mxRender(); };
$('#mxChanged').onchange = (e) => { mx.changedOnly = e.target.checked; mxRender(); };
$('#mxGroups').onclick = (e) => { const b = e.target.closest('[data-group]'); if (b) { mx.group = b.dataset.group; mxRender(); } };
$('#mxSave').onclick = () => mxSave(false);
$('#mxSaveRestart').onclick = () => mxSave(true);
mxDlg.addEventListener('change', (e) => {
  const el = e.target.closest('[data-mx]');
  if (!el) return;
  mx.vals[el.dataset.mx] = mxCoerce(el.dataset.mx, el.value.trim());
  mxRedrawCell(el.dataset.mx, el.closest('td'));
});
mxDlg.addEventListener('click', (e) => {
  const r = e.target.closest('[data-reset]');
  if (r) { mx.vals[r.dataset.reset] = ''; mxRedrawCell(r.dataset.reset, r.closest('td')); }
});
$('#mxAddFlag').onclick = () => {
  const k = $('#mxFlagName').value.trim();
  if (!/^--?[a-z0-9-]+$/i.test(k)) return toast('Type a llama-server option such as --top-k.');
  const key = `llamaFlags.${k}`;
  if (!mx.rows.some((r) => r.key === key)) mx.rows.push({ group: 'Server options', key, label: k, type: 'text', def: '', effect: RESTART, hint: mx.flags?.find((f) => f.key === k)?.desc || '', flag: true });
  mx.vals[key] ??= '';
  mx.orig[key] ??= '';
  $('#mxFlagName').value = '';
  mx.group = 'Server options';
  mxRender();
};
$('#mxExport').onclick = async () => {
  const s = state.settings || {};
  const out = {};
  for (const r of mx.rows) if (!r.roles) { const v = mxGet(s, r.key); if (v !== undefined) out[r.key] = v; }
  out.llamaRequest = s.llamaRequest || {};
  await navigator.clipboard.writeText(JSON.stringify(out, null, 1));
  toast('Matrix copied to the clipboard as JSON.');
};
$('#mxImport').onclick = async () => {
  const text = await askText('Paste a Matrix JSON (from Export):', '', { multiline: true, ok: 'Import', placeholder: '{ … }' });
  if (!text) return;
  let j;
  try { j = JSON.parse(text); } catch { return toast('That is not valid JSON.'); }
  for (const [k, v] of Object.entries(j)) {
    if (k === 'llamaRequest') { for (const [role] of MX_ROLES) for (const [f, fv] of Object.entries(v?.[role] || {})) mx.vals[`llamaRequest.${role}.${f}`] = fv; continue; }
    if (k in mx.vals) mx.vals[k] = v;
  }
  mxRender();
  toast('Imported: check the changes, then Save.');
};

// The result of the model's last self-update, shown once after Duet restarts.
api.onTurnEvent((ev) => {
  if (ev.type !== 'self-update-result' || typeof toast !== 'function') return;
  const r = ev.result || {};
  toast(r.ok ? `Duet updated itself (${r.commit}) and started fine.` : `A self-update failed${r.rolledBack ? ' and was rolled back' : ''}: ${r.reason || 'unknown reason'}.`);
});

// Live: a setting changed elsewhere (evolution tuned it, another panel saved it) while the Matrix is open. Cells you
// haven't touched take the new value and flash; your unsaved edits stay as they are.
async function mxSync() {
  if (!mxDlg.open || !mx.rows.length) return;
  state.settings = await api.getSettings();
  const keepVals = mx.vals, keepOrig = mx.orig;
  mxBuild();
  const fresh = mx.vals, moved = [];
  for (const k of Object.keys(fresh)) {
    const mine = String(keepVals[k]) !== String(keepOrig[k]);
    if (mine) { fresh[k] = keepVals[k]; continue; }
    if (k in keepOrig && String(keepOrig[k]) !== String(mx.orig[k])) moved.push(k);
  }
  if (!moved.length) { mx.vals = fresh; return; }
  const focus = document.activeElement?.dataset?.mx;
  mxRender();
  mxDirtyCount();
  for (const k of moved) mxDlg.querySelector(`[data-mx="${CSS.escape(k)}"]`)?.closest('tr')?.classList.add('mx-live');
  if (focus) mxDlg.querySelector(`[data-mx="${CSS.escape(focus)}"]`)?.focus();
}
api.onTurnEvent((ev) => { if (ev.type === 'settings-changed' || ev.type === 'evolve-changed') mxSync().catch(() => {}); });
