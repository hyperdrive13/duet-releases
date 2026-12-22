// Stand-ins for the premium CLIs (claude, agy, grok): each prints usage.txt when asked for "usage", else reply.txt, both
// from its own folder. All three are made, so that a real one on this PC is never found and nothing leaves it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const win = process.platform === 'win32';
const SRC = 'using System; using System.IO; class F { static void Main(string[] a) { string f = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, a.Length > 0 && a[0] == "usage" ? "usage.txt" : "reply.txt"); if (File.Exists(f)) Console.Write(File.ReadAllText(f)); } }';

/* Makes them under `home` and loads premium.js so that it looks for them there. Returns say(who, { reply, usage }). */
export async function fakeClis(home) {
  const dirs = { claude: path.join(home, '.local', 'bin'), gemini: path.join(home, 'local', 'agy', 'bin'), grok: path.join(home, '.grok', 'bin') }, name = { claude: 'claude', gemini: 'agy', grok: 'grok' };
  const one = path.join(home, 'fake.exe');
  fs.mkdirSync(home, { recursive: true });
  if (win) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition '${SRC}' -OutputAssembly '${one}' -OutputType ConsoleApplication`], { encoding: 'utf8' });
    if (!fs.existsSync(one)) throw new Error(`no stand-in CLI: ${r.stderr}`);
  } else fs.writeFileSync(one, '#!/bin/sh\nd=$(dirname "$0"); f=reply.txt; [ "$1" = usage ] && f=usage.txt; [ -f "$d/$f" ] && cat "$d/$f"; exit 0\n', { mode: 0o755 });
  for (const [who, d] of Object.entries(dirs)) { fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(one, path.join(d, name[who] + (win ? '.exe' : ''))); }
  const keys = ['HOME', 'USERPROFILE', 'LOCALAPPDATA'], before = keys.map((k) => process.env[k]);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'local') });
  await import('../server/premium.js');            // reads the places once
  keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
  return (who, texts) => { for (const [k, v] of Object.entries(texts)) fs.writeFileSync(path.join(dirs[who], `${k}.txt`), v); };
}
