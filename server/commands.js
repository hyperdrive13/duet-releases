/* What a shell command speaks of and whether it may write: shared by the Overseer (records and supervisors) and the lab
   (the app folder). It reads the text only; a program the command starts can still do more. */
import path from 'node:path';
import { onlyLooks } from './workcare.js';

export const low = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
export const within = (p, dir) => low(p) === low(dir) || low(p).startsWith(low(dir) + path.sep);
const WORD = /"([^"]+)"|'([^']+)'|([^\s"'`;|&<>(),=]+)/g;
const GOES = /(?:^|[\s;&|({])(?:cd|chdir|sl|pushd|set-location|push-location)\s+(?:\/d\s+|-(?:literal)?path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"'`;|&<>(),]+))/gi;
const said = (m) => m[1] ?? m[2] ?? m[3];
/* Does a command speak of a folder: by its full path, a relative one, by running in it or by going there first? hit says
   which paths count, dir is the folder whose full path is looked for anywhere in the text, but not inside skip. */
export function speaksOf(text, cwd, hit, dir, skip = '') {
  if (hit(cwd)) return true;
  let at = cwd; const went = [...text.matchAll(GOES)].map((m) => (at = path.resolve(at, said(m))));
  for (const m of text.matchAll(WORD)) {
    const w = said(m); if (w.length >= 400) continue;
    if (/[\\/]|^\.\.$/.test(w) && hit(path.resolve(cwd, w))) return true;
    if (went.some((d) => hit(path.resolve(d, w)))) return true;
  }
  const flat = (s) => { const t = s.replace(/[\\/]+/g, '/'); return process.platform === 'win32' ? t.toLowerCase() : t; }, t = flat(skip ? without(text, skip) : text), root = flat(path.resolve(dir));
  for (let i = t.indexOf(root); i >= 0; i = t.indexOf(root, i + 1)) { const rest = t.slice(i).match(/^[^"'`;|&<>()\s,]*/)[0]; if (!/^[\w.-]/.test(t.slice(i + root.length)) && hit(rest.length < root.length ? dir : rest)) return true; }
  return false;
}
/* The text without the paths that stay inside dir. A path that climbs out again (dir/../..) stays in. */
function without(text, dir) {
  const rx = new RegExp(`${path.resolve(dir).split(/[\\/]+/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+')}(?![\\w.-])[^"'\`;|&<>()\\s,]*`, process.platform === 'win32' ? 'gi' : 'g');
  const cut = (s) => s.replace(rx, (p) => (within(p, dir) ? '_' : p));
  return text.replace(/"[^"]*"|'[^']*'|[^"']+|["']/g, (s) => (/^["'].+["']$/s.test(s) && path.isAbsolute(s.slice(1, -1)) && within(s.slice(1, -1), dir) ? '"_"' : /^["']/.test(s) && s.includes('..') ? s : cut(s)));
}

const WRITES = /\b(set|add|clear|remove|rename|move|copy|new)-(content|item)\b|\b(out-file|tee-object|expand-archive)\b|(^|[\s;|&({])(del|erase|rm|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|ren|md|mkdir|touch|tee|sed|perl|truncate|patch|rsync|ln|chmod|chown|dd|shred|unzip|tar|sc|ni|ri|mi|cpi|rni)\s|>|\b(npm|pnpm|yarn|pip3?)\s+(i|install|ci|add|remove|uninstall|update|upgrade|link)\b/i;
const CODE = /writefile|appendfile|createwritestream|unlink|rmsync|rmdir|mkdir|renamesync|\.rename|copyfile|cpsync|write_text|write_bytes|shutil\.|os\.(remove|replace|rename)|open\([^)]*,\s*\\?['"][rwaxbt+]*[wax+]|\[(system\.)?io\.(file|directory)\]::(write|append|delete|move|copy|create)/i;
const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe', 'cat-file', 'shortlog']);
export const NOWHERE = /\d?>\s*(\$null|nul\b|\/dev\/null|&\d)/gi;      // a redirect that writes no file
export function mayWrite(text) {
  if (onlyLooks(text)) return false;
  const s = text.replace(NOWHERE, '').replace(/[=-]>/g, '');
  return WRITES.test(s) || CODE.test(s) || [...s.matchAll(/\bgit(?:\.exe)?["']?((?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--?[\w-]+(?:=\S+)?)*)\s+([a-z][\w-]*)/gi)].some((m) => !GIT_READS.has(m[2].toLowerCase()));
}
