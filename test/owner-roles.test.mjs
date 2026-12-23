import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "duet-owner-roles-"));
process.env.DUET_DATA = tmp;

const { ownerLock, ownerGate, hidesCode } = await import("../server/owner.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok ", name);
}

const bareReq = { headers: {} };
const ownerReq = { headers: { "x-duet-owner": "test-owner-tok" } };

check("paired device (owner phone) passes ownerLock", () => {
  assert.equal(ownerLock(bareReq, { remote: true, session: { kind: "device", name: "Phone" } }), null);
});

check("paired peer is rejected (403) by ownerLock", () => {
  const res = ownerLock(bareReq, { remote: true, session: { kind: "peer", name: "Other Duet" } });
  assert.equal(res?.status, 403);
  assert.equal(res?.owner, true);
});

check("paired peer is rejected on owner-only routes by ownerGate", () => {
  const ctx = { remote: true, session: { kind: "peer", name: "Other Duet" } };
  for (const p of ["/api/guard", "/api/friends", "/api/links", "/api/governance", "/api/skills", "/api/network/start"]) {
    const res = ownerGate(bareReq, p, ctx);
    assert.equal(res?.status, 403, "expected 403 for peer on " + p);
  }
});

check("paired peer is allowed on non-owner routes by ownerGate", () => {
  const ctx = { remote: true, session: { kind: "peer", name: "Other Duet" } };
  assert.equal(ownerGate(bareReq, "/api/health", ctx), null);
});

check("hidesCode hides pairing code from paired peer and allows paired device", () => {
  assert.equal(hidesCode(bareReq, { remote: true, session: { kind: "peer" } }), true);
  assert.equal(hidesCode(bareReq, { remote: true, session: { kind: "device" } }), false);
});

check("local caller passes without PIN/token while peer stays blocked even with forged header", () => {
  assert.equal(ownerLock(bareReq, { remote: false }), null);
  assert.equal(ownerLock(ownerReq, { remote: true, session: { kind: "peer" } })?.status, 403);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${passed} passed, 0 failed`);
