/* The sealed vault: exam questions, right answers and grades, encrypted with AES-256-GCM (data/exam/*.sealed).
   Each record has its own nonce; its name is part of what is authenticated, so records cannot be swapped, and a changed
   byte makes it unreadable instead of wrong. The 256-bit key is random and never written in the clear: Windows keeps it
   wrapped with DPAPI for this Windows account (data/exam/key.dpapi); on Linux it is a file only this user can read.

   What that means: the file is useless on another PC or account, and to anyone who reads or copies it. Agents run under
   the same Windows account, so against them the Overseer is the second lock: every tool call that names the exam folder,
   these modules or the owner's exam page is refused and recorded (overseer.js). */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { DATA } from './core.js';

const DIR = path.join(DATA, 'exam'), MAGIC = Buffer.from('DUETVLT1');
const WRAP = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $e=[Text.Encoding]::UTF8.GetBytes('duet exam vault'); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::MODE($b,$e,'CurrentUser')))";
function dpapi(mode, buf) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WRAP.replace('MODE', mode)], { input: buf.toString('base64'), windowsHide: true, encoding: 'utf8', timeout: 30_000 });   // the key goes through stdin, never on a command line
  const out = Buffer.from(String(r.stdout || '').trim(), 'base64');
  if (r.status !== 0 || !out.length) throw new Error('the vault key could not be opened on this Windows account');
  return out;
}
let key = null;
function theKey() {
  if (key) return key;
  fs.mkdirSync(DIR, { recursive: true });
  const win = process.platform === 'win32', file = path.join(DIR, win ? 'key.dpapi' : 'key');
  if (fs.existsSync(file)) { const raw = fs.readFileSync(file); key = win ? dpapi('Unprotect', raw) : raw; }
  else {
    if (fs.readdirSync(DIR).some((f) => f.endsWith('.sealed'))) throw new Error(!win && fs.existsSync(path.join(DIR, 'key.dpapi')) ? 'these sealed records belong to a Windows account and only open there: move the exam folder away to start a new vault' : 'the vault key is missing: sealed records cannot be opened');   // never replace a lost key silently
    const k = randomBytes(32); fs.writeFileSync(file, win ? dpapi('Protect', k) : k, { mode: 0o600, flag: 'wx' }); key = k;
  }
  if (key.length !== 32) { key = null; throw new Error('the vault key is damaged'); }
  return key;
}
const nameOk = (n) => { if (!/^[\w.-]{1,80}$/.test(n)) throw new Error('bad record name'); return path.join(DIR, `${n}.sealed`); };

export function seal(name, value) {
  const file = nameOk(name), iv = randomBytes(12), c = createCipheriv('aes-256-gcm', theKey(), iv);
  c.setAAD(Buffer.from(`duet-vault/1:${name}`));
  const body = Buffer.concat([c.update(gzipSync(JSON.stringify(value))), c.final()]), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat([MAGIC, iv, c.getAuthTag(), body])); fs.renameSync(tmp, file);
}
/* The record, or `none` when there is no such record. A record that was tampered with throws. */
export function unseal(name, none = null) {
  const file = nameOk(name); let b;
  try { b = fs.readFileSync(file); } catch { return none; }
  if (!b.subarray(0, 8).equals(MAGIC)) throw new Error(`${name}: not a sealed record`);
  const d = createDecipheriv('aes-256-gcm', theKey(), b.subarray(8, 20)); d.setAAD(Buffer.from(`duet-vault/1:${name}`)); d.setAuthTag(b.subarray(20, 36));
  try { return JSON.parse(gunzipSync(Buffer.concat([d.update(b.subarray(36)), d.final()])).toString('utf8')); } catch { throw new Error(`${name}: the sealed record was changed or belongs to another key`); }
}
export const sealed = () => { try { return fs.readdirSync(DIR).filter((f) => f.endsWith('.sealed')).map((f) => f.slice(0, -7)); } catch { return []; } };
export const VAULT_DIR = DIR;
