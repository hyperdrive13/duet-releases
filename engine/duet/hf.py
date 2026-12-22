"""Hugging Face models for Duet Core 2: safetensors (BF16 / FP16 / FP32 / FP8 E4M3+E5M2 with tensor, row or block
scales; GPTQ 2/4/8-bit v1+v2 with act-order g_idx; AWQ GEMM 4-bit) + config.json + tokenizer.json.

Weights are converted at load to Q8_0 (32-value blocks, int8 + fp16 scale: practically lossless) so the same
q8/dp4a kernels run them; norms and biases stay FP32. Tensor names are mapped to the GGUF names Duet uses, and
the tokenizer / chat template are exposed under the GGUF metadata keys, so core.py and dcore.py treat an HF
folder like a GGUF file. Families: llama, mistral, qwen2, qwen3 (dense, standard attention).
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

import gguf

FAMILIES = {"llama", "mistral", "qwen2", "qwen3"}
# GGUF architectures that run on the standard-attention path (dense or MoE: router softmax, top-k renormalized)
STD_ARCHS = FAMILIES | {"qwen3moe", "qwen2moe", "mixtral"}


def is_hf(path: str) -> bool:
    p = Path(path)
    return (p.is_dir() and (p / "config.json").exists()) or (p.suffix == ".safetensors")


def folder(path: str) -> Path:
    p = Path(path)
    return p if p.is_dir() else p.parent


class MemFile:
    """In-memory stand-in for gguf.File (converted tensors)."""

    def __init__(self, arr: np.ndarray, name="mem"):
        self.path = name
        self.arr = np.ascontiguousarray(arr).view(np.uint8).reshape(-1)
        self.addr = self.arr.__array_interface__["data"][0]

    def close(self):
        self.arr = None


def _safetensors(files):
    out = {}
    for f in files:
        with open(f, "rb") as fh:
            (n,) = struct.unpack("<Q", fh.read(8))
            head = json.loads(fh.read(n))
        mm = np.memmap(f, dtype=np.uint8, mode="r")
        base = 8 + n
        for k, v in head.items():
            if k == "__metadata__":
                continue
            a, b = v["data_offsets"]
            out[k] = (v["dtype"], v["shape"], mm[base + a: base + b])
    return out


def _fp8_table(e5m2: bool) -> np.ndarray:
    """All 256 FP8 codes -> float32 (E4M3 'fn': no infinities, 0x7F/0xFF = NaN; E5M2: IEEE-like)."""
    c = np.arange(256, dtype=np.uint32)
    s = np.where(c & 0x80, -1.0, 1.0)
    if e5m2:
        e, m, bias, mb = (c >> 2) & 0x1F, c & 0x3, 15, 2
    else:
        e, m, bias, mb = (c >> 3) & 0xF, c & 0x7, 7, 3
    norm = (1 + m / (1 << mb)) * np.power(2.0, e.astype(np.float64) - bias)
    sub = (m / (1 << mb)) * np.power(2.0, 1 - bias)
    v = s * np.where(e == 0, sub, norm)
    if e5m2:
        v = np.where(e == 31, np.where(m == 0, s * np.inf, np.nan), v)
    else:
        v = np.where((c & 0x7F) == 0x7F, np.nan, v)
    return v.astype(np.float32)


_FP8 = {}


def _f32(dtype, raw):
    if dtype == "BF16":
        return (raw.view(np.uint16).astype(np.uint32) << 16).view(np.float32)
    if dtype == "F16":
        return raw.view(np.float16).astype(np.float32)
    if dtype == "F32":
        return raw.view(np.float32)
    if dtype in ("F8_E4M3", "F8_E5M2"):
        if dtype not in _FP8:
            _FP8[dtype] = _fp8_table(dtype == "F8_E5M2")
        return _FP8[dtype][np.asarray(raw).view(np.uint8)]
    raise ValueError(f"safetensors dtype {dtype} is not supported yet (BF16/F16/F32/F8)")


def _ints(dtype, raw):
    return np.asarray(raw).view({"I32": np.int32, "U32": np.uint32, "I64": np.int64, "I16": np.int16, "U8": np.uint8, "I8": np.int8}[dtype])


def _unpack_rows(q: np.ndarray, bits: int) -> np.ndarray:
    """int32 words packed along axis 0 (GPTQ qweight [in/pk, out]) -> [in, out] codes."""
    pk = 32 // bits
    w = q.view(np.uint32)
    sh = (np.arange(pk, dtype=np.uint32) * bits)[None, :, None]
    out = (w[:, None, :] >> sh) & ((1 << bits) - 1)
    return out.reshape(-1, q.shape[1])


def _unpack_cols(q: np.ndarray, bits: int) -> np.ndarray:
    """int32 words packed along axis 1 ([rows, out/pk]) -> [rows, out] codes, in plain order."""
    pk = 32 // bits
    w = q.view(np.uint32)
    sh = (np.arange(pk, dtype=np.uint32) * bits)[None, None, :]
    return ((w[:, :, None] >> sh) & ((1 << bits) - 1)).reshape(q.shape[0], -1)


AWQ_REVERSE = np.array([0, 4, 1, 5, 2, 6, 3, 7])   # AWQ GEMM packs columns in the order 0 2 4 6 1 3 5 7


def dequant_gptq(qweight, qzeros, scales, g_idx, bits, group, v2=False):
    """GPTQ (AutoGPTQ/GPTQModel layout) -> float32 [out, in]."""
    if bits not in (2, 4, 8):
        raise RuntimeError(f"GPTQ {bits}-bit is not supported (2/4/8)")
    q = _unpack_rows(qweight, bits).astype(np.float32)                      # [in, out]
    n_in = q.shape[0]
    z = _unpack_cols(qzeros, bits).astype(np.float32)[:, :q.shape[1]]      # [groups, out]
    if not v2:
        z = z + 1                                                           # v1 checkpoints store zero - 1
    g = np.asarray(g_idx).astype(np.int64) if g_idx is not None else (np.arange(n_in) // (group if group > 0 else n_in))
    w = (q - z[g]) * scales.astype(np.float32)[g]
    return np.ascontiguousarray(w.T)


def dequant_awq(qweight, qzeros, scales, bits, group):
    """AWQ GEMM layout -> float32 [out, in]."""
    if bits != 4:
        raise RuntimeError("AWQ: only 4-bit is supported")
    def cols(x):
        u = _unpack_cols(x, 4)
        return u.reshape(u.shape[0], -1, 8)[:, :, AWQ_REVERSE].reshape(u.shape[0], -1)
    q = cols(qweight).astype(np.float32)                                    # [in, out]
    z = cols(qzeros).astype(np.float32)                                     # [groups, out]
    n_in = q.shape[0]
    g = np.arange(n_in) // (group if group > 0 else n_in)
    w = (q - z[g]) * scales.astype(np.float32)[g]
    return np.ascontiguousarray(w.T)


def dequant_fp8(w: np.ndarray, scale: np.ndarray | None, inv: bool, block=None) -> np.ndarray:
    """FP8 [out, in] with a scale: scalar, per output row ([out] / [out, 1]) or per block ([out/bo, in/bi])."""
    if scale is None:
        return w
    s = scale.astype(np.float32)
    if s.size == 1:
        return w * float(s.reshape(-1)[0])
    if s.ndim == 1 or (s.ndim == 2 and s.shape[1] == 1):
        return w * s.reshape(-1, 1)
    bo, bi = block if block else (128, 128)    # weight_block_size; the last block of a row/column may be partial
    if -(-w.shape[0] // bo) != s.shape[0] or -(-w.shape[1] // bi) != s.shape[1]:
        bo, bi = -(-w.shape[0] // s.shape[0]), -(-w.shape[1] // s.shape[1])
    full = np.repeat(np.repeat(s, bo, axis=0), bi, axis=1)[:w.shape[0], :w.shape[1]]
    return w * full


def _quantized(st: dict, cfg: dict) -> dict:
    """Replaces GPTQ/AWQ/FP8 module tensors by plain float '<module>.weight' entries (dtype 'F32!')."""
    qc = cfg.get("quantization_config") or {}
    method = str(qc.get("quant_method", "")).lower()
    bits = int(qc.get("bits", qc.get("w_bit", 4)) or 4)
    group = int(qc.get("group_size", qc.get("q_group_size", 128)) or -1)
    out = dict(st)
    mods = {k[:-len(".qweight")] for k in st if k.endswith(".qweight")}
    for m in mods:
        qw = _ints(st[m + ".qweight"][0], st[m + ".qweight"][2]).reshape(st[m + ".qweight"][1])
        qz = _ints(st[m + ".qzeros"][0], st[m + ".qzeros"][2]).reshape(st[m + ".qzeros"][1])
        sc = _f32(st[m + ".scales"][0], st[m + ".scales"][2]).reshape(st[m + ".scales"][1])
        if method == "awq" or (method != "gptq" and qw.shape[1] * (32 // bits) == sc.shape[1]):
            w = dequant_awq(qw, qz, sc, bits, group)
        else:
            gi = st.get(m + ".g_idx")
            gi = _ints(gi[0], gi[2]) if gi is not None else None
            if gi is not None and gi.size and np.all(gi == 0) and group > 0:
                gi = None    # some exporters write zeros when there is no act-order
            v2 = str(qc.get("checkpoint_format", "")).lower() == "gptq_v2"
            w = dequant_gptq(qw, qz, sc, gi, bits, group, v2)
        for suf in (".qweight", ".qzeros", ".scales", ".g_idx"):
            out.pop(m + suf, None)
        out[m + ".weight"] = ("F32!", list(w.shape), w)
    for k, (dt, shape, raw) in st.items():
        if dt in ("F8_E4M3", "F8_E5M2") and k.endswith(".weight"):
            m = k[:-len(".weight")]
            inv = out.pop(m + ".weight_scale_inv", None)
            sc = inv if inv is not None else out.pop(m + ".weight_scale", None)
            out.pop(m + ".input_scale", None)
            s = _f32(sc[0], sc[2]).reshape(sc[1]) if sc is not None else None
            w = _f32(dt, raw).reshape(shape)
            out[k] = ("F32!", list(shape), dequant_fp8(w, s, inv is not None, qc.get("weight_block_size")))
    return out


def q8_0(x: np.ndarray) -> np.ndarray:
    """rows of floats -> GGUF Q8_0 bytes (34 per 32 values)."""
    b = x.reshape(-1, 32).astype(np.float32)
    amax = np.abs(b).max(axis=1)
    d = amax / 127.0
    inv = np.where(d > 0, 1.0 / np.where(d > 0, d, 1), 0)
    q = np.clip(np.rint(b * inv[:, None]), -127, 127).astype(np.int8)
    out = np.empty(len(b), dtype=[("d", "<f2"), ("q", "i1", 32)])
    out["d"] = d.astype(np.float16)
    out["q"] = q
    return out.view(np.uint8)


def read(path: str):
    """(meta, tensors, files) like gguf.read."""
    d = folder(path)
    cfg = json.loads((d / "config.json").read_text(encoding="utf-8"))
    fam = cfg.get("model_type", "")
    if fam not in FAMILIES:
        raise RuntimeError(f"Hugging Face model type '{fam}' is not supported yet ({', '.join(sorted(FAMILIES))})")
    files = sorted(d.glob("*.safetensors"))
    if not files:
        raise RuntimeError(f"no .safetensors files in {d}")
    st = _quantized(_safetensors(files), cfg)
    H, L, ne = cfg["num_attention_heads"], cfg["num_hidden_layers"], cfg["hidden_size"]
    hd = cfg.get("head_dim") or ne // H
    a = fam
    meta = {
        "general.architecture": a, "general.name": d.name, "duet.family": "std",
        f"{a}.embedding_length": ne, f"{a}.block_count": L, f"{a}.attention.head_count": H,
        f"{a}.attention.head_count_kv": cfg.get("num_key_value_heads", H), f"{a}.attention.key_length": hd,
        f"{a}.rope.dimension_count": hd, f"{a}.rope.freq_base": float(cfg.get("rope_theta", 10000.0)),
        f"{a}.attention.layer_norm_rms_epsilon": float(cfg.get("rms_norm_eps", 1e-6)),
        f"{a}.feed_forward_length": cfg.get("intermediate_size", 0), f"{a}.context_length": cfg.get("max_position_embeddings", 4096),
    }
    meta.update(tokenizer_meta(d))
    names = {"model.embed_tokens.weight": "token_embd.weight", "model.norm.weight": "output_norm.weight", "lm_head.weight": "output.weight"}
    per = {"input_layernorm.weight": "attn_norm.weight", "post_attention_layernorm.weight": "post_attention_norm.weight",
           "self_attn.q_proj.weight": "attn_q.weight", "self_attn.k_proj.weight": "attn_k.weight", "self_attn.v_proj.weight": "attn_v.weight",
           "self_attn.o_proj.weight": "attn_output.weight", "self_attn.q_proj.bias": "attn_q.bias", "self_attn.k_proj.bias": "attn_k.bias",
           "self_attn.v_proj.bias": "attn_v.bias", "self_attn.q_norm.weight": "attn_q_norm.weight", "self_attn.k_norm.weight": "attn_k_norm.weight",
           "mlp.gate_proj.weight": "ffn_gate.weight", "mlp.up_proj.weight": "ffn_up.weight", "mlp.down_proj.weight": "ffn_down.weight"}
    for l in range(L):
        for k, v in per.items():
            names[f"model.layers.{l}.{k}"] = f"blk.{l}.{v}"
    T, mem = {}, []
    for hk, (dt, shape, raw) in st.items():
        gk = names.get(hk)
        if gk is None:
            continue
        x = raw.reshape(-1) if dt == "F32!" else _f32(dt, raw)
        if len(shape) == 2 and shape[1] % 32 == 0:  # matrix [out, in] -> Q8_0 rows of `in`
            buf = q8_0(x)
            t = 8
            ne_ = [shape[1], shape[0]]
        else:
            buf = np.ascontiguousarray(x, dtype=np.float32)
            t = 0
            ne_ = list(reversed(shape)) if len(shape) > 1 else [shape[0]]
        f = MemFile(buf, gk)
        mem.append(f)
        T[gk] = gguf.Tensor(gk, t, ne_, f, 0)
    if "output.weight" not in T and not cfg.get("tie_word_embeddings", True):
        raise RuntimeError("lm_head.weight missing")
    return meta, T, mem


def tokenizer_meta(d: Path) -> dict:
    tj = json.loads((d / "tokenizer.json").read_text(encoding="utf-8"))
    tc = {}
    if (d / "tokenizer_config.json").exists():
        tc = json.loads((d / "tokenizer_config.json").read_text(encoding="utf-8"))
    model = tj.get("model", {})
    if model.get("type") != "BPE":
        raise RuntimeError("only byte-level BPE tokenizers are supported (tokenizer.json model.type BPE)")
    vocab = dict(model.get("vocab", {}))
    special = {}
    for at in tj.get("added_tokens", []):
        vocab[at["content"]] = at["id"]
        if at.get("special"):
            special[at["content"]] = at["id"]
    n = max(vocab.values()) + 1
    toks, types = [""] * n, [1] * n
    for s, i in vocab.items():
        toks[i] = s
    for s, i in special.items():
        types[i] = 3
    merges = [m if isinstance(m, str) else " ".join(m) for m in model.get("merges", [])]
    out = {"tokenizer.ggml.model": "gpt2", "tokenizer.ggml.tokens": toks, "tokenizer.ggml.token_type": types,
           "tokenizer.ggml.merges": merges, "tokenizer.ggml.pre": "qwen2" if "qwen" in str(d).lower() or "<|im_start|>" in special else "gpt2"}
    if tc.get("chat_template"):
        out["tokenizer.chat_template"] = tc["chat_template"] if isinstance(tc["chat_template"], str) else tc["chat_template"][0].get("template", "")
    for key, gk in (("bos_token", "tokenizer.ggml.bos_token_id"), ("eos_token", "tokenizer.ggml.eos_token_id")):
        v = tc.get(key)
        v = v.get("content") if isinstance(v, dict) else v
        if v and v in vocab:
            out[gk] = vocab[v]
    out["tokenizer.ggml.add_bos_token"] = bool(tc.get("add_bos_token", False))
    return out
