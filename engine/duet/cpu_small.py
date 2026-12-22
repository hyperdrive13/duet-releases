"""Duet's small CPU engine: a dense Qwen2/Qwen3/Llama-family model from Hugging Face safetensors, run on the CPU
with numpy (multithreaded BLAS), for always-on helper models next to the GPU model (the network guard, guard.js).

No outside inference engine: the forward pass is written here (RMSNorm, RoPE, grouped-query attention with a KV
cache, SwiGLU, tied or separate output head). Weights are kept in fp32 (a 0.5B model is ~2 GB of RAM).

  python cpu_small.py <model dir> --serve      line-JSON on stdin/stdout:
      {"id": 1, "messages": [{"role": "system"|"user"|"assistant", "content": "..."}], "max_tokens": 200}
   -> {"id": 1, "text": "...", "prompt_tokens": n, "out_tokens": n, "ms": n}
  python cpu_small.py <model dir> "prompt"     one answer (a quick check)
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import hf  # noqa: E402  (Duet's safetensors reader and tokenizer metadata)


def ftz(a):
    """Flush denormals to zero: silu of very negative values gives ~1e-42, and the CPU runs those up to ~100x
    slower inside the matmuls (measured: 935 -> ~60 ms a token on a 0.5B model)."""
    a[np.abs(a) < 1e-30] = 0.0
    return a


class SmallModel:
    def __init__(self, path: str, ctx: int = 4096):
        d = hf.folder(path)
        cfg = json.loads((d / "config.json").read_text(encoding="utf-8"))
        self.fam = cfg.get("model_type", "")
        if self.fam not in ("qwen2", "qwen3", "llama", "mistral"):
            raise RuntimeError(f"the CPU engine runs dense qwen2/qwen3/llama/mistral models, not {self.fam}")
        self.ne, self.L = cfg["hidden_size"], cfg["num_hidden_layers"]
        self.H, self.KV = cfg["num_attention_heads"], cfg.get("num_key_value_heads", cfg["num_attention_heads"])
        self.hd = cfg.get("head_dim") or self.ne // self.H
        self.eps = float(cfg.get("rms_norm_eps", 1e-6))
        self.theta = float(cfg.get("rope_theta", 10000.0))
        self.ctx = ctx
        st = hf._quantized(hf._safetensors(sorted(d.glob("*.safetensors"))), cfg)
        W = {}
        for k, (dt, shape, raw) in st.items():
            x = raw.reshape(-1) if dt == "F32!" else hf._f32(dt, raw)
            W[k] = ftz(np.ascontiguousarray(np.asarray(x, dtype=np.float32).reshape(shape)))   # denormal weights too
        g = lambda k: W.get(k)
        self.emb = g("model.embed_tokens.weight")
        self.out = g("lm_head.weight") if g("lm_head.weight") is not None else self.emb
        self.norm = g("model.norm.weight")
        self.layers = []
        for l in range(self.L):
            p = f"model.layers.{l}."
            y = {k: g(p + n) for k, n in (("an", "input_layernorm.weight"), ("fn", "post_attention_layernorm.weight"),
                                          ("q", "self_attn.q_proj.weight"), ("k", "self_attn.k_proj.weight"), ("v", "self_attn.v_proj.weight"),
                                          ("o", "self_attn.o_proj.weight"), ("bq", "self_attn.q_proj.bias"), ("bk", "self_attn.k_proj.bias"),
                                          ("bv", "self_attn.v_proj.bias"), ("qn", "self_attn.q_norm.weight"), ("kn", "self_attn.k_norm.weight"),
                                          ("g", "mlp.gate_proj.weight"), ("u", "mlp.up_proj.weight"), ("d", "mlp.down_proj.weight"))}
            # one matmul for q|k|v and one for gate|up (transposed once: x @ W.T as x @ Wt)
            y["qkv"] = np.ascontiguousarray(np.concatenate([y["q"], y["k"], y["v"]], 0).T)
            y["bqkv"] = np.concatenate([y["bq"], y["bk"], y["bv"]]) if y["bq"] is not None else None
            y["gu"] = np.ascontiguousarray(np.concatenate([y["g"], y["u"]], 0).T)
            y["oT"], y["dT"] = np.ascontiguousarray(y["o"].T), np.ascontiguousarray(y["d"].T)
            for k in ("q", "k", "v", "g", "u", "o", "d", "bq", "bk", "bv"):
                y.pop(k, None)
            self.layers.append(y)
        self.outT = np.ascontiguousarray(self.out.T)
        inv = 1.0 / (self.theta ** (np.arange(0, self.hd, 2, dtype=np.float64) / self.hd))
        ang = np.outer(np.arange(ctx, dtype=np.float64), inv)
        self.cos, self.sin = np.cos(ang).astype(np.float32), np.sin(ang).astype(np.float32)
        # tokenizer and chat template: the same code Duet Core uses
        meta = hf.tokenizer_meta(d)
        import core   # BPE tokenizer
        self.tok = core.BPE(meta)
        import jinja2.sandbox
        env = jinja2.sandbox.ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
        env.globals["raise_exception"] = lambda m: (_ for _ in ()).throw(Exception(m))
        env.filters["tojson"] = lambda v, indent=None, **_: json.dumps(v, ensure_ascii=False, indent=indent)
        tpl = meta.get("tokenizer.chat_template")
        self.template = env.from_string(tpl) if tpl else None
        self.stops = {i for i in (meta.get("tokenizer.ggml.eos_token_id"),) if i is not None}
        for s in ("<|im_end|>", "<|endoftext|>", "<|eot_id|>", "<|end|>"):
            if s in self.tok.special:
                self.stops.add(self.tok.special[s])
        self.reset()

    def reset(self):
        self.kc = np.zeros((self.L, self.ctx, self.KV, self.hd), np.float32)
        self.vc = np.zeros((self.L, self.ctx, self.KV, self.hd), np.float32)
        self.pos = 0
        self.hist = []

    def rms(self, x, w):
        return ftz(x * (1.0 / np.sqrt((x * x).mean(-1, keepdims=True) + self.eps)) * w)

    def rope(self, x, p0):
        # x [T, heads, hd], neox halves
        T = x.shape[0]
        c, s = self.cos[p0:p0 + T][:, None, :], self.sin[p0:p0 + T][:, None, :]
        h = self.hd // 2
        a, b = x[..., :h], x[..., h:]
        return np.concatenate([a * c - b * s, a * s + b * c], -1)

    def forward(self, toks):
        """Reads toks after self.hist; returns the logits of the last one."""
        T, p0 = len(toks), self.pos
        if p0 + T > self.ctx:
            raise RuntimeError("context full")
        x = self.emb[np.asarray(toks)]
        H, KV, hd = self.H, self.KV, self.hd
        grp = H // KV
        mask = None
        if T > 1:
            mask = np.triu(np.full((T, p0 + T), -np.inf, np.float32), k=p0 + 1)
        for l, y in enumerate(self.layers):
            h = self.rms(x, y["an"])
            qkv = h @ y["qkv"]
            if y["bqkv"] is not None:
                qkv += y["bqkv"]
            q = qkv[:, :H * hd].reshape(T, H, hd)
            k = qkv[:, H * hd:(H + KV) * hd].reshape(T, KV, hd)
            v = qkv[:, (H + KV) * hd:].reshape(T, KV, hd)
            if y["qn"] is not None:
                q = self.rms(q, y["qn"]); k = self.rms(k, y["kn"])
            q, k = self.rope(q, p0), self.rope(k, p0)
            self.kc[l, p0:p0 + T], self.vc[l, p0:p0 + T] = k, v
            K, V = self.kc[l, :p0 + T], self.vc[l, :p0 + T]        # [S, KV, hd]
            qg = q.reshape(T, KV, grp, hd).transpose(1, 2, 0, 3)  # [KV, grp, T, hd]
            att = np.einsum("kgtd,skd->kgts", qg, K) * np.float32(1.0 / np.sqrt(hd))   # stays float32 (a float64 scalar promoted everything: 15x slower)
            if mask is not None:
                att = att + mask
            att = att - att.max(-1, keepdims=True)
            np.exp(att, out=att)
            att /= att.sum(-1, keepdims=True)
            o = np.einsum("kgts,skd->tkgd", att, V).reshape(T, H * hd)
            x = x + ftz(o) @ y["oT"]
            h = self.rms(x, y["fn"])
            gu = h @ y["gu"]
            f = gu.shape[1] // 2
            g, u = gu[:, :f], gu[:, f:]
            x = x + ftz((g / (1.0 + np.exp(-g))) * u) @ y["dT"]
        self.pos += T
        self.hist += list(toks)
        return self.rms(x[-1], self.norm) @ self.outT

    def prompt(self, messages):
        if self.template is not None:
            return self.template.render(messages=messages, add_generation_prompt=True)
        return "".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>\n" for m in messages) + "<|im_start|>assistant\n"

    def answer(self, messages, max_tokens=200):
        ids = self.tok.encode(self.prompt(messages))
        # reuse the cached part of the prompt (the guard's system prompt stays the same)
        n = 0
        while n < min(len(ids) - 1, len(self.hist)) and self.hist[n] == ids[n]:
            n += 1
        self.pos = n; self.hist = self.hist[:n]
        t0 = time.perf_counter()
        logits = self.forward(ids[n:])
        out = []
        for _ in range(max_tokens):
            t = int(np.argmax(logits))
            if t in self.stops:
                break
            out.append(t)
            if self.pos + 1 >= self.ctx:
                break
            logits = self.forward([t])
        text = b"".join(self.tok.piece_bytes(t) for t in out).decode("utf-8", "replace")
        return {"text": text, "prompt_tokens": len(ids), "read": len(ids) - n, "out_tokens": len(out), "ms": round((time.perf_counter() - t0) * 1000)}


def main():
    if len(sys.argv) < 2:
        print(__doc__); return
    m = SmallModel(sys.argv[1], ctx=int(os.environ.get("DUET_SMALL_CTX", "4096")))
    if len(sys.argv) > 2 and sys.argv[2] != "--serve":
        r = m.answer([{"role": "user", "content": sys.argv[2]}], 120)
        print(json.dumps(r, ensure_ascii=False)); return
    sys.stdout.write(json.dumps({"ready": True, "model": Path(sys.argv[1]).name}) + "\n"); sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            r = m.answer(req.get("messages") or [], int(req.get("max_tokens") or 200))
            r["id"] = req.get("id")
        except Exception as ex:  # noqa: BLE001
            r = {"id": None, "error": str(ex)[:300]}
        sys.stdout.write(json.dumps(r, ensure_ascii=False) + "\n"); sys.stdout.flush()


if __name__ == "__main__":
    main()
