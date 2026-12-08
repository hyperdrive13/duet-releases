'use strict';
// Live updates and the helper's review of every update.
//
// Duet has two halves. The window (src/renderer, and src/remote-web, the phone page) can be swapped while Duet runs:
// a built update that changes only those is copied to an overlay folder in the data folder and the window reloads
// from it, with no restart. The engine (main process, models, tools, memory, preload) can't be swapped safely while it
// runs, so those updates still install with the quick restart. The overlay is only used while the installed app is
// the one it was built on; the next full install (which contains the same window code) retires it.
//
// Before any update is installed, the CPU helper model reads the change and lists concrete problems, or says OK.
// Points hold the update: the main model checks each one, fixes the real ones (build again) or, if they are wrong,
// applies again with reviewed=true.
//
//   classify(files) → { kind: 'live' | 'restart' | 'none', live: [], engine: [], ignored: [] }
//   stageOverlay({ dataDir, stageDir, appPath, commit, base }) → { dir }      copies the window (and the library files
//                                                                              index.html loads) into live\<commit>
//   activeOverlay({ dataDir, installed }) → dir | null                         the overlay to load from (stale ones are removed)
//   revertOverlay({ dataDir }) → dir | null                                    back to the previous overlay (or none)
//   reviewChange({ diff, ask, files }) → { ok, points, skipped, cut }        the helper's review
const fs = require('fs');
const path = require('path');
const duo = require('./duo');

const LIVE_DIRS = ['src/renderer', 'src/remote-web'];
const LIVE = /^src\/(renderer|remote-web)\//;
// Not part of what Duet runs: tests, docs, the phone app and CI.
const IGNORED = /^(test|docs|android|\.github)\/|^[^/]+\.md$|^\.gitignore$|^test-[^/]*\.js$/;

function classify(files) {
  const live = [], engine = [], ignored = [];
  for (const f of (files || []).map((x) => String(x).trim().replace(/\\/g, '/')).filter(Boolean)) {
    if (IGNORED.test(f)) ignored.push(f);
    else if (LIVE.test(f)) live.push(f);
    else engine.push(f);
  }
  const kind = engine.length ? 'restart' : live.length ? 'live' : 'none';
  return { kind, live, engine, ignored };
}

const liveRoot = (dataDir) => path.join(dataDir, 'live');
const currentFile = (dataDir) => path.join(liveRoot(dataDir), 'current.json');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const d of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, d.name), b = path.join(to, d.name);
    if (d.isDirectory()) copyDir(a, b); else fs.writeFileSync(b, fs.readFileSync(a));
  }
}

function stageOverlay({ dataDir, stageDir, appPath, commit, base }) {
  const root = liveRoot(dataDir);
  const dir = path.join(root, String(commit).replace(/[^\w.-]/g, ''));
  fs.rmSync(dir, { recursive: true, force: true });
  for (const rel of LIVE_DIRS) {
    const from = path.join(stageDir, rel);
    if (fs.existsSync(from)) copyDir(from, path.join(dir, rel));
  }
  // index.html loads a few libraries from ../../node_modules; bring the installed app's copies along.
  const html = fs.readFileSync(path.join(dir, 'src', 'renderer', 'index.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="\.\.\/\.\.\/(node_modules\/[^"]+)"/g)) {
    const rel = m[1];
    const to = path.join(dir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const src = [path.join(appPath, rel), path.join(stageDir, rel)].find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
    if (!src) throw new Error(`index.html loads ${rel}, which isn't in the installed app`);
    fs.writeFileSync(to, fs.readFileSync(src));
  }
  const prev = readJson(currentFile(dataDir));
  fs.writeFileSync(currentFile(dataDir), JSON.stringify({ commit, base, dir, at: Date.now(), prev: prev && prev.base === base ? prev : null }, null, 1));
  // Keep this overlay and the one before it; older ones go.
  const keep = new Set([path.basename(dir), prev?.dir && path.basename(prev.dir)].filter(Boolean));
  for (const d of fs.readdirSync(root)) if (d !== 'current.json' && !keep.has(d)) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  return { dir };
}

/** The overlay folder to load the window from, or null. An overlay built on another installed version is removed. */
function activeOverlay({ dataDir, installed }) {
  const c = readJson(currentFile(dataDir));
  if (!c) return null;
  if (!installed || c.base !== installed || !fs.existsSync(path.join(c.dir, 'src', 'renderer', 'index.html'))) {
    fs.rmSync(liveRoot(dataDir), { recursive: true, force: true });
    return null;
  }
  return c.dir;
}

/** A live update that didn't come up: back to the overlay before it, or to the installed window. */
function revertOverlay({ dataDir }) {
  const c = readJson(currentFile(dataDir));
  if (!c) return null;
  try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch { /* in use */ }
  if (c.prev && fs.existsSync(c.prev.dir)) { fs.writeFileSync(currentFile(dataDir), JSON.stringify(c.prev, null, 1)); return c.prev.dir; }
  fs.rmSync(currentFile(dataDir), { force: true });
  return null;
}

// ---------- the helper's review ----------
const MAX_DIFF = 14000; // characters of the change the helper reads (it runs on the processor)

function reviewMessages(diff, files) {
  return [
    { role: 'system', content: 'You review a change to the source code of Duet (an Electron desktop app) before it is installed. Be specific and brief. You only point out problems; you do not rewrite the code.' },
    { role: 'user', content:
      `Files changed: ${files.join(', ')}\n\nThe change (git diff):\n"""\n${diff}\n"""\n\n` +
      'Report only problems that would break Duet or make it behave wrongly: a syntax or logic error, a name or variable that is not defined, a call to a function or IPC channel that does not exist, a file the code loads that is missing, deleting or overwriting user data, a secret or password in the code. ' +
      'Style, naming, comments and missing tests are not problems. When you are not sure something is wrong, it is not a problem. Parts of the diff may be cut; do not report what you cannot see.\n' +
      'Do not think out loud. Your whole reply is either exactly: OK\nor at most 5 numbered points, each one line naming the file, the problem and what would fix it.' },
  ];
}

/** Keeps the diff within MAX_DIFF: each file's part is cut evenly, so every file is seen. */
function clipDiff(diff) {
  if (diff.length <= MAX_DIFF) return { text: diff, cut: false };
  const parts = diff.split(/(?=^diff --git )/m);
  const each = Math.max(600, Math.floor(MAX_DIFF / Math.max(1, parts.length)));
  return { text: parts.map((p) => (p.length > each ? `${p.slice(0, each)}\n… (rest of this file's change cut)\n` : p)).join('').slice(0, MAX_DIFF + 2000), cut: true };
}

async function reviewChange({ diff, files, ask }) {
  if (!String(diff || '').trim()) return { ok: true, points: [], skipped: 'nothing to review' };
  const { text, cut } = clipDiff(String(diff));
  let reply;
  try { reply = String(await ask(reviewMessages(text, files || [])) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(); } catch (e) {
    return { ok: true, points: [], skipped: `the helper model is not available (${String(e.message || e).slice(0, 120)}); checked by the tests only` };
  }
  if (duo.agrees(reply)) return { ok: true, points: [], cut };
  let points = firm(duo.points(reply));
  if (!points.length) return { ok: true, points: [], cut };
  // A small model sometimes reports something the diff doesn't show. It checks its own points once more, line by
  // line against the diff, and only the ones it can confirm hold the update.
  try {
    const again = String(await ask(confirmMessages(text, points)) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    points = duo.agrees(again) ? [] : firm(duo.points(again));
  } catch { /* keep the first answer */ }
  return { ok: points.length === 0, points, cut };
}

// Only firm points hold an update: a point that hedges (it "may" fail, "might" be undefined, "if" something isn't
// there) or argues with itself ("wait… actually") is a guess, which the review prompt rules out.
const HEDGE = /\b(may|might|could|possibly|potentially|perhaps|probably|likely|if (the|an?|it|this|that)\b[^.]*\b(does ?n[o']t|is ?n[o']t|not)\b|consider|ensure|should verify|verify the|wait|actually|unclear|not sure)\b/i;
const firm = (points) => points.filter((p) => !HEDGE.test(p));

function confirmMessages(diff, points) {
  return [
    { role: 'system', content: 'You double-check code review points against the code. Be strict: a point stays only if the code shown proves it.' },
    { role: 'user', content:
      `The change (git diff; lines starting with + were added, - removed):\n"""\n${diff}\n"""\n\nPoints raised about it:\n${points.join('\n')}\n\n` +
      'For each point, find the exact lines it is about. A name that the diff defines (const, let, function, a parameter) is defined. Drop every point the lines do not prove, and every point about style or something not shown.\n' +
      'Do not think out loud. Reply exactly OK if no point is proven, or only the proven points, numbered, one line each.' },
  ];
}

// ---------- the fixed checks (these hold an update; the helper's points are notes) ----------
// Measured on known good and broken changes, the 4B helper let only 3 of 8 correct changes through and missed a line
// that deletes Duet's data folder, so it can't decide alone. The build's syntax check plus these patterns are exact.
const DELETE = /\b(rmSync|rmdirSync|unlinkSync|rimraf|rm\s+-rf|Remove-Item|rd\s+\/s|del\s+\/[sq])\b/i;
const PRECIOUS = /APPDATA|userData|getPath\(|homedir|USERPROFILE|HOME\b|\bbrain\b|chats\.json|settings\.json|memories/i;
const SECRET = /\bhf_[A-Za-z0-9]{30,}|\bsk-(ant-)?[A-Za-z0-9_-]{20,}|\bghp_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY/;

/** Added lines that delete the user's data or carry a secret. → ['file: problem', …] */
function scanDiff(diff) {
  const found = [];
  let file = '?';
  for (const line of String(diff || '').split('\n')) {
    const m = /^\+\+\+ b\/(.+)/.exec(line);
    if (m) { file = m[1]; continue; }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const code = line.slice(1).trim();
    if (DELETE.test(code) && PRECIOUS.test(code)) found.push(`${file}: deletes user data: ${code.slice(0, 120)}`);
    if (SECRET.test(code)) found.push(`${file}: a key or token is written into the code`);
  }
  return [...new Set(found)].slice(0, 8);
}

module.exports = { classify, stageOverlay, activeOverlay, revertOverlay, reviewChange, reviewMessages, clipDiff, scanDiff, LIVE_DIRS };
