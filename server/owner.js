/* The owner's proof. The window makes a random token when it starts and hands it to this server through stdin: not in the
   environment (every command an agent runs inherits that), not on the command line, not in a file. Only its own page gets
   it and sends it along with its calls. What only the owner decides needs it from every caller on this PC, so a script an
   agent wrote cannot say yes. It does not stop a program from writing files directly: only another Windows account would.
   Started without a token (development in a browser, a Linux node): as before, but with the PIN where one is set. */
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hasPin, verifyPin, pinWhy } from './governance.js';

let token = null;
if (process.argv.includes('--owner-stdin')) {
  let t = ''; try { t = fs.readFileSync(0, 'utf8').trim(); } catch { /* closed */ }
  token = Buffer.from(/^[\w-]{32,200}$/.test(t) ? t : randomBytes(32).toString('hex'));      // promised but not there: nobody is the owner, rather than everybody
}
export const ownerProof = () => Boolean(token);
const shows = (req) => { const h = Buffer.from(String(req.headers['x-duet-owner'] || '')); return h.length === token.length && timingSafeEqual(h, token); };

/* Null when this caller may decide for the owner, else the answer to give. A paired phone has its own session (network.js). */
export function ownerLock(req, { remote = false, session = null } = {}) {
  if (remote) {
    if (session?.kind === 'peer') return { status: 403, error: 'only the owner decides this: paired peers cannot change owner settings', owner: true };
    return null;
  }
  if (token) return shows(req) ? null : { status: 403, error: 'only the owner decides this: do it in the Duet window', owner: true };
  if (!hasPin()) return null;
  const pin = String(req.headers['x-duet-pin'] || '');
  return pin && verifyPin(pin) ? null : { status: 403, error: pinWhy(), pin: true };
}
/* The routes that are the owner's as a whole. Two depend on what is asked and look for themselves (routes.js): the
   emergency stop (anybody may stop, only the owner lets go) and /api/mind (only the keys that protect). */
const OWNERS = /^\/api\/(?:(?:lab|approvals|registry|spar|overseer|links|friends|network|peers|guard|market|governance|hazard|pin|sandbox|seravex\/personality)(?:\/|$)|skills(?:\/(?!draft$)|$)|setup\/finish$|nodes\/.*\/address$)/;
const ASKS_PIN = /^\/api\/(lab|overseer|hazard|pin)(\/|$)/;      // these read the PIN from their own form
export function ownerGate(req, p, ctx = {}) {
  if (req.method === 'GET' || !OWNERS.test(p) || (!token && ASKS_PIN.test(p))) return null;
  return ownerLock(req, ctx);
}
/* The pairing code makes a phone, and a phone may decide: without the proof it is not shown. */
export const hidesCode = (req, { remote = false, session = null } = {}) => Boolean((remote && session?.kind === 'peer') || (token && !remote && !shows(req)));