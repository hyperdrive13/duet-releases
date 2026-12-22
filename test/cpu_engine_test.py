"""CPU engine building blocks against Duet's tested kernels, on real GGUF weights:
  python test/cpu_engine_test.py [model.gguf]
dequant_row (numpy) . x  ==  cm_rowdot (cpumoe.c, used by the GPU engine's CPU tier) for every quant type in the file,
and cm_matvec (new, multi-row) == dequantized matmul. Skips when no GGUF is found."""
import os
import sys
import ctypes as C
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "engine" / "duet"))
import gguf, cpu_tier            # noqa: E402
from cpu_engine import dequant_row   # noqa: E402

CANDS = [sys.argv[1] if len(sys.argv) > 1 else "", os.environ.get("DUET_TEST_GGUF", ""),
         r"D:\Models\duet-build\qwen36-35b-a3b-heretic\Qwen3.6-35B-A3B-uncensored-heretic-Native-MTP-Preserved-Q4_K_M.gguf"]
path = next((p for p in CANDS if p and os.path.exists(p)), None)
if not path:
    print("skip: no GGUF"); sys.exit(0)
_, T, _ = gguf.read([path])
lib = cpu_tier.load()
lib.cm_init.argtypes = [C.c_int]; lib.cm_init(4)
lib.cm_rowdot.argtypes = [C.c_int, C.c_void_p, C.c_void_p, C.c_int]; lib.cm_rowdot.restype = C.c_float
lib.cm_matvec.argtypes = [C.c_int, C.c_void_p, C.c_uint64, C.c_int, C.c_int, C.c_void_p, C.c_int, C.c_void_p, C.c_int]
rng = np.random.default_rng(0)
passed = failed = 0
seen = set()
for name, t in T.items():
    if t.type in seen or t.type not in (8, 12, 13, 14) or t.ne[0] % 256 or len([v for v in t.ne if v > 1]) != 2:
        continue
    seen.add(t.type)
    x = rng.standard_normal(t.ne[0]).astype(np.float32)
    errs = []
    for r in (0, 1, t.rows // 2, t.rows - 1):
        ref = float(lib.cm_rowdot(t.type, t.file.addr + t.off + r * t.rb, x.ctypes.data, t.ne[0]))
        w = dequant_row(t, r)
        got = float(w @ x)
        errs.append(abs(ref - got) / (float(np.linalg.norm(w * x)) + 1e-6))   # relative to the size of the terms (a dot product can be ~0)
    ok = max(errs) < 2e-2   # cm_rowdot quantizes x to int8 (q8k): ~1% differences are its own rounding
    passed += ok; failed += not ok
    print(("ok  " if ok else "FAIL"), f"dequant_row type {t.type} ({name}) max rel diff {max(errs):.1e}")
    # multi-row matvec vs the dequantized matrix (first 64 rows)
    X = rng.standard_normal((5, t.ne[0])).astype(np.float32)
    rows = min(64, t.rows)
    Y = np.empty((5, t.rows), np.float32)
    rc = lib.cm_matvec(t.type, t.file.addr + t.off, t.rb, t.rows, t.ne[0], X.ctypes.data, 5, Y.ctypes.data, t.rows)
    W = np.stack([dequant_row(t, r) for r in range(rows)])
    ref = X @ W.T
    rel = float(np.abs(Y[:, :rows] - ref).max() / (np.abs(ref).max() + 1e-6))
    ok = rc == 0 and rel < 2e-2
    passed += ok; failed += not ok
    print(("ok  " if ok else "FAIL"), f"cm_matvec type {t.type}, 5 rows: rel diff {rel:.1e}")
print(f"{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
