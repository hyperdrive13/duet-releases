/* Patch notes shown in Settings → Updates. Newest first; add an entry with each release (big changes and additions,
   in plain words). Loaded as a classic script before updates-ui.js. */
'use strict';

const CHANGELOG = [
  { version: '0.2.35', date: '2026-12-05', notes: [
    'Fixed: in the PowerShell panel, a command recalled with ↑ (or anything half-typed) could run when you switched chats or clicked "Go to this chat\'s folder". The line is now cleared first, and any key you press keeps the shell where it is.',
    'Fixed: after updating to 0.2.34, every chat with replies showed the unread dot.',
    'Fixed: cancelling Delete in the chat list moved you to the next chat.',
    'Find in a chat keeps its highlights when a reply finishes.',
  ] },
  { version: '0.2.34', date: '2026-12-05', notes: [
    'Find in a chat with Ctrl+F: it shows "3 of 12", Enter and Shift+Enter go to the next and previous match, and a match inside a closed debate opens it. Ctrl+K still searches all chats.',
    'Debate messages have a Copy button.',
    'Point at a message to see when it was sent. Hover the time to see the full date and when a reply finished.',
    'A dot marks a chat whose reply finished while you were in another chat.',
    'Fixed: the model buttons lost their Ctrl+number hint when a model was near its usage limit.',
  ] },
  { version: '0.2.33', date: '2026-12-05', notes: [
    'Esc stops a reply. Up arrow in an empty message box edits your last message.',
    'A "Latest" button takes you back to the bottom when you scroll up in a long chat (a dot means something new arrived).',
    'The chat list works by keyboard: Tab to reach it, arrows to move, Enter to open, F2 to rename, Delete to delete. Alt+Up / Alt+Down switch chats from anywhere.',
    'The PowerShell panel follows the chat you switch to, until you type in it. After that, "Go to this chat\'s folder" moves it.',
  ] },
  { version: '0.2.32', date: '2026-12-05', notes: [
    'Each chat keeps what you typed and attached but didn\'t send, and gives it back when you return.',
    'A chat waiting for you to allow a step shows a badge in the list, and the message names the chat (click it to go there).',
    'Fixed: after editing a message, the models forgot everything said before it.',
    'Fixed: an edited message that couldn\'t be sent (a model switched off) deleted the rest of the chat.',
    'Fixed: Stop didn\'t stop the local model\'s next command in the same step.',
    '"Always allow" is stricter: commands that could run something else (&, brackets, a program given by path) always ask.',
    'Fixed: Cancel in Settings didn\'t undo changes after Check CLIs, and a blank "rounds" saved as 0.',
    'Safer saving: a damaged chats file is kept instead of replaced, and a busy file no longer shows an error.',
  ] },
  { version: '0.2.31', date: '2026-12-05', notes: [
    'Drag pinned chats to put them in the order you want. They stay there, and a newly pinned chat goes to the top.',
    'Fixed: a chat could open without its memory notes right after Duet started.',
  ] },
  { version: '0.2.30', date: '2026-12-05', notes: [
    'Ctrl+1 to Ctrl+5 picks which model answers (in the order of the keys under the message box). Ctrl+Shift+number adds or removes one so they collaborate.',
    'Ctrl+/ shows every keyboard shortcut (also in Settings → General).',
  ] },
  { version: '0.2.29', date: '2026-12-05', notes: [
    'The chat header fits in smaller windows: button labels give way first, then each model panel shows just its name (or a coloured dot). Hover a panel to see what the model is doing.',
  ] },
  { version: '0.2.28', date: '2026-12-05', notes: [
    'An "allowed" button in the chat header lists what the chat allows without asking. Remove one and that model asks again.',
  ] },
  { version: '0.2.27', date: '2026-12-05', notes: [
    '"Always allow" next to Allow / Decline: that command (for example git) or tool is allowed for the rest of the chat.',
    'Chained commands (with &&, | or ;) still ask every time.',
    'Searching chats now highlights the words it finds in the open chat.',
  ] },
  { version: '0.2.26', date: '2026-12-05', notes: [
    'Permissions now cover ChatGPT and Grok too: they can edit files in your workspace, project folder and memory.',
    'In Ask me, Grok asks in the chat (Allow / Decline) before running a command, like Claude. ChatGPT works as in Edit files.',
    'Grok errors say what is wrong (for example, out of credits) instead of "Internal error".',
  ] },
  { version: '0.2.25', date: '2026-12-05', notes: [
    'Settings has tabs: Models, Chats, General, Your data and Updates.',
    'Updates shows these patch notes, plus what is in a new version before it installs.',
  ] },
  { version: '0.2.24', date: '2026-12-04', notes: [
    'After a reply, Duet suggests your next message in the message box. Press Tab to use it.',
    'Switch it off in Settings → Chats.',
  ] },
  { version: '0.2.23', date: '2026-12-04', notes: [
    'The Duet (Administrator) shortcut now takes over from a normal Duet already running in the tray.',
  ] },
  { version: '0.2.22', date: '2026-12-04', notes: [
    'Claude permissions: Read only, Edit files, Ask me (the default) or Full access.',
    'In Ask me, Claude asks in the chat (Allow / Decline) before running a command or using another folder.',
    'Claude can now save to its memory and edit files in your workspace and project folder.',
  ] },
  { version: '0.2.21', date: '2026-12-04', notes: [
    'An amber badge, a top line, "Administrator: Duet" in the title and a taskbar shield when Duet runs as Administrator.',
    'A local model that can\'t see images answers without the picture instead of failing.',
  ] },
  { version: '0.2.20', date: '2026-12-02', notes: [
    'Fixed: the Cancel button in Settings did nothing.',
    'Fixed: ChatGPT failed on follow-up messages in longer chats.',
    'Fixed: ChatGPT showed "Not signed in" when it was signed in.',
  ] },
  { version: '0.2.19', date: '2026-12-02', notes: [
    'Fixes from a full check of the app: the local model\'s memory use, its self-check, memories, and several screens.',
  ] },
  { version: '0.2.18', date: '2026-12-01', notes: [
    'The memory loop: a live 3D view of what each model recalls, plus a Library of memories by model and tag.',
    'The local model starts writing sooner, and model downloads are much faster and resume.',
  ] },
  { version: '0.2.17', date: '2026-12-01', notes: [
    'llama.cpp is built in: run a local model without installing Ollama.',
    'Download models from Hugging Face inside Duet, and Auto-tune finds the fastest settings for your GPU.',
  ] },
  { version: '0.2.16', date: '2026-12-01', notes: [
    'Models → Configuration: every setting for the local model, with presets.',
    'Live token stats under local replies: speed, first word and how full the context is.',
  ] },
  { version: '0.2.15', date: '2026-11-30', notes: [
    'If the local model crashes while starting, Duet retries once, then explains what went wrong.',
  ] },
  { version: '0.2.14', date: '2026-11-30', notes: [
    'Usage limits for every model, with warnings that stay until you dismiss them.',
    'Daily budgets for ChatGPT and Grok.',
  ] },
  { version: '0.2.13', date: '2026-11-29', notes: [
    'Retry a single model when its reply fails or is stopped.',
    'A model is only stopped after several minutes with no progress, never while it is still working.',
  ] },
  { version: '0.2.12', date: '2026-11-28', notes: [
    'Memories are grouped by where they came from, and each one keeps its history.',
  ] },
  { version: '0.2.11', date: '2026-11-28', notes: [
    'ChatGPT and Grok join Claude, Gemini and the local model.',
    'Choose which models you use, in a picker on first run and in Settings.',
  ] },
  { version: '0.2.10', date: '2026-11-26', notes: [
    'Drop a folder on a chat to make it that chat\'s project folder.',
  ] },
  { version: '0.2.9', date: '2026-11-26', notes: [
    'Claude\'s 5-hour and weekly limits in the sidebar, with warnings and an optional hand-off to the local model.',
    'Edit and resend any message.',
  ] },
];
