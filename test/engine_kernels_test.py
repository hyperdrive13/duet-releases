"""Duet Core 2 prompt kernels against their reference kernels (needs a CUDA GPU and a local qwen35 GGUF).

  python test/engine_kernels_test.py [model.gguf]      (or DUET_TEST_MODEL=...)

Checks: tensor-core attention (k_attn_tc) vs k_attn_pf on the same cache; tensor-core matmuls (k_mmq, every weight
type the model uses incl. Q5_K and Q8_0) vs the dp4a kernels; the phase-aliased prompt scratch gives the same greedy text as
separate buffers. Skips (exit 0) when no model or no GPU is available.
"""
import os
import sys
import types

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "engine", "duet"))

DEFAULTS = [r"D:\Models\duet-appdata\mradermacher\Qwen3.5-4B-heretic-i1-GGUF\Qwen3.5-4B-heretic.i1-Q4_K_M.gguf"]
model = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DUET_TEST_MODEL")) or next((p for p in DEFAULTS if os.path.exists(p)), None)
if not model or not os.path.exists(model):
    print("skip: no model (pass a qwen35 GGUF or set DUET_TEST_MODEL)")
    sys.exit(0)
try:
    import core
    import cu
except Exception as ex:  # noqa: BLE001
    print(f"skip: engine unavailable ({ex})")
    sys.exit(0)

os.environ.setdefault("DUET_LOOKUP", "0")
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print(f"ok {name} {detail}")
    else:
        failed += 1
        print(f"FAIL {name} {detail}")


def load():
    return core.DuetCore(types.SimpleNamespace(model=model, ctx=8192, vram_reserve=2.5, kmap=1, cpu_threads=-1, promote=4,
                                               repeat_window=64, think=False))


c = load()
E = c.lib.E
pf = E.pf
if not (pf.ok and pf.mma):
    print("skip: no tensor-core prompt path on this card/model")
    sys.exit(0)
text = open(os.path.join(HERE, "..", "engine", "duet", "dcore.py"), encoding="utf-8").read()[:9000]
c.generate([{"who": "user", "say": text}], {"heat": 0, "span": 2, "seed": 1}, lambda s: None)

# 1. attention
y = next(y for y in E.L if y.full)
H, hd = E.n_head, E.hd
rng = np.random.default_rng(0)
for B, p0 in ((1, 0), (7, 0), (100, 0), (517, 1200), (2048, 0)):
    q = (rng.standard_normal((B, H, hd)) * 3).astype(np.float32)
    cu.htod(pf.QB, q.ctypes.data, q.nbytes)
    base = y.fi * E.ctx * E.kvpb
    outs = []
    for tc in ("0", "1"):
        os.environ["DUET_ATTN_TC"] = tc
        cu.memset0(pf.AO, q.nbytes)
        pf.attn(base, B, p0)
        E.d.sync()
        o = np.empty_like(q)
        cu.dtoh(o.ctypes.data, pf.AO, q.nbytes)
        outs.append(o)
    os.environ.pop("DUET_ATTN_TC", None)
    d = float(np.abs(outs[0] - outs[1]).mean())
    check(f"attention tc B={B} p0={p0}", np.isfinite(outs[1]).all() and d < 1e-3, f"mean|d|={d:.2e}")

# 2. matmuls per weight type
seen = {}
for yy in E.L:
    for t in ([yy.q, yy.k, yy.v, yy.o] if yy.full else [yy.qkv, yy.gate, yy.sout]) + ([yy.fg, yy.fu, yy.fd] if yy.dense else []):
        if t is not None and t.type in (8, 12, 13, 14) and t.type not in seen:
            seen[t.type] = t
for ty, t in sorted(seen.items()):
    n, rows, B = t.ne[0], t.rows, 200
    x = rng.standard_normal((B, n)).astype(np.float32)
    X = cu.malloc(x.nbytes)
    cu.htod(X, x.ctypes.data, x.nbytes)
    Y = cu.malloc(4 * B * rows)
    outs = []
    for mma in (False, True):
        pf.mma = mma
        pf.q8(X, n, B)
        pf.mmt(t, Y, rows, B)
        E.d.sync()
        o = np.empty((B, rows), np.float32)
        cu.dtoh(o.ctypes.data, Y, o.nbytes)
        outs.append(o)
    pf.mma = True
    rel = float(np.abs(outs[0] - outs[1]).max() / (np.abs(outs[0]).max() + 1e-9))
    check(f"mmq type {ty}", rel < 1e-4, f"max rel err {rel:.1e}")
    cu.free(X)
    cu.free(Y)

# 2b. a draft is a real token even when every score is NaN (the marker for "none" once read 200 GB past the table)
nan = np.full(128, np.nan, np.float32); ids = np.full(128, 0x7FFFFFFF, np.int32); V, I, O = cu.malloc(512), cu.malloc(512), cu.malloc(4)
got = []
for bv, bi in ((nan, ids), (np.arange(128, dtype=np.float32), np.arange(128, dtype=np.int32) * 7)):
    cu.htod(V, bv.ctypes.data, 512); cu.htod(I, bi.ctypes.data, 512)
    E.L_("k_argmax2d", 1, 32, [cu.u64(V), cu.u64(I), 128, cu.u64(O)]); E.d.sync()
    o = np.empty(1, np.int32); cu.dtoh(o.ctypes.data, O, 4); got.append(int(o[0]))
check("draft token is always valid", got == [0, 889], str(got))

# 2c. a conversation that goes on from a saved state leaves no unwritten row in the draft layer's cache
if E.has_mtp and E.Mh.full:
    turns = [{"who": "owner", "say": text[:3000]}]
    for i in range(3):
        out = []; c.generate(turns, {"heat": 0, "span": 12, "seed": 1}, out.append)
        turns += [{"who": "duet", "say": "".join(out)}, {"who": "owner", "say": text[3000 + 1500 * i:4500 + 1500 * i]}]
    n = E.pos - 2; r = np.empty(n * E.kvpb, np.uint8); cu.dtoh(r.ctypes.data, E.kc + E.Mh.fi * E.ctx * E.kvpb, r.nbytes)
    empty = np.nonzero(r.reshape(n, -1).max(axis=1) == 0)[0].tolist()
    check("no gap in the draft cache", not empty, str(empty[:8]))
if E.kv_elastic:
    had = {(id(pg), i) for pg in (E.kpg, E.vpg) for i in pg.have}
    E.kv_need(E.ctx)
    new = [(pg, i) for pg in (E.kpg, E.vpg) for i in pg.have if (id(pg), i) not in had]; most = 0
    for pg, i in new:
        r = np.empty(pg.page, np.uint8); cu.dtoh(r.ctypes.data, pg.base + i * pg.page, pg.page); most = max(most, int(r.max()))
    check("pages that join the window are empty", new and most == 0, f"{len(new)} pages")

# 3. aliased scratch == separate buffers (greedy text over a 2-chunk prompt)
def run():
    out = []
    c.generate([{"who": "user", "say": "In one sentence:\n" + text[:7000]}], {"heat": 0, "span": 24, "seed": 1}, out.append)
    return "".join(out)
if os.path.getsize(model) > 8 << 30:      # the second copy would not fit next to the first
    print(f"{passed} passed, {failed} failed (aliased scratch: checked with a small model)")
    sys.exit(1 if failed else 0)
a = run()
del c, E, pf
os.environ["DUET_PF_ALIAS"] = "0"
c = load()
b = run()
os.environ.pop("DUET_PF_ALIAS", None)
check("aliased prompt scratch", a == b and len(a) > 0, repr(a[:40]))

print(f"{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
