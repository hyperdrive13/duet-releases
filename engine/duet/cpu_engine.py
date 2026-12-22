"""Duet's CPU engine for GGUF models: Qwen3-MoE (e.g. Qwen3-30B-A3B) and dense Qwen2/Qwen3/Llama, run on the CPU from
the memory-mapped file with Duet's own AVX2 kernels (cpumoe.c: K-quant / Q8_0 matvecs, routed experts on all
cores). No outside inference engine.

Weights are read in place (4-bit stays 4-bit: ~1.8 GB of reads a token for a 30B-A3B), prompts are read 8 tokens a
pass (each weight row once for all 8), the KV cache is fp16. Safety: it refuses to load when free RAM would drop
below a margin, runs its worker threads below normal priority, and uses a bounded number of threads.

  python cpu_engine.py <model.gguf> --serve     line-JSON on stdin/stdout (same protocol as cpu_small.py, plus
                                                 "stream": true -> {"id", "piece"} lines before the final one)
  python cpu_engine.py <model.gguf> "prompt"    one answer with timings
"""
from __future__ import annotations

import ctypes as C
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gguf      # noqa: E402
import cpu_tier  # noqa: E402  (cpumoe.dll + its Job struct)

MAXK = 16


# ---------------------------------------------------------------------------------- single-row dequant (numpy)
def _f16(b):
    return np.frombuffer(b, dtype=np.float16).astype(np.float32)


def dequant_row(t: gguf.Tensor, r: int) -> np.ndarray:
    """Row r of a 2D tensor as float32 (embeddings: one row a token)."""
    n, rb = t.ne[0], t.rb
    raw = t.file.arr[t.off + r * rb:t.off + (r + 1) * rb]
    if t.type == 0:
        return raw.view(np.float32).copy()
    if t.type == 1:
        return raw.view(np.float16).astype(np.float32)
    if t.type == 30:
        return (raw.view(np.uint16).astype(np.uint32) << 16).view(np.float32)
    if t.type == 8:   # Q8_0: f16 d + 32 int8
        b = raw.reshape(-1, 34)
        d = b[:, :2].copy().view(np.float16).astype(np.float32)
        q = b[:, 2:].view(np.int8).astype(np.float32)
        return (q * d).reshape(-1)
    if t.type in (12, 13):   # Q4_K / Q5_K
        bs = 144 if t.type == 12 else 176
        b = raw.reshape(-1, bs)
        d = b[:, 0:2].copy().view(np.float16).astype(np.float32)[:, 0]
        dm = b[:, 2:4].copy().view(np.float16).astype(np.float32)[:, 0]
        sc = b[:, 4:16].astype(np.int32)
        s = np.zeros((len(b), 8), np.int32); m = np.zeros((len(b), 8), np.int32)
        for j in range(8):
            if j < 4:
                s[:, j] = sc[:, j] & 63; m[:, j] = sc[:, j + 4] & 63
            else:
                s[:, j] = (sc[:, j + 4] & 0xF) | ((sc[:, j - 4] >> 6) << 4)
                m[:, j] = (sc[:, j + 4] >> 4) | ((sc[:, j] >> 6) << 4)
        qs = b[:, 16:144] if t.type == 12 else b[:, 48:176]
        qh = b[:, 16:48] if t.type == 13 else None
        out = np.empty((len(b), 256), np.float32)
        for j in range(8):
            q = qs[:, 32 * (j // 2):32 * (j // 2) + 32]
            v = (q & 0xF) if j % 2 == 0 else (q >> 4)
            v = v.astype(np.float32)
            if qh is not None:
                v += (((qh >> j) & 1) * 16).astype(np.float32)
            out[:, 32 * j:32 * j + 32] = d[:, None] * s[:, j:j + 1] * v - dm[:, None] * m[:, j:j + 1]
        return out.reshape(-1)
    if t.type == 14:   # Q6_K
        b = raw.reshape(-1, 210)
        ql, qh, sc = b[:, :128], b[:, 128:192], b[:, 192:208].view(np.int8).astype(np.float32)
        d = b[:, 208:210].copy().view(np.float16).astype(np.float32)[:, 0]
        out = np.empty((len(b), 256), np.float32)
        for h in range(2):
            L, H = ql[:, 64 * h:64 * h + 64].astype(np.int32), qh[:, 32 * h:32 * h + 32].astype(np.int32)
            for l in range(32):
                q1 = ((L[:, l] & 0xF) | (((H[:, l] >> 0) & 3) << 4)) - 32
                q2 = ((L[:, l + 32] & 0xF) | (((H[:, l] >> 2) & 3) << 4)) - 32
                q3 = ((L[:, l] >> 4) | (((H[:, l] >> 4) & 3) << 4)) - 32
                q4 = ((L[:, l + 32] >> 4) | (((H[:, l] >> 6) & 3) << 4)) - 32
                base = 128 * h
                is_ = 8 * h + l // 16
                out[:, base + l] = d * sc[:, is_] * q1
                out[:, base + l + 32] = d * sc[:, is_ + 2] * q2
                out[:, base + l + 64] = d * sc[:, is_ + 4] * q3
                out[:, base + l + 96] = d * sc[:, is_ + 6] * q4
        return out.reshape(-1)
    raise RuntimeError(f"no dequant for type {t.type} ({t.name})")


def small(t: gguf.Tensor) -> np.ndarray:
    """A small float tensor (norm weights, router) as float32."""
    if t.type in (0, 1, 30):
        return np.concatenate([dequant_row(t, r) for r in range(t.rows)]).reshape(t.rows, t.ne[0]) if t.rows > 1 else dequant_row(t, 0)
    return np.stack([dequant_row(t, r) for r in range(t.rows)])


# ------------------------------------------------------------------------------------------- the engine
class CpuEngine:
    def __init__(self, path: str, ctx: int = 4096, threads: int | None = None, ram_margin_gb: float = 6.0):
        self.path = path
        size = sum(os.path.getsize(p) for p in [path])
        free = _free_ram()
        if free is not None and free - size / 2**30 < ram_margin_gb:
            raise RuntimeError(f"not enough free RAM: {free:.1f} GB free, the model needs {size / 2**30:.1f} GB plus a {ram_margin_gb:.0f} GB margin")
        import core
        self.meta = core.read_meta(path)
        _, self.T, self.files = gguf.read([path])
        a = self.meta["general.architecture"]
        g = lambda k, d=None: self.meta.get(f"{a}.{k}", d)
        self.arch = a
        self.ne, self.L = g("embedding_length"), g("block_count")
        self.H, self.KV = g("attention.head_count"), g("attention.head_count_kv")
        self.hd = g("attention.key_length") or self.ne // self.H
        self.eps = float(g("attention.layer_norm_rms_epsilon", 1e-6))
        self.theta = float(g("rope.freq_base", 10000.0))
        self.n_exp, self.k_exp = g("expert_count", 0) or 0, g("expert_used_count", 0) or 0
        self.ctx = min(ctx, int(g("context_length", ctx)))
        # routing knobs (measured in test/cpu_tune.py): experts used per token and the smallest weight worth reading
        self.topk = max(1, min(self.k_exp or 1, int(os.environ.get("DUET_CPU_TOPK", "0") or 0) or (self.k_exp or 1)))
        self.exp_min = float(os.environ.get("DUET_CPU_EXP_MIN", "0") or 0)
        self.lib = cpu_tier.load()
        lib = self.lib
        lib.cm_init.argtypes = [C.c_int]
        lib.cm_set_lowpri.argtypes = [C.c_int]
        lib.cm_matvec.argtypes = [C.c_int, C.c_void_p, C.c_uint64, C.c_int, C.c_int, C.c_void_p, C.c_int, C.c_void_p, C.c_int]
        lib.cm_run.argtypes = [C.c_void_p]
        lib.cm_set_lowpri(1)
        nt = threads or max(2, min(8, (os.cpu_count() or 8) // 2 - 1))
        lib.cm_init(nt)
        self.threads = nt
        T = self.T
        self.emb = T["token_embd.weight"]
        self.out = T.get("output.weight") or self.emb
        self.norm = small(T["output_norm.weight"])
        self.layers = []
        for l in range(self.L):
            p = f"blk.{l}."
            y = {"an": small(T[p + "attn_norm.weight"]), "fn": small(T[p + "ffn_norm.weight"]),
                 "q": T[p + "attn_q.weight"], "k": T[p + "attn_k.weight"], "v": T[p + "attn_v.weight"], "o": T[p + "attn_output.weight"],
                 "qn": small(T[p + "attn_q_norm.weight"]) if p + "attn_q_norm.weight" in T else None,
                 "kn": small(T[p + "attn_k_norm.weight"]) if p + "attn_k_norm.weight" in T else None,
                 "bq": small(T[p + "attn_q.bias"]) if p + "attn_q.bias" in T else None,
                 "bk": small(T[p + "attn_k.bias"]) if p + "attn_k.bias" in T else None,
                 "bv": small(T[p + "attn_v.bias"]) if p + "attn_v.bias" in T else None}
            if p + "ffn_gate_inp.weight" in T:   # MoE
                y["router"] = small(T[p + "ffn_gate_inp.weight"])           # [n_exp, ne]
                ge, ue, de = T[p + "ffn_gate_exps.weight"], T[p + "ffn_up_exps.weight"], T[p + "ffn_down_exps.weight"]
                job = cpu_tier.Job()
                job.g, job.u, job.dn = ge.file.addr + ge.off, ue.file.addr + ue.off, de.file.addr + de.off
                job.gsz, job.usz, job.dsz = ge.rb * ge.ne[1], ue.rb * ue.ne[1], de.rb * de.ne[1]
                job.rbg, job.rbu, job.rbd = ge.rb, ue.rb, de.rb
                job.tg, job.tu, job.td = ge.type, ue.type, de.type
                job.ne, job.ff, job.k = self.ne, ge.ne[1], self.k_exp
                job.pad = self.n_exp << 8
                y["job"] = job
            else:
                y["g"], y["u"], y["d"] = T[p + "ffn_gate.weight"], T[p + "ffn_up.weight"], T[p + "ffn_down.weight"]
            self.layers.append(y)
        inv = 1.0 / (self.theta ** (np.arange(0, self.hd, 2, dtype=np.float64) / self.hd))
        ang = np.outer(np.arange(self.ctx, dtype=np.float64), inv)
        self.cos, self.sin = np.cos(ang).astype(np.float32), np.sin(ang).astype(np.float32)
        self.kc = np.zeros((self.L, self.ctx, self.KV, self.hd), np.float16)
        self.vc = np.zeros((self.L, self.ctx, self.KV, self.hd), np.float16)
        # scratch for the expert jobs
        self.x8 = np.zeros((8, self.ne), np.float32)
        self.o8 = np.zeros((8, self.ne), np.float32)
        self.cid = np.full((8, MAXK), -1, np.int32)
        self.cw = np.zeros((8, MAXK), np.float32)
        # tokenizer + template (same code as Duet Core)
        self.tok = core.BPE(self.meta)
        import jinja2.sandbox
        env = jinja2.sandbox.ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
        env.globals["raise_exception"] = lambda m: (_ for _ in ()).throw(Exception(m))
        env.filters["tojson"] = lambda v, indent=None, **_: json.dumps(v, ensure_ascii=False, indent=indent)
        tpl = self.meta.get("tokenizer.chat_template")
        self.template = env.from_string(tpl) if tpl else None
        self.stops = {i for i in (self.meta.get("tokenizer.ggml.eos_token_id"),) if i is not None}
        for s in ("<|im_end|>", "<|endoftext|>", "<|eot_id|>", "<|end|>"):
            if s in self.tok.special:
                self.stops.add(self.tok.special[s])
        self.pos, self.hist = 0, []

    # ---------------------------------------------------------------------------------------- pieces
    def mv(self, t: gguf.Tensor, X: np.ndarray) -> np.ndarray:
        """X [R, n] (R <= 8) -> [R, rows] with the weight read once."""
        X = np.ascontiguousarray(X, dtype=np.float32)
        R = X.shape[0]
        Y = np.empty((R, t.rows), np.float32)
        r = self.lib.cm_matvec(t.type, t.file.addr + t.off, t.rb, t.rows, t.ne[0], X.ctypes.data, R, Y.ctypes.data, t.rows)
        if r != 0:
            raise RuntimeError(f"cm_matvec {r} on {t.name} (type {t.type})")
        return Y

    def rms(self, x, w):
        return x * (1.0 / np.sqrt((x * x).mean(-1, keepdims=True) + np.float32(self.eps))).astype(np.float32) * w

    def rope(self, x, p0):
        T = x.shape[0]
        c, s = self.cos[p0:p0 + T][:, None, :], self.sin[p0:p0 + T][:, None, :]
        h = self.hd // 2
        a, b = x[..., :h], x[..., h:]
        return np.concatenate([a * c - b * s, a * s + b * c], -1)

    def moe(self, y, h):
        R = h.shape[0]
        k = self.topk
        logits = h @ y["router"].T                                   # [R, n_exp]
        top = np.argpartition(-logits, k - 1, axis=1)[:, :k]
        sel = np.take_along_axis(logits, top, 1)
        w = np.exp(sel - sel.max(1, keepdims=True)); w /= w.sum(1, keepdims=True)   # softmax over the top k
        if self.exp_min > 0:
            # experts that would add almost nothing are not read (each skipped one saves ~4.5 MB of reads a token)
            keep = w >= self.exp_min
            keep[np.arange(R), w.argmax(1)] = True
            top = np.where(keep, top, -1); w = np.where(keep, w, 0); w /= w.sum(1, keepdims=True)
        self.cid[:] = -1; self.cw[:] = 0
        self.cid[:R, :k] = top; self.cw[:R, :k] = w
        self.x8[:R] = h
        job = y["job"]
        job.R = R
        job.x, job.cid, job.cw, job.out = self.x8.ctypes.data, self.cid.ctypes.data, self.cw.ctypes.data, self.o8.ctypes.data
        n = self.lib.cm_run(C.byref(job))
        if n < 0:
            raise RuntimeError(f"cm_run {n}")
        return self.o8[:R].copy()

    def forward(self, toks):
        """Reads up to 8 tokens; returns the logits of the last one."""
        R, p0 = len(toks), self.pos
        if p0 + R > self.ctx:
            raise RuntimeError("context full")
        x = np.stack([dequant_row(self.emb, t) for t in toks]).astype(np.float32)
        H, KV, hd = self.H, self.KV, self.hd
        grp = H // KV
        scale = np.float32(1.0 / np.sqrt(hd))
        mask = np.triu(np.full((R, p0 + R), -np.inf, np.float32), k=p0 + 1) if R > 1 else None
        for l, y in enumerate(self.layers):
            h = self.rms(x, y["an"])
            q = self.mv(y["q"], h); k = self.mv(y["k"], h); v = self.mv(y["v"], h)
            if y["bq"] is not None: q += y["bq"]; k += y["bk"]; v += y["bv"]
            q = q.reshape(R, H, hd); k = k.reshape(R, KV, hd); v = v.reshape(R, KV, hd)
            if y["qn"] is not None:
                q = self.rms(q, y["qn"]); k = self.rms(k, y["kn"])
            q, k = self.rope(q, p0), self.rope(k, p0)
            self.kc[l, p0:p0 + R], self.vc[l, p0:p0 + R] = k, v
            K = self.kc[l, :p0 + R].astype(np.float32); V = self.vc[l, :p0 + R].astype(np.float32)
            qg = q.reshape(R, KV, grp, hd).transpose(1, 2, 0, 3)                 # [KV, grp, R, hd]
            att = np.matmul(qg, K.transpose(1, 2, 0)[:, None]) * scale           # [KV, grp, R, S]
            if mask is not None:
                att = att + mask
            att = att - att.max(-1, keepdims=True); np.exp(att, out=att); att /= att.sum(-1, keepdims=True)
            o = np.matmul(att, V.transpose(1, 0, 2)[:, None])                    # [KV, grp, R, hd]
            o = o.transpose(2, 0, 1, 3).reshape(R, H * hd).astype(np.float32)
            x = x + self.mv(y["o"], o)
            h = self.rms(x, y["fn"])
            if "job" in y:
                x = x + self.moe(y, h)
            else:
                g, u = self.mv(y["g"], h), self.mv(y["u"], h)
                x = x + self.mv(y["d"], (g / (1.0 + np.exp(-g))) * u)
        self.pos += R
        self.hist += list(toks)
        return self.mv(self.out, self.rms(x[-1:], self.norm))[0]

    def prompt(self, messages):
        if self.template is not None:
            try:
                return self.template.render(messages=messages, add_generation_prompt=True, enable_thinking=False)
            except Exception:  # noqa: BLE001
                pass
        return "".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>\n" for m in messages) + "<|im_start|>assistant\n"

    def answer(self, messages, max_tokens=256, on_piece=None, temperature=0.0, seed=None):
        ids = self.tok.encode(self.prompt(messages))
        n = 0
        while n < min(len(ids) - 1, len(self.hist)) and self.hist[n] == ids[n]:
            n += 1
        self.pos = n; self.hist = self.hist[:n]
        t0 = time.perf_counter()
        rest = ids[n:]
        logits = None
        for i in range(0, len(rest), 8):
            logits = self.forward(rest[i:i + 8])
        t1 = time.perf_counter()
        rng = np.random.default_rng(seed)
        out, dec = [], b""
        for _ in range(max_tokens):
            if temperature and temperature > 0:
                z = (logits - logits.max()) / temperature
                p = np.exp(z); p /= p.sum()
                t = int(rng.choice(len(p), p=p))
            else:
                t = int(np.argmax(logits))
            if t in self.stops:
                break
            out.append(t)
            if on_piece:
                dec += self.tok.piece_bytes(t)
                try:
                    s = dec.decode("utf-8"); dec = b""; on_piece(s)
                except UnicodeDecodeError:
                    pass
            if self.pos + 1 >= self.ctx:
                break
            logits = self.forward([t])
        t2 = time.perf_counter()
        text = b"".join(self.tok.piece_bytes(t) for t in out).decode("utf-8", "replace")
        return {"text": text, "prompt_tokens": len(ids), "read": len(rest), "out_tokens": len(out),
                "prompt_tps": round(len(rest) / max(t1 - t0, 1e-6), 1), "decode_tps": round(len(out) / max(t2 - t1, 1e-6), 1),
                "ms": round((t2 - t0) * 1000)}


def _free_ram():
    """Available physical memory in GB (Windows: GlobalMemoryStatusEx, Linux: MemAvailable), or None."""
    try:
        if os.name == "nt":
            class MS(C.Structure):
                _fields_ = [("dwLength", C.c_ulong), ("dwMemoryLoad", C.c_ulong), ("ullTotalPhys", C.c_ulonglong), ("ullAvailPhys", C.c_ulonglong),
                            ("ullTotalPageFile", C.c_ulonglong), ("ullAvailPageFile", C.c_ulonglong), ("ullTotalVirtual", C.c_ulonglong),
                            ("ullAvailVirtual", C.c_ulonglong), ("ullAvailExtendedVirtual", C.c_ulonglong)]
            m = MS(); m.dwLength = C.sizeof(MS)
            C.windll.kernel32.GlobalMemoryStatusEx(C.byref(m))
            return m.ullAvailPhys / 2**30
        with open("/proc/meminfo") as f:          # not SC_AVPHYS_PAGES: that leaves out the file cache the kernel gives back
            return next(int(l.split()[1]) for l in f if l.startswith("MemAvailable:")) / 2**20
    except Exception:  # noqa: BLE001
        return None



def main():
    if len(sys.argv) < 2:
        print(__doc__); return
    ctx = int(os.environ.get("DUET_CPU_CTX", "4096"))
    th = int(os.environ.get("DUET_CPU_THREADS", "0") or 0) or None
    t0 = time.perf_counter()
    m = CpuEngine(sys.argv[1], ctx=ctx, threads=th)
    load_s = round(time.perf_counter() - t0, 1)
    if len(sys.argv) > 2 and sys.argv[2] != "--serve":
        r = m.answer([{"role": "user", "content": sys.argv[2]}], int(os.environ.get("DUET_CPU_MAX", "120")))
        r["load_s"] = load_s; r["threads"] = m.threads
        print(json.dumps(r, ensure_ascii=False)); return
    sys.stdout.write(json.dumps({"ready": True, "model": Path(sys.argv[1]).name, "threads": m.threads, "load_s": load_s}) + "\n"); sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            rid = req.get("id")
            cb = (lambda s: (sys.stdout.write(json.dumps({"id": rid, "piece": s}, ensure_ascii=False) + "\n"), sys.stdout.flush())) if req.get("stream") else None
            r = m.answer(req.get("messages") or [], int(req.get("max_tokens") or 256), on_piece=cb, temperature=float(req.get("temperature") or 0.0))
            r["id"] = rid
        except Exception as ex:  # noqa: BLE001
            r = {"id": None, "error": str(ex)[:300]}
        sys.stdout.write(json.dumps(r, ensure_ascii=False) + "\n"); sys.stdout.flush()


if __name__ == "__main__":
    main()
