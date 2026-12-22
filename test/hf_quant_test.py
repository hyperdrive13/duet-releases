"""python test/hf_quant_test.py : GPTQ / AWQ / FP8 dequantization in engine/duet/hf.py (numpy only, no model)."""
import sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "engine" / "duet"))
import hf  # noqa: E402

rng = np.random.default_rng(0)
ok = 0


def check(name, cond):
    global ok
    if not cond:
        raise SystemExit(f"FAIL {name}")
    ok += 1
    print("ok", name)


def pack_rows(q, bits):
    pk = 32 // bits
    q = q.astype(np.uint64).reshape(-1, pk, q.shape[1])
    w = np.zeros((q.shape[0], q.shape[2]), np.uint64)
    for j in range(pk):
        w |= q[:, j, :] << np.uint64(bits * j)
    return w.astype(np.uint32).view(np.int32)


def pack_cols(q, bits, order=None):
    pk = 32 // bits
    q = q.astype(np.uint64).reshape(q.shape[0], -1, pk)
    if order is not None:
        q = q[:, :, order]
    w = np.zeros(q.shape[:2], np.uint64)
    for j in range(pk):
        w |= q[:, :, j] << np.uint64(bits * j)
    return w.astype(np.uint32).view(np.int32)


n_in, n_out, G = 256, 64, 128
q = rng.integers(0, 16, (n_in, n_out))
z = rng.integers(0, 16, (n_in // G, n_out))
s = rng.random((n_in // G, n_out)).astype(np.float16) + np.float16(0.01)
gi = np.arange(n_in) // G
want = ((q - z[gi]) * s.astype(np.float32)[gi]).T

w = hf.dequant_gptq(pack_rows(q, 4), pack_cols(np.clip(z - 1, 0, 15), 4), s, None, 4, G)
want1 = ((q - (np.clip(z - 1, 0, 15) + 1)[gi]) * s.astype(np.float32)[gi]).T
check("gptq v1 4-bit", np.allclose(w, want1))
w = hf.dequant_gptq(pack_rows(q, 4), pack_cols(z, 4), s, None, 4, G, v2=True)
check("gptq v2 4-bit", np.allclose(w, want))
q8 = rng.integers(0, 256, (n_in, n_out)); z8 = rng.integers(0, 256, (n_in // G, n_out))
w = hf.dequant_gptq(pack_rows(q8, 8), pack_cols(z8, 8), s, gi.astype(np.int32), 8, G, v2=True)
check("gptq 8-bit g_idx", np.allclose(w, ((q8 - z8[gi]) * s.astype(np.float32)[gi]).T))
order = [0, 2, 4, 6, 1, 3, 5, 7]
w = hf.dequant_awq(pack_cols(q, 4, order), pack_cols(z, 4, order), s, 4, G)
check("awq gemm 4-bit", np.allclose(w, want))
t = hf._fp8_table(False)
check("fp8 e4m3 values", t[0x38] == 1.0 and t[0x7E] == 448.0 and t[0xB8] == -1.0 and t[0x01] == 2.0 ** -9 and np.isnan(t[0x7F]))
t = hf._fp8_table(True)
check("fp8 e5m2 values", t[0x3C] == 1.0 and t[0x7B] == 57344.0 and np.isinf(t[0x7C]))
W = rng.standard_normal((200, 300)).astype(np.float32)
sb = rng.random((2, 3)).astype(np.float32)
full = np.repeat(np.repeat(sb, 128, 0), 128, 1)[:200, :300]
check("fp8 block scale", np.allclose(hf.dequant_fp8(W, sb, True), W * full))
sc = rng.random((200, 1)).astype(np.float32)
check("fp8 channel scale", np.allclose(hf.dequant_fp8(W, sc, False), W * sc))
print(f"{ok} passed")
