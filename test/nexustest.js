'use strict';
// NEXUS peer for Duet: identity persistence, pairing with owner approval, encrypted messages, durable replay cache and
// invites, key rotation, revocation, bind safety, key file protection.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NexusPeer, protocol } = require('../src/nexus-peer');

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log('ok   ' + name); } else { failed++; console.log('FAIL ' + name); } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-nexus-'));
const refuses = async (p) => { try { await p; return false; } catch { return true; } };

(async () => {
  const dirA = tmp(), dirB = tmp();
  const a = new NexusPeer({ dir: dirA, name: 'Duet-A' });
  const b = new NexusPeer({ dir: dirB, name: 'Duet-B' });
  ok(new NexusPeer({ dir: dirA }).peerId === a.peerId, 'identity persists across restarts');
  ok(/^nx1_/.test(a.peerId) && a.peerId === protocol.peerIdFromPublicKey(a.identity.publicKey), 'peer id is bound to the public key');
  ok(Array.isArray(a.identity.encKeys) && a.identity.encKeys.length === 1, 'identity has an X25519 encryption key');
  ok(a.protected === true, 'identity key file permissions restricted (icacls on Windows, 600 elsewhere)');
  if (process.platform === 'win32') {
    const acl = require('child_process').execFileSync('icacls', [path.join(dirA, 'identity.json')], { encoding: 'utf8' });
    const aces = acl.split(/\r?\n/).filter((l) => /:\(/.test(l));
    ok(aces.length === 1 && aces[0].toLowerCase().includes(String(process.env.USERNAME).toLowerCase() + ':(f)'), 'only the current user has access to identity.json');
  } else ok((fs.statSync(path.join(dirA, 'identity.json')).mode & 0o077) === 0, 'identity.json is not group/world readable');
  const old = tmp();
  fs.writeFileSync(path.join(old, 'identity.json'), JSON.stringify((({ encKeys, ...r }) => r)(protocol.generateIdentity('v01'))));
  ok(new NexusPeer({ dir: old }).identity.encKeys.length === 1 && JSON.parse(fs.readFileSync(path.join(old, 'identity.json'), 'utf8')).encKeys.length === 1, '0.1 identity upgraded with an encryption key and saved');
  ok(await refuses(a.start({ host: '0.0.0.0', allowLan: true })), 'refuses to bind to all interfaces');
  ok(await refuses(a.start({ host: '192.168.1.50' })), 'refuses a LAN address unless allowed');
  await a.start(); await b.start();
  const j = await b.join(a.invite());
  ok(j.response.status === 202, 'pairing request accepted as pending');
  ok(j.response.sas === j.sas, 'both sides show the same 6-digit code');
  ok(await refuses(Promise.resolve().then(() => b.join('hello'))), 'pasting something that is not a code is refused');
  const before = await b.sendChat(a.peerId, 'hi').catch((e) => ({ status: 0, error: e.message }));
  ok(before.status === 0 && /not trusted/.test(before.error), 'no messages before this owner approves');
  b.approve(a.peerId, ['presence', 'chat']);
  const early = await b.sendChat(a.peerId, 'hi');
  ok(early.status === 403 && early.error === 'not_trusted', 'other side refuses until its owner approves too');
  ok(await refuses(Promise.resolve().then(() => a.approve(b.peerId, ['root']))), 'unknown permission refused');
  a.approve(b.peerId, ['presence', 'chat']);
  const sent = await b.sendChat(a.peerId, 'hello from B');
  ok(sent.status === 200 && a.inbox.length === 1 && a.inbox[0].body.text === 'hello from B', 'chat delivered and decrypted after mutual approval');
  ok(b.node.audit.some((x) => x.dir === 'out' && x.encrypted === true), 'message went out encrypted');
  ok(b.peers()[0].encrypted === true, 'partner list shows the link as encrypted');
  const plain = protocol.seal(b.identity, { type: 'chat.message', to: a.peerId, body: { text: 'plain' } });
  ok((await b.node.post(a.endpoint, plain)).error === 'plaintext_refused', 'unencrypted chat refused');
  ok(await refuses(b.send(a.peerId, 'shell.exec', {})) && await refuses(b.send(a.peerId, 'chat.message', 'str')), 'send() refuses unknown types and non-object bodies');
  const task = await b.send(a.peerId, 'task.propose', { title: 'x' });
  ok(task.status === 403 && task.error === 'scope_denied', 'unapproved scope refused');
  ok(JSON.parse(fs.readFileSync(path.join(dirA, 'peers.json'), 'utf8')).some((p) => p.peerId === b.peerId && p.state === 'trusted'), 'partner list saved to disk');
  // replay after restart
  const env = protocol.seal(b.identity, { type: 'chat.message', to: a.peerId, body: { text: 'once' }, recipient: { encPublicKey: a.identity.encKeys.at(-1).publicKey } });
  ok((await b.node.post(a.endpoint, env)).status === 200, 'message accepted once');
  const ep = a.endpoint; a.stop();
  const a2 = new NexusPeer({ dir: dirA }); await a2.start({ port: Number(new URL(ep).port) });
  ok(a2.node.receive(env).status === 409, 'replay refused after restart (cache on disk)');
  const dup = await b.node.post(a2.endpoint, env);
  ok(dup.status === 200 && dup.duplicate === true, 'sender reconnects after the partner restarts; resend recognised as already delivered');
  // key rotation
  const kidBefore = b.peers()[0].encrypted && b.node.registry.get(a2.peerId).encKid;
  const rot = await a2.rotateKey();
  ok(Object.values(rot.results).every((r) => r.status === 200) && b.node.registry.get(a2.peerId).encKid === rot.kid && rot.kid !== kidBefore, 'new key announced and stored by the partner');
  ok(JSON.parse(fs.readFileSync(path.join(dirA, 'identity.json'), 'utf8')).encKeys.length === 2, 'rotated key saved (old key kept for in-flight messages)');
  ok((await b.sendChat(a2.peerId, 'after rotation')).status === 200 && a2.inbox.at(-1).body.text === 'after rotation', 'messages flow with the new key');
  // invite survives restart, works once
  const inv = a2.invite();
  const ep2 = a2.endpoint; a2.stop();
  const a3 = new NexusPeer({ dir: dirA }); await a3.start({ port: Number(new URL(ep2).port) });
  const c = new NexusPeer({ dir: tmp(), name: 'C' }); await c.start();
  ok((await c.join(inv)).response.status === 202, 'invite still works after a restart');
  const d = new NexusPeer({ dir: tmp(), name: 'D' }); await d.start();
  const second = await d.join(inv);
  ok(second.response.status === 403 && second.response.error === 'invite_used', 'invite works once');
  a3.revoke(b.peerId);
  ok((await b.sendChat(a3.peerId, 'still?')).status === 403, 'revoked partner refused');
  for (const p of [a3, b, c, d]) p.stop();
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); console.log(passed + ' passed, ' + (failed + 1) + ' failed'); process.exit(1); });
