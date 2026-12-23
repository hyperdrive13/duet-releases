"""Duet Core 2: Duet's own engine host. GPU kernels from kernels.cu (NVRTC), run through the driver (cu.py).
No Visual Studio, no nvcc, no CUDA runtime, no outside inference engine.

Exposes the same dc_* calls as the old duet_core.dll through `Lib`, so core.py / host.py run unchanged.
Decode: one CUDA graph per token (embed -> 40 layers -> head -> sampling on the GPU), q8 activations with
dp4a kernels, fused gate/up and down+combine, experts placed by exact size with a per-expert pointer table
(VRAM or mapped host memory), routing counts for adaptive placement.
"""
from __future__ import annotations

import bisect
import ctypes as C
import json
import math
import os
import time
from pathlib import Path

import numpy as np

import cu
import gguf
import knames

HERE = Path(__file__).resolve().parent
QQ = set(knames.QQ)
U = cu.U64
LPB = {8: 4, 12: 8, 13: 8, 14: 8, 23: 8, 20: 4}
BE = {8: 32, 12: 256, 13: 256, 14: 256, 23: 256, 20: 32}


def lanes(t, n):
    g = LPB[t] * (n // BE[t])
    p = 1
    while p < g:
        p <<= 1
    return min(32, p)


class FwSet(C.Structure):
    """Slots 0-2: Q6_K, 3-5: Q4_K, 6-7: Q8_0 (kernels.cu, k_fw_set); unused ones stay 0."""
    _fields_ = [("W", C.c_uint64 * 8), ("Y", C.c_uint64 * 8), ("rows", C.c_int * 8)]


class Layer:
    pass


def _xsum(addr, size, n):
    """Checksums of n pieces of `size` bytes in a row at addr: the xor of their words, so any single wrong bit shows."""
    w = np.uint64 if size % 8 == 0 else np.uint32 if size % 4 == 0 else np.uint16 if size % 2 == 0 else np.uint8
    a = np.frombuffer((C.c_uint8 * (size * n)).from_address(addr), w).reshape(n, -1)
    return np.bitwise_xor.reduce(a, axis=1).astype(np.uint64)


class Engine:
    BMAX = 16

    def __init__(self):
        self.err = ""
        self.notes = []
        self.graph_on = True
        self.batch_on = True
        self.spec_on = os.environ.get("DUET_SPEC", "1") != "0"
        self.pending = None
        self.hprev_ok = False
        self.cur = ("logits",)
        self.win_key = None
        self.gpu_pct = 100
        self.zc_want = True
        self.prof_on = False
        self.cap_on = False
        self.abl_on = False
        self.abl_mode = 3
        self.rng = np.random.default_rng(1234)
        self.spec_tries = self.spec_hits = 0
        # MTP drafts per window: 1-3 fixed, 0 = adaptive (measured seconds per token for each count)
        self.mtp_k_fixed = max(0, min(3, int(os.environ.get("DUET_MTP_DRAFTS", "0") or 0)))
        self.mtp_k_stats = {1: [0.0, 0.0], 2: [0.0, 0.0], 3: [0.0, 0.0]}
        self.graphs = {}
        self.snaps = {}
        self.pos = 0
        self.hist = []
        self.ck = None
        self.logits_ok = False
        self.mv_on, self.mv_ask, self.mv_job = False, False, None
        import spec
        self.sp = spec.NoSpec()
        self.misses_total = 0
        self.adapt_every = int(os.environ.get("DUET_ADAPT_EVERY", "64"))
        self.adapt_swaps = int(os.environ.get("DUET_ADAPT_SWAPS", "16"))
        self.adapt_decay = float(os.environ.get("DUET_ADAPT_DECAY", "0.9"))
        self.swapped = 0
        # The plain attention kernel costs 0.25 us a position, the grouped one starts at about 60 us: they meet near 400
        # tokens (it was 2048: a chat of 2,000 tokens took more than twice as long a pass).
        self.attn_split_at = min(384, int(os.environ.get("DUET_ATTN_SPLIT_AT", "384")))
        self.attn_long = False

    # ------------------------------------------------------------------------------------------------ load
    def load(self, paths, ctx, reserve_gb, kmap):
        self.reserve_gb = float(reserve_gb)
        self.d = d = cu.Device()
        # weights come straight off the drive (direct.py): faster than page faults, and not from a cached copy in RAM
        import direct as _direct
        self.direct = _direct.Direct(cu) if _direct.available() else None
        self._dl_layer = None
        # 8-bit KV cache (DUET_KV8=0 keeps fp16): built into the kernels at compile time
        self.kv8 = os.environ.get("DUET_KV8", "1") != "0"
        self.m = cu.Module(d, (HERE / "kernels.cu").read_text(encoding="utf-8"), knames.NAMES + (knames.LONG if self.kv8 else []), tag="core", opts=["-DDUET_KV8=1"] if self.kv8 else [])
        self.fn = self.m.fn
        import hf
        if hf.is_hf(paths[0]):
            self.meta, self.T, self.files = hf.read(paths[0])
        else:
            self.meta, self.T, self.files = gguf.read(paths)
        M = self.meta
        self.arch = M.get("general.architecture", "")
        self.name = M.get("general.name", self.arch)
        self.family = "std" if (M.get("duet.family") == "std" or self.arch in hf.STD_ARCHS) else "q35"
        if self.arch not in ("qwen35moe", "qwen35") and self.family != "std":
            raise RuntimeError(f"Duet Core 2 runs qwen35moe / qwen35 and llama / mistral / qwen2 / qwen3 for now; this model is '{self.arch}'")
        A = self.arch + "."
        num = lambda k, dflt: M.get(A + k, dflt)
        self.ctx, self.kmap = ctx, kmap
        self.n_embd = int(num("embedding_length", 0))
        blocks = int(num("block_count", 0))
        self.n_layer = blocks - int(num("nextn_predict_layers", 0))
        self.n_head = int(num("attention.head_count", 0))
        self.n_kv = int(num("attention.head_count_kv", 0))
        self.hd = int(num("attention.key_length", 256))
        self.rot = int(num("rope.dimension_count", self.hd))
        self.theta = float(num("rope.freq_base", 1e7))
        self.eps = float(num("attention.layer_norm_rms_epsilon", 1e-6))
        self.n_exp = int(num("expert_count", 0))
        self.k_exp = int(num("expert_used_count", 0))
        self.ssm_conv = int(num("ssm.conv_kernel", 4))
        self.ssm_state = int(num("ssm.state_size", 128))
        self.ssm_groups = int(num("ssm.group_count", 16))
        self.ssm_dtrank = int(num("ssm.time_step_rank", 32))
        self.ssm_inner = int(num("ssm.inner_size", 4096))
        self.full_every = int(num("full_attention_interval", 4))
        if self.k_exp > 16 or self.n_exp > 1024:
            raise RuntimeError("expert counts out of range")
        T = self.T
        g = lambda n, req=True: T.get(n) if (n in T or not req) else (_ for _ in ()).throw(RuntimeError("missing tensor " + n))
        self.tok_embd, self.out_norm = g("token_embd.weight"), g("output_norm.weight")
        self.output = g("output.weight", False) or self.tok_embd
        self.n_vocab = self.output.ne[1]
        an = np.frombuffer(g("blk.0.attn_norm.weight").raw(), np.float32)
        norm_mode = 1 if (self.family == "q35" and float(an.mean()) < 0.5) else 0
        self.notes.append("norms+1" if norm_mode else "norms-as-is")
        self.L = []
        self.n_full = self.n_lin = 0
        for l in range(self.n_layer):
            self.L.append(self._layer(l, g))
        self.has_mtp = False
        self.Mh = None
        if int(num("nextn_predict_layers", 0)) > 0 and f"blk.{self.n_layer}.nextn.eh_proj.weight" in T:
            self.Mh = self._layer(self.n_layer, g, mtp=True)
            p = f"blk.{self.n_layer}."
            self.eh, self.enorm, self.hnorm = g(p + "nextn.eh_proj.weight"), g(p + "nextn.enorm.weight"), g(p + "nextn.hnorm.weight")
            self.shnorm = g(p + "nextn.shared_head_norm.weight", False)
            self.has_mtp = True
            self.notes.append("mtp")
        a_log = any(float(np.frombuffer(y.a.raw(), np.float32)[0]) > 0 for y in self.L if not y.full)
        # ---- dense weights -> VRAM
        up, upf = self._upload, self._upload_f32
        upf(self.out_norm, norm_mode)
        if self.output is not self.tok_embd:
            up(self.output)
        for y in self.L + ([self.Mh] if self.Mh else []):
            upf(y.attn_norm, norm_mode); upf(y.post_norm, norm_mode)
            if y.full:
                for t in (y.q, y.k, y.v, y.o): up(t)
                upf(y.qn, norm_mode); upf(y.kn, norm_mode)
                for t in (y.bq, y.bk, y.bv): upf(t, 0)
            else:
                for t in (y.qkv, y.gate, y.beta, y.alpha, y.conv, y.dt, y.snorm, y.sout): up(t)
                upf(y.a, 2 if a_log else 0)
            for t in (y.router, y.gs, y.us, y.ds, y.sgate, y.fg, y.fu, y.fd): up(t)
        if self.has_mtp:
            up(self.eh); upf(self.enorm, norm_mode); upf(self.hnorm, norm_mode)
            if self.shnorm: upf(self.shnorm, norm_mode)
        if a_log: self.notes.append("A=-exp(A_log)")
        self._buffers()
        self._finish_load(reserve_gb)

    def _finish_load(self, reserve_gb):
        """Experts into VRAM / RAM / NVMe, the CPU expert tier, then a clean state (shared by every model family)."""
        self._place_experts(reserve_gb)
        if getattr(self, "direct", None):
            cu.drv.cuCtxSynchronize()
            self.notes.append(f"loaded from NVMe directly ({self.direct.bytes_read / 2**30:.1f} GiB" + (f", checked, {self.direct.repaired} block(s) repaired" if self.direct.verify else "") + ")")
            self.direct.close(); self.direct = None; self._dl_layer = None
        self.cpu = None
        if self.n_exp:
            try:
                import cpu_tier
                self.cpu, why = cpu_tier.make(self)
                if self.cpu:
                    self.cpu.assign()
                self.notes.append(f"CPU experts {why}" + (f" ({self.cpu.nt} threads)" if self.cpu else ""))
            except Exception as ex:
                self.notes.append(f"CPU experts off ({ex})")
        if getattr(self, "nvme", False):
            bad = [y.idx if hasattr(y, "idx") else "mtp" for y in self.layers_all if not y.dense and not self._routed_ok(y)]
            if not self.cpu or bad:
                raise RuntimeError("this model's experts do not fit in VRAM + free RAM: it needs the CPU expert tier "
                                   + ("(AVX2 CPU and Q4_K/Q5_K/Q6_K/Q8_0 experts)" if not self.cpu else f"(layers {bad[:5]} cannot use it)"))
        self.reset()

    def _layer(self, l, g, mtp=False):
        y = Layer()
        p = f"blk.{l}."
        y.idx = l
        y.kind = self.family
        y.bq = y.bk = y.bv = None
        if self.family == "std":  # llama / mistral / qwen2 / qwen3: every layer is standard attention
            y.full = True
            y.attn_norm = g(p + "attn_norm.weight")
            y.post_norm = g(p + "post_attention_norm.weight", False) or g(p + "ffn_norm.weight")
            y.fi = self.n_full; self.n_full += 1
            y.q, y.k, y.v, y.o = g(p + "attn_q.weight"), g(p + "attn_k.weight"), g(p + "attn_v.weight"), g(p + "attn_output.weight")
            y.qn, y.kn = g(p + "attn_q_norm.weight", False), g(p + "attn_k_norm.weight", False)
            y.bq, y.bk, y.bv = g(p + "attn_q.bias", False), g(p + "attn_k.bias", False), g(p + "attn_v.bias", False)
        y.full = mtp or (l + 1) % self.full_every == 0 or self.family == "std"
        if self.family != "std":
            y.attn_norm, y.post_norm = g(p + "attn_norm.weight"), g(p + "post_attention_norm.weight")
        if y.full and self.family != "std":
            y.fi = self.n_full; self.n_full += 1
            y.q, y.k, y.v, y.o = g(p + "attn_q.weight"), g(p + "attn_k.weight"), g(p + "attn_v.weight"), g(p + "attn_output.weight")
            y.qn, y.kn = g(p + "attn_q_norm.weight"), g(p + "attn_k_norm.weight")
        elif not y.full:
            y.li = self.n_lin; self.n_lin += 1
            y.qkv, y.gate, y.beta, y.alpha = g(p + "attn_qkv.weight"), g(p + "attn_gate.weight"), g(p + "ssm_beta.weight"), g(p + "ssm_alpha.weight")
            y.conv, y.a, y.dt, y.snorm, y.sout = g(p + "ssm_conv1d.weight"), g(p + "ssm_a"), g(p + "ssm_dt.bias"), g(p + "ssm_norm.weight"), g(p + "ssm_out.weight")
        y.dense = self.n_exp == 0
        y.fg = y.fu = y.fd = None
        y.router = y.ge = y.ue = y.de = y.gs = y.us = y.ds = y.sgate = None
        y.gsz = y.usz = y.dsz = 0
        if y.dense:  # plain SwiGLU FFN (qwen35 dense)
            y.fg, y.fu, y.fd = g(p + "ffn_gate.weight"), g(p + "ffn_up.weight"), g(p + "ffn_down.weight")
            return y
        y.router = g(p + "ffn_gate_inp.weight")
        y.ge, y.ue, y.de = g(p + "ffn_gate_exps.weight"), g(p + "ffn_up_exps.weight"), g(p + "ffn_down_exps.weight")
        y.gs, y.us, y.ds = g(p + "ffn_gate_shexp.weight", False), g(p + "ffn_up_shexp.weight", False), g(p + "ffn_down_shexp.weight", False)
        y.sgate = g(p + "ffn_gate_inp_shexp.weight", False)
        y.gsz, y.usz, y.dsz = y.ge.bytes // self.n_exp, y.ue.bytes // self.n_exp, y.de.bytes // self.n_exp
        return y

    def _src(self, t) -> int:
        """Address of the tensor's bytes on the host: read directly from the drive into pinned memory, else the map."""
        if getattr(self, "direct", None) is not None and isinstance(t.file, gguf.File):
            return self.direct.read(t.file.path, t.off, t.bytes)
        return t.raw().ctypes.data

    def _upload(self, t):
        if t is None or t.dev:
            return
        src = self._src(t)
        t.dev = cu.malloc(t.bytes)
        cu.htod(t.dev, src, t.bytes)

    def _upload_f32(self, t, mode):
        if t is None:
            return
        if t.type != 0:
            return self._upload(t)
        v = np.frombuffer((C.c_uint8 * t.bytes).from_address(self._src(t)), np.float32).copy()
        if mode == 1: v += 1.0
        elif mode == 2: v = -np.exp(v)
        t.dev = cu.malloc(t.bytes)
        cu.htod(t.dev, v.ctypes.data, t.bytes)

    def _f(self, n):
        p = cu.malloc(4 * n)
        cu.memset0(p, 4 * n)
        return p

    def _buffers(self):
        ne, B = self.n_embd, self.BMAX
        nvh = self.ssm_dtrank
        self.dv = self.ssm_inner // nvh
        self.C = self.ssm_inner + 2 * self.ssm_groups * self.ssm_state
        big = max(self.n_head * self.hd * 2, self.ssm_inner * 2 + self.ssm_groups * self.ssm_state * 2, ne, 16384)
        self.big = big
        self.ff = max((y.fg if y.dense else y.ge).ne[1] for y in self.L)
        self.ffs = max([y.gs.ne[1] for y in self.L if y.gs] or [1])
        f = self._f
        self.x, self.xn = f(ne), f(ne)
        self.b = [f(big) for _ in range(7)]
        self.logits = f(self.n_vocab)
        self.scores = f(self.n_head * self.ctx)
        qn = max(big, ne, self.ff * 16, self.ffs) + 64
        self.XQ, self.XD = cu.malloc(qn), f(qn // 32 + 8)
        self.EQ, self.ED = cu.malloc(self.ff * 16 + 64), f(self.ff // 2 + 8)
        self.EA = f(16 * self.ff)
        self.SA = f(self.ffs)
        self.shg = f(16)
        self.eid = cu.malloc(64 * 4)
        self.ew = f(64)
        self.tG, self.tU, self.tD = cu.malloc(16 * 8), cu.malloc(16 * 8), cu.malloc(16 * 8)
        nkvl = self.n_full
        kvn = nkvl * self.ctx * self.n_kv * self.hd
        # bytes per position per layer: int8 rows (hd values + a float scale) or fp16
        self.kvpb = self.n_kv * (self.hd + 4) if self.kv8 else 2 * self.n_kv * self.hd
        # parallel slots: every slot (one conversation each) has its own KV cache, DeltaNet state, checkpoint, token
        # history and MTP carry, at a fixed stride inside one pool per kind; the active slot's are self.kc, self.ssm ...
        self.nslots = max(1, min(8, int(os.environ.get("DUET_SLOTS", "1") or 1)))
        self.ssm_n = self.n_lin * nvh * self.ssm_state * self.dv
        self.conv_n = self.n_lin * self.C * (self.ssm_conv - 1)
        S = self.nslots
        self.kv_stride = nkvl * self.ctx * self.kvpb
        self._kv_alloc(S)
        self.ssm_pool, self.conv_pool = f(S * self.ssm_n), f(S * self.conv_n)
        # the checkpoint (save, restore) gets its memory when it is used first: saved states do its work today
        self.ck_ssm_pool, self.ck_conv_pool = 0, 0
        self.hist_stride = 4 * (self.ctx + 16)
        self.hist_pool = cu.malloc(S * self.hist_stride)
        self.mh2_pool = f(S * 4 * ne)
        self.slot = 0
        self.slot_state = [None] * S
        self.slot_graphs = [{} for _ in range(S)]
        self.crew_graphs = {}
        self.kc, self.vc = self.kc_pool, self.vc_pool
        self.ssm, self.convst = self.ssm_pool, self.conv_pool
        self.ck_ssm, self.ck_conv = self.ck_ssm_pool, self.ck_conv_pool
        if S > 1:
            self.notes.append(f"{S} parallel slots")
        # decode-step meta (token, pos) in pinned host memory, copied in by the graph
        self.h_meta = cu.host_alloc(128)  # ints: window toks 0-3, positions 4-7, MTP toks 8-9, MTP positions 10-11, draft 12, row outputs 13-16
        self.d_meta = cu.malloc(128)
        cu.memset0(self.d_meta, 128)
        self.d_hist = self.hist_pool
        self.h_out = cu.host_alloc(64)
        self.am_v, self.am_i = f(256), cu.malloc(256 * 4)
        self.d_tok = cu.malloc(16)
        self.KMAXC = 256
        self.cv, self.ci = f(128 * self.KMAXC), cu.malloc(4 * 128 * self.KMAXC)
        self.h_cv, self.h_ci = cu.host_alloc(32 * 128 * self.KMAXC), cu.host_alloc(32 * 128 * self.KMAXC)  # 8 rows (windows, slots)
        self.h_mmeta, self.d_mmeta = cu.host_alloc(256), cu.malloc(256)   # batched slots: toks 0-7, positions 8-15, outputs 16-23
        # batch buffers
        self.XB, self.XNB = f(B * ne), f(B * ne)
        self.BB = [f(B * big) for _ in range(4)]
        self.RB, self.EGB, self.EUB, self.EAB = f(B * self.n_exp), f(B * 16 * self.ff), f(B * 16 * self.ff), f(B * 16 * self.ff)
        self.EOB, self.ACC = f(B * 16 * ne), f(B * ne)
        self.SHB, self.SGB = f(B * (3 * self.ffs + ne)), f(B)
        self.EIDB, self.EWB = cu.malloc(B * 16 * 4), f(B * 16)
        self.PG, self.PU, self.PD = cu.malloc(B * 16 * 8), cu.malloc(B * 16 * 8), cu.malloc(B * 16 * 8)
        self.PTOK, self.PW = cu.malloc(B * 16 * 4), f(B * 16)
        self.d_toks = cu.malloc(4 * B)
        self.LB = f(8 * self.n_vocab)   # logits of up to 8 rows (verify windows, parallel slots)
        # verify windows (MTP drafts) and batched slots: q8 rows for up to 8 rows
        wn = max(2 * ne, self.n_head * self.hd, self.ssm_inner, big)
        self.WQ, self.WD = cu.malloc(8 * wn + 64), f(8 * wn // 32 + 16)
        self.EQ2, self.ED2 = cu.malloc(8 * 16 * self.ff + 64), f(8 * 16 * self.ff // 32 + 16)   # pairs of up to 8 rows
        self.SHA = f(8 * self.ffs)
        self.MH2 = self.mh2_pool
        self.mlog = f(self.n_vocab)
        self.sp_ssm, self.sp_conv = f(self.ssm_n), f(self.conv_n)
        self.sp_list = [(self.sp_ssm, self.sp_conv)]   # DeltaNet state after window row j (more rows: lookup windows)
        self._nsnap = 1
        self.lk_on = os.environ.get("DUET_LOOKUP", "1") != "0"
        self.lk_tries = self.lk_hits = self.lk_tok = 0
        self._lk_idx, self._lk_n = {}, 0
        self.forced = None
        if self.has_mtp:
            self.HPREV, self.MEB, self.MHB, self.MXB, self.MYB, self.GX = f(ne), f(B * ne), f(B * ne), f(2 * B * ne), f(B * ne), f(B * ne)
        self.cap = 0
        self.abl = 0
        import prefill
        self.pf = prefill.Prefill(self)
        if getattr(self.pf, "snaps", None):
            cu.free(self.sp_ssm); cu.free(self.sp_conv)
            self.sp_list = self.pf.snaps; self.sp_ssm, self.sp_conv = self.sp_list[0]
        self.notes.append(f"prompt chunks {self.pf.P}" if self.pf.ok else "prompt: 16-row path")
        import spec
        global crewguess
        import crewguess
        self.sp = spec.Spec(self)
        if not self.sp.ok: self.sp = spec.NoSpec()
        self.sp.crew = None            # made at the first shared pass

    # ------------------------------------------------------------------------------------------------ elastic window
    # A long context window costs VRAM (3 GB at 256K) that most chats never use, and every GB is ~570 experts of the 35B
    # read over PCIe instead. So the cache starts with room for DUET_KV_START tokens and the experts get the rest. When
    # a chat grows past it, pages move from the end of the expert pool to the cache (the least used experts go to RAM),
    # and move back once chats are short again. Total VRAM never changes, addresses and graphs stay valid, and the
    # output is the same: an expert gives the same numbers wherever it is read from.
    def _kv_alloc(self, S):
        # several conversations: each starts with, and grows by, what one 2 MB page holds of a layer. 8192 tokens took three
        # pages a layer for every one of them, and ~150 experts had to leave the card
        page = str(max(1024, (2 << 20) // max(1, self.kvpb))) if S > 1 else "8192"
        start = int(os.environ.get("DUET_KV_START", page) or 0)
        self.kv_step = max(1024, int(os.environ.get("DUET_KV_STEP", page) or 8192))
        self.kv_room, self.kv_rooms, self.kv_lent, self.kv_moves, self._kv_calm = self.ctx, [self.ctx] * S, 0, 0, [0] * S
        self.kpg = self.vpg = self.xpg = None
        self.kv_spare = []         # pages between owners
        self.kv_elastic = (cu.HAS_PAGES and os.environ.get("DUET_KV_ELASTIC", "1") != "0"
                           and (S == 1 or os.environ.get("DUET_KV_ELASTIC_MULTI", "1") != "0")
                           and 0 < start < self.ctx and self.n_exp > 0 and self.n_full > 0)
        if self.kv_elastic:
            try:
                # align per-slot stride to whole VMM pages so adjacent slots never share a physical page
                self.kpg = cu.Pages(self.d, self.kv_stride)
                pgsz = self.kpg.page
                if S > 1:
                    self.kpg.free(); self.kpg = None
                    self.kv_stride = ((self.kv_stride + pgsz - 1) // pgsz) * pgsz
                    self.kpg = cu.Pages(self.d, S * self.kv_stride)
                self.vpg = cu.Pages(self.d, S * self.kv_stride)
                self.kv_start = start
                self.kv_rooms = [start] + [0] * (S - 1)
                for pg, i in self._kv_pages(start, 0):
                    pg.put(i, pg.create()); cu.memset0(pg.base + i * pg.page, pg.page)
                self.kv_room = start
                self.kc_pool, self.vc_pool = self.kpg.base, self.vpg.base
                return
            except cu.CudaError:
                for pg in (self.kpg, self.vpg):
                    if pg: pg.free()
                self.kv_elastic, self.kpg, self.vpg, self.kv_room, self.kv_rooms = False, None, None, self.ctx, [self.ctx] * S
        self.kc_pool, self.vc_pool = cu.malloc(S * self.kv_stride), cu.malloc(S * self.kv_stride)
        cu.memset0(self.kc_pool, S * self.kv_stride); cu.memset0(self.vc_pool, S * self.kv_stride)

    def _kv_pages(self, room, slot=None):
        """Every page slot `slot` needs for `room` positions, in a fixed order."""
        if room <= 0:
            return []
        s = getattr(self, "slot", 0) if slot is None else int(slot)
        base = s * self.kv_stride
        out = []
        for pg in (self.kpg, self.vpg):
            want = set()
            for f in range(self.n_full):
                a = base + f * self.ctx * self.kvpb
                want.update(range(a // pg.page, (a + room * self.kvpb - 1) // pg.page + 1))
            out += [(pg, i) for i in sorted(want)]
        return out

    def _kv_missing(self, room, slot=None):
        return [(pg, i) for pg, i in self._kv_pages(room, slot) if i not in pg.have]

    def _kv_fixed(self):
        """Give the cache its whole window now, for good (tiers that read experts from disk or on the CPU)."""
        if self.kv_elastic:
            for s in range(self.nslots):
                for pg, i in self._kv_missing(self.ctx, s):
                    pg.put(i, pg.create()); cu.memset0(pg.base + i * pg.page, pg.page)
            self.kv_rooms = [self.ctx] * self.nslots
            self.kv_room, self.kv_elastic = self.ctx, False

    def kv_need(self, end, slot=None):
        """Called before anything writes the cache: room for positions up to `end` in `slot`."""
        s = getattr(self, "slot", 0) if slot is None else int(slot)
        if self.kv_elastic and end > self.kv_rooms[s]:
            want = min(self.ctx, max(self.kv_start, -(-end // self.kv_step) * self.kv_step))
            self._kv_grow(want, s)

    def _cold_slot(self, sz):
        """Pinned RAM for one expert: a slot an earlier one left, or a new block of 32."""
        if not self.kv_slots.get(sz):
            p = cu.host_alloc(32 * sz)
            self.kv_slots[sz] = [p + i * sz for i in range(32)]
        return self.kv_slots[sz].pop()

    def _kv_reclaim_idle(self, skip_slot):
        """Return mapped pages from empty idle slots before evicting GPU experts."""
        if not (self.kv_elastic and self.nslots > 1):
            return
        for s in range(self.nslots):
            if s != skip_slot and self.kv_rooms[s] > 0 and self._slot_pos(s) == 0:
                self._kv_shrink(0, s)

    kv_spill = None      # set by the scheduler: names a slot nobody uses and forgets what it holds, or None

    def slot_clear(self, s):
        """Slot s holds an empty conversation afterwards."""
        if getattr(self.sp, "crew", None): self.sp.crew.forget(s)
        if s == self.slot:
            self.reset(); self.ck = None
        else:
            self.slot_state[s] = None      # activate() starts it afresh

    def _kv_grow(self, room, slot=None):
        s = getattr(self, "slot", 0) if slot is None else int(slot)
        miss = self._kv_missing(room, s)
        if self.nslots > 1 and miss and self.xpg and len(miss) > len(self.xpg.have):
            self._kv_reclaim_idle(s)
            # still short: conversations that ended give their window back, the longest unused first (they are read again if they go on)
            while len(miss) > len(self.xpg.have):
                q = self.kv_spill(s) if self.kv_spill else None
                if q is None: break
                self.slot_clear(q); self._kv_shrink(0, q)
        if miss:
            self._pool_give(miss)
            self.kv_lent += len(miss)
        self.kv_rooms[s] = room
        self.kv_room = max(self.kv_rooms)
        self._pool_done()

    def _pool_give(self, miss):
        """The end of the expert pool moves to the pages in `miss`; the least used experts go to RAM."""
        self._mv_end(wait=True)
        n = len(miss)
        if n > len(self.xpg.have):
            raise RuntimeError("context window: not enough movable VRAM")
        self.d.sync(); cu.ck(cu.drv.cuCtxSynchronize(), "sync")
        cut = (self.xpg_end - n) * self.xpg.page           # the pool ends here afterwards
        S, C_ = self.sizes, self.counts
        out = sorted((k for k, o in self.slot_off.items() if o + int(S[k]) > cut), key=lambda k: -C_[k])
        gone = set(out)
        stay = {}
        for k in sorted((k for k in self.slot_off if k not in gone), key=lambda k: C_[k]):
            stay.setdefault(int(S[k]), []).append(k)       # least used first, by size
        for q in stay.values(): q.reverse()
        # pinned memory first: if RAM is short nothing has changed yet
        host = {}
        if self.cold_pool:
            for k in out:
                host.setdefault(int(S[k]), []).append(self._cold_slot(int(S[k])))
        for k in out:
            sz, q = int(S[k]), stay.get(int(S[k]))
            v = q.pop() if q and C_[q[-1]] < C_[k] else k   # a busy expert takes the place of a quiet one
            off = self.slot_off.pop(v)
            yv = self.layers_all[v // self.n_exp]
            if self.cold_pool:
                h = host[sz].pop()
                cu.dtoh(h, self.pool + off, sz)
                self._mend(v, h)
                self.cold_host[v] = h
            self.eptr[3 * v:3 * v + 3] = self._cold_ptrs(yv, v)
            self.res[v] = self.cpu.cold_state(v) if self.cpu else 0
            if v != k:
                old = self.slot_off[k]
                cu.dtod(self.pool + off, self.pool + old, sz)
                self._seat(k, off)
        cu.ck(cu.drv.cuCtxSynchronize(), "sync")
        for pg, i in miss:
            self.xpg_end -= 1
            pg.put(i, self.xpg.take(self.xpg_end))
            if pg is not self.spg:                     # cache pages start empty: they held expert weights a moment ago
                cu.memset0(pg.base + i * pg.page, pg.page)

    def _seat(self, k, off):
        y = self.layers_all[k // self.n_exp]
        base = self.pool + off
        self.slot_off[k] = off
        self.eptr[3 * k:3 * k + 3] = (base, base + y.gsz, base + y.gsz + y.usz)
        self.res[k] = 1

    def _kv_shrink(self, room, slot=None):
        s = getattr(self, "slot", 0) if slot is None else int(slot)
        keep = set()
        for q in range(self.nslots):
            rq = room if q == s else self.kv_rooms[q]
            for pg, i in self._kv_pages(rq, q):
                keep.add((id(pg), i))
        back = [(pg, i) for pg in (self.kpg, self.vpg) for i in sorted(pg.have) if (id(pg), i) not in keep]
        self.kv_rooms[s] = room
        self.kv_room = max(self.kv_rooms)
        if not back:
            return
        self._pool_back(back)
        self.kv_lent = max(0, self.kv_lent - len(back))
        self._pool_done()

    def _pool_back(self, back):
        """Pages come back to the end of the pool and the most used waiting experts move in."""
        self._mv_end(wait=True)
        self.d.sync(); cu.ck(cu.drv.cuCtxSynchronize(), "sync")
        for pg, i in back:
            self.xpg.put(self.xpg_end, pg.take(i))
            self.xpg_end += 1
        top = max((o + int(self.sizes[k]) for k, o in self.slot_off.items()), default=0)
        end = self.xpg_end * self.xpg.page
        out = np.nonzero(self.res != 1)[0]
        for k in out[np.argsort(-self.counts[out], kind="stable")].tolist():
            sz = int(self.sizes[k])
            if top + sz > end:
                break
            y = self.layers_all[k // self.n_exp]
            if self.cold_pool:
                h = self.cold_host.pop(k)
                self._mend(k, h)
                cu.htod(self.pool + top, h, sz)
                self.kv_slots.setdefault(sz, []).append(h)
            else:
                self._copy_expert(y, k % self.n_exp, self.pool + top)
            self._seat(k, top)
            top += sz

    # The staging area (prefill.py: a layer's waiting experts are copied there while a long prompt is read) is only
    # worth its VRAM during such a prompt: it is borrowed from the expert pool for it. Decoding gets ~270 experts more.
    def prompt_begin(self, n):
        """n tokens are about to be read."""
        if self.spg is None or self.stage or n < self.stage_tokens or self.all_in_vram:
            return
        try:
            self._pool_give([(self.spg, i) for i in range(self.spg.n)])
            self.stage = self.spg.base
            self._pool_done()
        except (cu.CudaError, RuntimeError) as e:       # no pinned RAM just now: read without staging
            self.notes.append(f"staging not lent ({e})")
            self.spg = None if self.spg.have == {} else self.spg

    def prompt_end(self):
        if self.spg is not None and self.stage:
            self.stage = 0
            self._pool_back([(self.spg, i) for i in sorted(self.spg.have)])
            self._pool_done()

    def _pool_done(self):
        cu.htod(self.d_eptr, self.eptr.ctypes.data, self.eptr.nbytes)
        cu.htod(self.d_res, self.res.ctypes.data, self.TE)
        self.kv_moves += 1
        self._kv_calm = [0] * self.nslots
        was, self.all_in_vram = self.all_in_vram, bool((self.res == 1).all())
        if was != self.all_in_vram and self.cpu:       # only the CPU tier is part of the captured graphs
            self.graph_drop()

    def _kv_rest(self):
        """From adapt(): after a while of short chats the pages go back to the experts."""
        if not (self.kv_elastic and self.kv_lent):
            return
        shrinks = []
        for s in range(self.nslots):
            pos = self._slot_pos(s)
            room = self.kv_rooms[s]
            floor = self.kv_start if s == 0 else 0
            if room <= floor:
                self._kv_calm[s] = 0
                continue
            self._kv_calm[s] = self._kv_calm[s] + 1 if pos < room // 4 else 0
            if self._kv_calm[s] >= 4:
                target = 0 if (s > 0 and pos == 0) else max(floor, -(-2 * pos // self.kv_step) * self.kv_step)
                if target < room:
                    shrinks.append((s, target))
        for s, target in shrinks:
            self._kv_shrink(target, s)

    # ------------------------------------------------------------------------------------------------ experts
    def _pool_alloc(self, n):
        """VRAM for the expert pool. Elastic window: the end of it is single pages that can move to the cache."""
        self.pool = 0
        if not self.kv_elastic:
            self.pool = cu.malloc(n)
            return
        self.xpg = cu.Pages(self.d, n)
        try:
            self.xpg.head(self.xpg.n - self.kv_tail)
            for i in range(self.xpg.n - self.kv_tail, self.xpg.n):
                self.xpg.put(i, self.xpg.create())
        except cu.CudaError:
            self._pool_free()
            raise
        self.pool, self.xpg_end = self.xpg.base, self.xpg.n

    def _pool_free(self):
        if self.xpg:
            self.xpg.free(); self.xpg = None
        elif self.pool:
            cu.free(self.pool)
        self.pool = 0

    def _place_experts(self, reserve_gb):
        """Every expert at its exact size; the most useful ones in VRAM, the rest read from mapped host memory."""
        layers = self.L + ([self.Mh] if self.Mh else [])
        nl = len(layers)
        self.TE = nl * self.n_exp
        sizes = np.array([y.gsz + y.usz + y.dsz for y in layers for _ in range(self.n_exp)], np.int64)
        self.counts = np.zeros(self.TE, np.float64)
        prof = self._profile_path() if os.environ.get("DUET_EXPERT_PROFILE", "1") != "0" else None
        if prof and prof.exists():
            try:
                c = np.load(prof)
                if c.shape == self.counts.shape:
                    self.counts = c.astype(np.float64)
                    self.notes.append("expert-profile")
            except Exception:
                pass
        # priority: profile counts, then spread evenly (drop the same expert numbers in every main layer), MTP last
        e = np.tile(np.arange(self.n_exp), nl)
        lay = np.repeat(np.arange(nl), self.n_exp)
        # the MTP head's layer runs every speculative step like any other layer, so it competes on equal terms when
        # speculation is on (it used to go last: its whole layer stayed cold and staging had to hold a full layer)
        prio = self.counts * 1e6 - e * nl - lay - (lay == self.n_layer) * (1e9 if not self.spec_on else 0)
        order = np.argsort(-prio, kind="stable")
        fr, tot = self.d.mem()
        reserve = int(reserve_gb * (1 << 30))
        later = (72 if getattr(self.pf, "snaps", None) else 192) << 20       # what is allocated after this: graphs, and the guesses' states unless they share
        budget = max(0, fr - reserve - later)
        self.kv_slots, self.cpu = {}, None
        self.sums, self.mended, self.unmended, self._scrub_at = None, 0, 0, 0
        self.kv_tail = lend = 0            # what the pool may have to give to the cache
        if self.kv_elastic:
            one_slot = len(self._kv_missing(self.ctx, 0))
            if self.nslots > 1:
                cap = max(one_slot, int(budget * 0.35) // self.kpg.page)
                self.kv_tail = min(self.nslots * one_slot, cap)
            else:
                self.kv_tail = one_slot
            lend = self.kv_tail * self.kpg.page
            if (budget < 2 * lend or self._want_nvme(int(sizes.sum()) - budget + lend)
                    or os.environ.get("DUET_CPU_EXPERTS", "auto").strip().lower() in ("1", "on", "true", "yes")):
                self._kv_fixed()
                self.kv_tail = lend = 0
                fr, tot = self.d.mem()
                budget = max(0, fr - reserve - later)
        full_budget, budget = budget, budget - lend      # staging is sized for the full window: that is when prompts are long
        # NVMe tier: when the experts outside VRAM would not fit in free RAM (or DUET_NVME=1), they are not pinned:
        # they stay file pages the OS reads from NVMe on demand. Decode computes them with the CPU tier; long
        # prompts copy the ones a layer uses into a VRAM staging area (one layer's worth, taken from the budget).
        self.nvme, self.stage, self.stage_bytes = self._want_nvme(int(sizes.sum()) - budget), 0, 0
        self.stage_half = 0   # >0: two halves for overlapped prompt prefetch (prefill.py)
        spill = 1.0 - budget / max(1, int(sizes.sum()))
        layer_max = max(int(sizes[i * self.n_exp:(i + 1) * self.n_exp].sum()) for i in range(nl))
        if self.nvme or (spill > 0.10 and os.environ.get("DUET_STAGE", "1") != "0"):
            self.stage_bytes = layer_max
        elif spill > 0 and os.environ.get("DUET_STAGE", "1") != "0":
            # a few cold experts: reading them over PCIe inside the prompt kernels cost ~8x the whole prompt (35B
            # Q4_K_M, 7% cold: 536 tok/s vs 1494 all-resident), so stage them too, in a small area sized to the
            # coldest layer (+15% for placement changes); what does not fit stays a zero-copy read
            # Two halves: long prompts copy the next layer's cold experts into one half while this layer computes
            # from the other (prefill.py prefetch); the PCIe copy hides behind the kernels.
            cold = np.ones(self.TE, bool)
            for _ in range(3):
                cum0 = np.cumsum(sizes[order])
                cold[:] = True
                cold[order[:int(np.searchsorted(cum0, max(0, budget - self.stage_bytes), side="right"))]] = False
                need = max(int(sizes[i * self.n_exp:(i + 1) * self.n_exp][cold[i * self.n_exp:(i + 1) * self.n_exp]].sum()) for i in range(nl))
                self.stage_half = (min(layer_max, int(need * 1.15) + (8 << 20)) + 4095) & ~4095   # aligned halves
                self.stage_bytes = 2 * self.stage_half
        self.spg, self.stage_tokens = None, max(64, int(os.environ.get("DUET_STAGE_TOKENS", "1500") or 1500))
        if self.stage_bytes and self.kv_elastic and not self.nvme and os.environ.get("DUET_STAGE_LEND", "1") != "0":
            self.spg = cu.Pages(self.d, self.stage_bytes)
            self.kv_tail += self.spg.n
            self.notes.append(f"prompt staging {self.stage_bytes / 2**30:.2f} GiB, borrowed for long prompts")
        elif self.stage_bytes:
            self.stage = cu.malloc(self.stage_bytes)
            full_budget = max(0, full_budget - self.stage_bytes)
            self.notes.append(f"NVMe tier: cold experts stream from disk ({self.stage_bytes / 2**30:.2f} GiB staging)" if self.nvme
                              else f"prompt staging {self.stage_bytes / 2**30:.2f} GiB")
        budget = full_budget
        cum = np.cumsum(sizes[order])
        n_res = int(np.searchsorted(cum, budget, side="right"))
        resident = order[:n_res]
        self.res = np.zeros(self.TE, np.uint8)
        self.res[resident] = 1
        # VRAM pool (exact sizes, in key order so a layer's experts sit together)
        keys = np.sort(resident)
        pool_bytes = int(sizes[keys].sum())
        # every expert fits and there is room left: the pool gets empty pages at its end, which chats take before any expert
        # has to leave (four short chats need 0.13 GB, 73 experts of the 35B)
        room = 0
        if self.kv_elastic and len(keys) == self.TE and self.nslots > 1:
            room = max(0, min(self.d.mem()[0] - reserve - later - pool_bytes, self.kv_tail * self.kpg.page))
        while True:
            try:
                self._pool_alloc(max(pool_bytes + (room if len(keys) == self.TE else 0), 256))
            except cu.CudaError:
                if room: room = 0; continue
                keys = keys[:-64]; pool_bytes = int(sizes[keys].sum()); continue
            f2, _ = self.d.mem()
            if f2 + (64 << 20) >= reserve or len(keys) == 0:
                break
            self._pool_free()  # WDDM oversubscribes silently: give room back until the reserve is real
            if room: room = 0; continue
            cut = 0; need = reserve - f2
            while need > 0 and len(keys) > cut:
                cut += 1; need -= int(sizes[keys[-cut]])
            drop = keys[-cut:] if cut else keys[:0]
            keys = keys[:len(keys) - cut]
            self.res[drop] = 0
            pool_bytes = int(sizes[keys].sum())
        self.res[:] = 0
        self.res[keys] = 1
        self.eptr = np.zeros(3 * self.TE, np.uint64)
        self.slot_off = {}
        off = 0
        for k in keys.tolist():
            y = layers[k // self.n_exp]
            base = self.pool + off
            self.eptr[3 * k:3 * k + 3] = (base, base + y.gsz, base + y.gsz + y.usz)
            self.slot_off[k] = off
            off += int(sizes[k])
        self.sizes = sizes
        self.layers_all = layers
        self.cold_host = {}   # cold pool: expert key -> its bytes (gate, up, down) in pinned RAM
        if self._want_cold_pool(layers):
            self._load_direct(layers, sizes)
        else:
            for k in keys.tolist():
                self._copy_expert(layers[k // self.n_exp], k % self.n_exp, self.pool + self.slot_off[k])
        # mapped host memory for everything else (and the token table: one row a token)
        self.zc = False
        self.h_map = {}
        if self.zc_want:
            self.zc = self.cold_pool or self._map_host([] if self.nvme else layers)
            # no experts (a dense model): only the token table was to be pinned, and it goes to VRAM below instead
            if not self.zc and not self.nvme and self.n_exp:  # pinning refused (too big for RAM / memlock): stream from disk instead
                for t in (t for y in layers for t in (y.ge, y.ue, y.de) if t is not None):
                    t.host_addr = 0
                try:
                    if self.stage_bytes < layer_max:   # streaming from disk needs a whole layer's room
                        if self.stage: cu.free(self.stage)
                        self.stage, self.stage_bytes = 0, 0
                        self.stage = cu.malloc(layer_max)
                        self.stage_bytes, self.stage_half = layer_max, 0
                    self.nvme = True
                    self.notes.append("NVMe tier (pinning refused)")
                except cu.CudaError:
                    pass
        if not self.zc and not self.nvme and self.n_exp:
            raise RuntimeError("could not map the model file for the experts that do not fit in VRAM")
        for k in np.nonzero(self.res == 0)[0].tolist():
            y = layers[k // self.n_exp]; e = k % self.n_exp
            self.eptr[3 * k:3 * k + 3] = self._cold_ptrs(y, k)
        self.d_eptr = cu.malloc(self.eptr.nbytes)
        cu.htod(self.d_eptr, self.eptr.ctypes.data, self.eptr.nbytes)
        self.d_res = cu.malloc(self.TE)
        cu.htod(self.d_res, self.res.ctypes.data, self.TE)
        self.d_counts = cu.malloc(4 * self.TE)
        cu.memset0(self.d_counts, 4 * self.TE)
        self.d_miss = cu.malloc(16)
        cu.memset0(self.d_miss, 16)
        # the fast expert step's table: cleared once, here, and waited for (our streams do not wait for the default one)
        p = cu.malloc(4096); cu.memset0(p, 4096); cu.ck(cu.drv.cuCtxSynchronize(), "sync"); self.fw_tab = p
        self.free_slots = []  # (offset, size) holes left by swaps
        self.all_in_vram = bool((self.res == 1).all())
        self.notes.append(f"experts {int((self.res == 1).sum())}/{self.TE} in VRAM ({pool_bytes / 2**30:.2f} GiB)")
        if self.kv_elastic:
            if self.nvme:                  # pinning was refused above: nothing may move later
                for _s in range(self.nslots):
                    self._kv_grow(self.ctx, _s)
                self.kv_elastic = False
                if self.spg is not None:
                    self.prompt_begin(1 << 30); self.spg = None      # it keeps the staging area for good
            else:
                if self.cold_pool and not self.cold_tmp:   # nothing cold yet, but there will be: adapt() trades through this
                    self.cold_tmp = cu.host_alloc(int(sizes.max()))
                self.notes.append(f"elastic window: {self.kv_room} tokens now, up to {self.ctx}")
        self._mv_setup()
        self.embed_src = self._hdev(self.tok_embd, 0) if self.tok_embd.host_addr else 0
        if not self.embed_src:
            self._upload(self.tok_embd); self.embed_src = self.tok_embd.dev
        else:
            self.notes.append("embeddings in RAM")

    def _copy_expert(self, y, e, dst):
        for t, sz, o in ((y.ge, y.gsz, 0), (y.ue, y.usz, y.gsz), (y.de, y.dsz, y.gsz + y.usz)):
            raw = t.raw()[e * sz:(e + 1) * sz]
            cu.htod(dst + o, raw.ctypes.data, sz)

    def _want_cold_pool(self, layers):
        """Few experts outside VRAM: keep only those in RAM (pinned), not the whole model file. Off with
        DUET_COLD_POOL=0, for the NVMe tier, and when the CPU tier may compute experts (it reads the file map)."""
        self.cold_pool, self.cold_tmp = False, 0
        if not self.n_exp or self.nvme or getattr(self, "direct", None) is None or os.environ.get("DUET_COLD_POOL", "1") == "0":
            return False
        if not all(isinstance(t.file, gguf.File) for y in layers for t in (y.ge, y.ue, y.de)):
            return False
        if os.environ.get("DUET_CPU_EXPERTS", "auto").strip().lower() in ("1", "on", "true", "yes"):
            return False
        self.cold_pool = float((self.res != 1).mean()) < float(os.environ.get("DUET_COLD_POOL_MAX", "0.30"))
        return self.cold_pool

    def _load_direct(self, layers, sizes):
        """Every expert once from the drive, a layer at a time, the next layer read while this one is copied: the
        resident ones to VRAM, the cold ones to the pinned pool."""
        from concurrent.futures import ThreadPoolExecutor
        n = self.n_exp
        cold = np.nonzero(self.res != 1)[0].tolist()
        big = max(int(s) for s in sizes)
        self.cold_bytes = int(sum(int(sizes[k]) for k in cold))
        if cold:
            p = cu.host_alloc(self.cold_bytes)
            for k in cold:
                self.cold_host[k] = p
                p += int(sizes[k])
            self.cold_tmp = cu.host_alloc(big)
        # pinned buffers are made here (the read thread has no CUDA context): two sets, one filled while the other drains
        for i in (0, 1):
            for r in "gud":
                self.direct.reserve(f"{r}{i}", max(getattr(y, r + "e").bytes for y in layers) + 8192)

        want_xsum = os.environ.get("DUET_SCRUB", "1") != "0"
        self.sums = np.zeros((self.TE, 3), np.uint64) if want_xsum else None

        def rd(i, xpool):
            y = layers[i]
            got = [self.direct.read(t.file.path, t.off, t.bytes, region=f"{r}{i & 1}") for t, r in ((y.ge, "g"), (y.ue, "u"), (y.de, "d"))]
            if want_xsum:
                futs = [xpool.submit(_xsum, a, sz, n) for a, sz in zip(got, (y.gsz, y.usz, y.dsz))]
                for j, fut in enumerate(futs):
                    self.sums[i * n:(i + 1) * n, j] = fut.result()
            return got
        with ThreadPoolExecutor(1) as ahead, ThreadPoolExecutor(3) as xpool:
            nxt = ahead.submit(rd, 0, xpool)
            for i, y in enumerate(layers):
                src = nxt.result()
                if i + 1 < len(layers):        # the other buffer set is free: layer i-1's copies were waited for
                    nxt = ahead.submit(rd, i + 1, xpool)
                for e in range(n):
                    k = i * n + e
                    host = self.cold_host.get(k)
                    o = 0
                    for s, sz in zip(src, (y.gsz, y.usz, y.dsz)):
                        if host is None:
                            cu.htod(self.pool + self.slot_off[k] + o, s + e * sz, sz, stream=self.d.stream)
                        else:
                            C.memmove(host + o, s + e * sz, sz)
                        o += sz
                self.d.sync()                  # layer i+2 reuses this buffer set
        if self.output is not self.tok_embd:      # the token table is read one row a token: pinned RAM, from the drive too
            t = self.tok_embd
            src = self.direct.read(t.file.path, t.off, t.bytes)
            h = cu.host_alloc(t.bytes)
            C.memmove(h, src, t.bytes)
            t.host_addr = cu.host_dev(h)
        self.notes.append(f"{len(cold)} cold experts in RAM ({self.cold_bytes / 2**30:.2f} GiB pinned)")

    # RAM that flips a bit now and then would quietly damage an expert waiting in it, for good: it trades places with
    # one in VRAM and stays wrong. So every expert has a checksum from the verified load, checked whenever it goes
    # through RAM, and a few waiting ones are re-checked each round (scrub). A damaged one is read from the drive again.
    def _expert_ok(self, k, h):
        y, ok, o = self.layers_all[k // self.n_exp], True, 0
        for j, sz in enumerate((y.gsz, y.usz, y.dsz)):
            ok = ok and int(_xsum(h + o, sz, 1)[0]) == int(self.sums[k, j])
            o += sz
        return ok

    def _mend(self, k, h):
        """Expert k's bytes at h (pinned RAM), made right. Returns False when even the drive does not give them."""
        if self.sums is None or self._expert_ok(k, h):
            return True
        import direct
        y, e = self.layers_all[k // self.n_exp], k % self.n_exp
        for _ in range(4):
            o = 0
            for t, sz in ((y.ge, y.gsz), (y.ue, y.usz), (y.de, y.dsz)):
                off = t.off + e * sz; at = off & ~4095
                r = direct.DriveReader(t.file.path, sz + 8192)
                try: C.memmove(h + o, r.read(at)[off - at:off - at + sz].tobytes(), sz)
                finally: r.close()
                o += sz
            if self._expert_ok(k, h):
                self.mended += 1
                return True
        self.unmended += 1
        return False

    def _scrub(self, n=32):
        """Re-check n waiting experts, round robin."""
        if self.sums is None or not self.cold_host:
            return
        ks = sorted(self.cold_host)
        for i in range(min(n, len(ks))):
            k = ks[(self._scrub_at + i) % len(ks)]
            self._mend(k, self.cold_host[k])
        self._scrub_at = (self._scrub_at + n) % len(ks)

    def _cold_ptrs(self, y, k):
        """GPU addresses of an expert outside VRAM (gate, up, down); 0 = not GPU-readable."""
        h = self.cold_host.get(k)
        if h is not None:
            d = cu.host_dev(h)
            return (d, d + y.gsz, d + y.gsz + y.usz)
        e = k % self.n_exp
        return (self._hdev(y.ge, e * y.gsz), self._hdev(y.ue, e * y.usz), self._hdev(y.de, e * y.dsz))

    def cold_src(self, y, k):
        """Host addresses of an expert's three parts (prompt staging copies from here)."""
        h = self.cold_host.get(k)
        if h is not None:
            return (h, h + y.gsz, h + y.gsz + y.usz)
        e = k % self.n_exp
        return tuple(t.file.addr + t.off + e * sz for t, sz in ((y.ge, y.gsz), (y.ue, y.usz), (y.de, y.dsz)))

    def _map_host(self, layers):
        rs = []
        ts = [t for y in layers for t in (y.ge, y.ue, y.de) if t is not None]
        if self.output is not self.tok_embd:
            ts.append(self.tok_embd)
        for t in ts:
            a = t.file.addr + t.off
            rs.append((a & ~4095, (a + t.bytes + 4095) & ~4095, t))
        rs.sort(key=lambda r: r[0])
        merged = []
        for a, b, t in rs:
            if merged and a <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], b); merged[-1][2].append(t)
            else:
                merged.append([a, b, [t]])
        self.h_regs = []
        try:
            for a, b, tl in merged:
                dptr = cu.host_register(a, b - a)
                self.h_regs.append(a)
                for t in tl:
                    t.host_addr = dptr + (t.file.addr + t.off - a)
        except cu.CudaError as e:
            self.notes.append(f"zero-copy unavailable ({e})")
            return False
        return True

    def _hdev(self, t, off):
        return t.host_addr + off if t.host_addr else 0  # 0: not GPU-readable (NVMe tier: CPU or staging only)

    @staticmethod
    def _avail_ram():
        try:
            if os.name == "nt":
                class MS(C.Structure):
                    _fields_ = [("len", C.c_uint32), ("load", C.c_uint32), ("total", C.c_uint64), ("avail", C.c_uint64),
                                ("tp", C.c_uint64), ("ap", C.c_uint64), ("tv", C.c_uint64), ("av", C.c_uint64), ("ae", C.c_uint64)]
                m = MS(); m.len = C.sizeof(MS)
                C.windll.kernel32.GlobalMemoryStatusEx(C.byref(m))
                return int(m.avail)
            for line in open("/proc/meminfo"):
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
        except Exception:
            pass
        return 1 << 62

    def _want_nvme(self, cold_bytes):
        """Stream cold experts from disk instead of pinning them: DUET_NVME=1/0, auto = when they would not fit
        in the RAM that is free now (keeping 6 GiB for the system)."""
        env = os.environ.get("DUET_NVME", "auto").strip().lower()
        if env in ("1", "on", "true"):
            return True
        if env in ("0", "off", "false") or cold_bytes <= 0:
            return False
        return cold_bytes > self._avail_ram() - (6 << 30)

    def _profile_path(self):
        d = os.environ.get("DUET_PROFILE_DIR")
        base = Path(d) if d else HERE / "profiles"
        safe = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in Path(self.files[0].path).stem)
        return base / f"{safe}.experts.npy"

    def _ffn(self, y, Xn, X, R):
        """Dense SwiGLU FFN for R rows: fused gate/up, then down added into the residual."""
        ne, ff = self.n_embd, y.fg.ne[1]
        tq, td = y.fg.type, y.fd.type
        if tq not in QQ or y.fu.type != tq or td not in QQ:
            raise RuntimeError(f"dense FFN types {tq}/{y.fu.type}/{td} need q8 kernels")
        self.quant(Xn, ne, R, ne, self.WQ, self.WD)
        if R > 1:  # verify window: every weight byte read once for all rows
            self.mmn(y.fg, self.WQ, self.WD, self.EGB, ff, R); self.mmn(y.fu, self.WQ, self.WD, self.EUB, ff, R)
            self.L_("k_silu_mul", (R * ff + 255) // 256, 256, [U(self.EGB), U(self.EUB), U(self.EAB), R * ff])
            self.quant(self.EAB, ff, R, ff, self.EQ2, self.ED2)
            self.mmn(y.fd, self.EQ2, self.ED2, X, ne, R, acc=True)
            return
        G = lanes(tq, ne); Rr = 32 // G
        self.L_(f"k_mmvq_gu<{tq}>", ((ff + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(0), U(y.fg.dev), U(y.fu.dev), U(y.fg.rb), U(self.WQ), U(self.WD), ne, U(0), U(self.EAB), ff, ne, ff, G])
        self.quant(self.EAB, ff, R, ff, self.EQ2, self.ED2)
        G = lanes(td, ff); Rr = 32 // G
        self.L_(f"k_mmvq_down<{td}>", ((ne + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(y.fd.dev), 1, U(y.fd.rb), U(self.EQ2), U(self.ED2), ff, U(0), 0, U(X), ne, ff, ne, G])

    # ---- experts change places while the card writes
    # Every use of an expert that waits in RAM costs about 0.3 ms over PCIe, a dozen of them a pass on a new topic, and
    # trading 16 of them between two passes stopped everything for 17 ms. Now a second thread copies both ways on
    # streams of its own while the passes go on: the wanted expert into a spare place on the card, the one that leaves
    # into a spare place in RAM, both checked. Between two passes only the pointers change (and one copy inside VRAM).
    def _mv_setup(self):
        self.mv_job, self.mv_n, self._mv_calls = None, max(1, min(32, int(os.environ.get("DUET_MOVES", "16") or 16))), 0
        self.mv_ask = bool(self.cold_pool and self.adapt_swaps > 0 and os.environ.get("DUET_MOVES", "16") != "0")
        self.mv_on = self.mv_ask and not self.all_in_vram       # everything on the card: set up when a long chat pushes experts out
        if not self.mv_on:
            return
        from concurrent.futures import ThreadPoolExecutor
        big = (int(self.sizes.max()) + 4095) & ~4095
        try:
            at = cu.malloc(self.mv_n * big)
            self.mv_ask = False
            for sz in {int(s) for s in np.unique(self.sizes)}:
                self.kv_slots.setdefault(sz, []).append(self._cold_slot(sz))      # makes the block now, not in a reply
        except cu.CudaError:
            self.mv_on = False
            return
        self.mv_tmp = [at + i * big for i in range(self.mv_n)]
        self.mv_in, self.mv_out = cu.new_stream(), cu.new_stream()
        self.mv_exec = ThreadPoolExecutor(1, "duet-moves", lambda: cu.ck(cu.drv.cuCtxSetCurrent(self.d.ctx), "context"))
        # a round costs almost nothing now: every 8 tokens, forgetting at the same pace as before
        self.mv_per = max(1, self.adapt_every // 8)
        self.adapt_every //= self.mv_per
        self.mv_decay = self.adapt_decay ** (1 / self.mv_per)

    def _mv_run(self, T, scrub):
        for i, (k, v, sz, hk, hv, dv) in enumerate(T):
            self._mend(k, hk)
            cu.htod(self.mv_tmp[i], hk, sz, stream=self.mv_in)
            cu.dtoh(hv, dv, sz, stream=self.mv_out)
        if T:
            self.d.sync(self.mv_in); self.d.sync(self.mv_out)
        for k, v, sz, hk, hv, dv in T:
            self._mend(v, hv)
        for k, h in scrub:
            self._mend(k, h)

    def _mv_end(self, wait=False):
        """Between two passes (the main stream is idle): the finished trades take effect."""
        if getattr(self, "mv_job", None) is None or not (wait or self.mv_job[1].done()):
            return 0
        (T, job), self.mv_job = self.mv_job, None
        try:
            job.result()
        except Exception as e:  # noqa: BLE001 - nothing has changed yet: the old way goes on
            self.notes.append(f"moves stopped ({e})")
            for k, v, sz, hk, hv, dv in T: self.kv_slots.setdefault(sz, []).append(hv)
            self.mv_on = False
            return 0
        s = self.d.stream
        for i, (k, v, sz, hk, hv, dv) in enumerate(T):
            off = self.slot_off.pop(v)
            cu.dtod(dv, self.mv_tmp[i], sz, stream=s)
            self.kv_slots.setdefault(sz, []).append(self.cold_host.pop(k))
            self.cold_host[v] = hv
            self.eptr[3 * v:3 * v + 3] = self._cold_ptrs(self.layers_all[v // self.n_exp], v)
            self.res[v] = 0
            self._seat(k, off)
            for kk in (v, k):
                cu.htod(self.d_eptr + 24 * kk, self.eptr[3 * kk:3 * kk + 3].ctypes.data, 24, stream=s)
                cu.htod(self.d_res + kk, self.res[kk:kk + 1].ctypes.data, 1, stream=s)
        if T:
            self.d.sync()                      # the spare places are free again only now
        self.swapped += len(T)
        return len(T)

    def _adapt_moves(self):
        n = self._mv_end()
        c = np.empty(self.TE, np.uint32)
        cu.dtoh(c.ctypes.data, self.d_counts, 4 * self.TE)
        cu.memset0(self.d_counts, 4 * self.TE)
        self.counts *= self.mv_decay
        self.counts += c
        self._mv_calls += 1
        slow = self._mv_calls % self.mv_per == 0
        if slow:
            self._kv_rest()
            self.rounds = getattr(self, "rounds", 0) + 1
            if self.rounds % 80 == 0 and os.environ.get("DUET_EXPERT_PROFILE", "1") != "0":
                try: self.save_profile()
                except Exception: pass
        if self.mv_job is not None or self.all_in_vram:
            return n
        T, scrub = [], []
        hot = np.nonzero((self.res != 1) & (c > 0))[0]           # used just now, though they wait in RAM
        if len(hot):
            hot = hot[np.argsort(-self.counts[hot], kind="stable")][: self.mv_n]
            ins = np.nonzero(self.res == 1)[0]
            m = min(256, len(ins) - 1)
            low = ins[np.argpartition(self.counts[ins], m)[:m]] if m > 0 else ins
            low = low[np.argsort(self.counts[low], kind="stable")].tolist()
            for k in hot.tolist():
                sz = int(self.sizes[k])
                j = next((i for i, v in enumerate(low) if int(self.sizes[v]) == sz and self.counts[v] + 0.5 < self.counts[k]), None)
                if j is None:
                    continue
                v = int(low.pop(j))
                T.append((k, v, sz, self.cold_host[k], self._cold_slot(sz), self.pool + self.slot_off[v]))
        if slow and self.sums is not None and self.cold_host:     # waiting experts are re-checked, round robin
            ks = sorted(self.cold_host)
            scrub = [(k, self.cold_host[k]) for k in (ks[(self._scrub_at + i) % len(ks)] for i in range(min(32, len(ks))))]
            self._scrub_at = (self._scrub_at + 32) % len(ks)
        if T or scrub:
            self.mv_job = (T, self.mv_exec.submit(self._mv_run, T, scrub))
        return n

    def adapt(self, force=False):
        """Adaptive placement: decayed routing counts rank the experts; swap the hottest mapped ones into VRAM
        in place of the coldest resident ones of the same size."""
        if self.TE == 0:
            return 0
        if self.mv_ask and not self.all_in_vram:
            self._mv_setup()
        if self.mv_on:
            return self._adapt_moves()
        c = np.empty(self.TE, np.uint32)
        cu.dtoh(c.ctypes.data, self.d_counts, 4 * self.TE)
        cu.memset0(self.d_counts, 4 * self.TE)
        self.counts = self.counts * self.adapt_decay + c
        self._kv_rest()
        self._scrub()
        if self.all_in_vram or self.adapt_swaps <= 0:
            return 0
        out = np.nonzero(self.res != 1)[0]
        if not len(out):
            return 0
        hot = out[np.argsort(-self.counts[out], kind="stable")][: self.adapt_swaps]
        ins = np.nonzero(self.res == 1)[0]
        cold = list(ins[np.argsort(self.counts[ins], kind="stable")])
        n = 0
        for k in hot.tolist():
            if self.counts[k] <= 0:
                break
            sz = int(self.sizes[k])
            j = next((i for i, v in enumerate(cold[:256]) if int(self.sizes[v]) == sz and self.counts[v] < self.counts[k]), None)
            if j is None:
                continue
            v = int(cold.pop(j))
            off = self.slot_off.pop(v)
            yv = self.layers_all[v // self.n_exp]
            yk = self.layers_all[k // self.n_exp]; ek = k % self.n_exp
            base = self.pool + off
            if self.cold_pool:
                # trade places: the evicted expert's bytes come from VRAM into the pinned slot the incoming one leaves
                slot = self.cold_host.pop(k)
                cu.drv.cuCtxSynchronize()
                self._mend(k, slot)
                cu.dtoh(self.cold_tmp, base, sz)
                cu.htod(base, slot, sz)
                C.memmove(slot, self.cold_tmp, sz)
                self._mend(v, slot)
                self.cold_host[v] = slot
            self.eptr[3 * v:3 * v + 3] = self._cold_ptrs(yv, v)
            self.res[v] = self.cpu.cold_state(v) if self.cpu else 0
            if not self.cold_pool:
                self._copy_expert(yk, ek, base)
            self.eptr[3 * k:3 * k + 3] = (base, base + yk.gsz, base + yk.gsz + yk.usz)
            self.res[k] = 1
            self.slot_off[k] = off
            for kk in (v, k):
                cu.htod(self.d_eptr + 24 * kk, self.eptr[3 * kk:3 * kk + 3].ctypes.data, 24)
                cu.htod(self.d_res + kk, self.res[kk:kk + 1].ctypes.data, 1)
            n += 1
        self.swapped += n
        self.rounds = getattr(self, "rounds", 0) + 1
        if self.rounds % 20 == 0 and os.environ.get("DUET_EXPERT_PROFILE", "1") != "0":
            try: self.save_profile()
            except Exception: pass
        return n

    def save_profile(self):
        self.sp.save()
        p = self._profile_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        np.save(p, self.counts)
        return str(p)

    # ------------------------------------------------------------------------------------------------ launch helpers
    def L_(self, name, grid, block, args, shmem=0):
        cu.launch(self.fn[name], grid, block, args, shmem=shmem, stream=self.d.stream)

    def rms(self, a, w, y, n, rows=1):
        self.L_("k_rms", rows, 256, [U(a), U(w.dev if w else 0), U(y), n, self.eps])

    def rms_q8(self, a, w, y, n, q=None, dq=None):
        """RMS norm of one row into y and its q8 copy (XQ/XD, or q/dq) in one launch (k_rms_q8)."""
        if n % 32 or n > 8192 or os.environ.get("DUET_FUSE_RMS", "1") == "0":
            self.rms(a, w, y, n); self.quant(y, n, 1, n, q, dq); return
        if not hasattr(self, "_qsrc"): self._qsrc = {}
        self._qsrc[q or self.XQ] = (y, n, 1, n)
        self.L_("k_rms_q8", 1, 1024, [U(a), U(w.dev if w else 0), U(y), U(q or self.XQ), U(dq or self.XD), n, self.eps])

    def quant(self, x, n, rows=1, xs=None, q=None, dq=None):
        # remembered so a weight without a q8 kernel (F32/F16/BF16) can read the same rows in fp32 (mmn fallback)
        if not hasattr(self, "_qsrc"): self._qsrc = {}
        self._qsrc[q or self.XQ] = (x, n, rows, xs or n)
        self.L_("k_quant_q8", (rows * n + 255) // 256, 256, [U(x), n, rows, xs or n, U(q or self.XQ), U(dq or self.XD)])

    def mv(self, t, x, y):
        """fp32 activations (any type): y = W x."""
        n, rows = t.ne[0], t.rows
        self.L_(f"k_mv<{t.type}>", (rows + 7) // 8, 256, [U(t.dev), U(t.rb), U(x), U(y), n, rows], shmem=4 * n)

    def mvq(self, t, y, acc=False, q=None, dq=None):
        """q8 activations already in XQ/XD (or q, dq): y = W x, or x_res += W x with acc."""
        n, rows = t.ne[0], t.rows
        G = lanes(t.type, n); R = 32 // G
        grid = ((rows + 8 * R - 1) // (8 * R), 1)
        if acc:
            self.L_(f"k_mmvq_down<{t.type}>", grid, 256, [U(0), U(t.dev), 1, U(t.rb), U(q or self.XQ), U(dq or self.XD), 0, U(0), 0, U(y), 0, n, rows, G])
        else:
            self.L_(f"k_mmvq<{t.type}>", grid, 256, [U(0), U(t.dev), U(t.rb), U(q or self.XQ), U(dq or self.XD), 0, U(y), 0, n, rows, G])

    def mm(self, t, x, y, acc=False, quantized=False):
        """Matrix-vector with the fastest kernel for the weight type."""
        if t.type in QQ:
            if not quantized:
                self.quant(x, t.ne[0])
            self.mvq(t, y, acc)
        else:
            if acc:
                self.mv(t, x, self.b[6]); self.L_("k_add", (self.n_embd + 255) // 256, 256, [U(y), U(self.b[6]), self.n_embd])
            else:
                self.mv(t, x, y)

    def mvf(self, t, X, xs, Y, ys, R):
        """fp32 weights (router, shared gate) over R rows; falls back to the generic batched kernel."""
        if t.type == 0 and t.ne[0] % 4 == 0 and R <= 8:
            self.L_(f"k_mvn_f32<{R}>", (t.rows + 7) // 8, 256, [U(t.dev), U(X), xs, U(Y), ys, t.ne[0], t.rows])
        elif R == 1:
            self.mv(t, X, Y)
        else:
            self.mvb(t, X, xs, Y, ys, R)

    def mvb(self, t, X, xs, Y, ys, B):
        self.L_(f"k_mvb<{t.type}>", (t.rows + 7) // 8, 256, [U(t.dev), U(t.rb), U(X), xs, U(Y), ys, t.ne[0], t.rows, B])

    # ------------------------------------------------------------------------------------------------ one token
    def _token(self, want_logits, sample_key):
        """The whole decode step, launched on the stream (captured into a graph when graphs are on)."""
        ne, b = self.n_embd, self.b
        dp = self.d_meta + 4  # device position
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        cu.htod(self.d_meta, self.h_meta, 8, stream=self.d.stream)
        self.L_("k_hist_put", 1, 32, [U(self.d_hist), U(self.d_meta)])
        self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(self.d_meta), U(self.x), ne])
        for y in self.L:
            self._layer_one(y, dp, nvh, dv, Cc)
        if want_logits:
            self.rms(self.x, self.out_norm, self.xn, ne)
            self.mm(self.output, self.xn, self.logits)
            self._sample_kernels(sample_key, dp)

    def _layer_one(self, y, dp, nvh, dv, Cc):
        ne, b = self.n_embd, self.b
        l = y.idx
        qq = y.kind != "std" and all(t.type in QQ for t in ((y.q, y.k, y.v) if y.full else (y.qkv, y.gate, y.beta, y.alpha)))
        if qq: self.rms_q8(self.x, y.attn_norm, self.xn, ne)   # norm + its q8 copy in one launch
        else: self.rms(self.x, y.attn_norm, self.xn, ne)
        if y.kind == "std":
            self._attn_std(y, dp)
        elif y.full:
            self.mm(y.q, self.xn, b[1], quantized=qq); self.mm(y.k, self.xn, b[2], quantized=qq); self.mm(y.v, self.xn, b[3], quantized=qq)
            H, hd = self.n_head, self.hd
            self.L_("k_split_qg", (H * hd + 255) // 256, 256, [U(b[1]), U(b[4]), U(b[5]), H, hd])
            self.rms(b[4], y.qn, b[4], hd, H)
            self.rms(b[2], y.kn, b[2], hd, self.n_kv)
            rb_ = max(32, self.rot // 2)
            self.L_("k_rope_neox", H, rb_, [U(b[4]), hd, self.rot, 0, self.theta, U(dp)])
            self.L_("k_rope_neox", self.n_kv, rb_, [U(b[2]), hd, self.rot, 0, self.theta, U(dp)])
            off = y.fi * self.ctx * self.kvpb
            self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(b[2]), U(b[3]), U(self.kc + off), U(self.vc + off), 0, self.n_kv * hd, U(dp), self.hd])
            self.attn(b[4], off, b[6], dp)
            self.L_("k_sigmul", (H * hd + 255) // 256, 256, [U(b[6]), U(b[5]), H * hd])
            self.mm(y.o, b[6], self.x, acc=True)
        else:
            self.mm(y.qkv, self.xn, b[1], quantized=qq); self.mm(y.gate, self.xn, b[2], quantized=qq)
            self.mm(y.beta, self.xn, b[3], quantized=qq); self.mm(y.alpha, self.xn, b[3] + 64 * 4, quantized=qq)
            self.L_("k_conv", (Cc + 255) // 256, 256, [U(b[1]), U(self.convst + 4 * y.li * Cc * (self.ssm_conv - 1)), U(y.conv.dev), U(b[4]), Cc, self.ssm_conv])
            self._delta(b[4], b[2], b[3], b[3] + 256, y, self.ssm + 4 * y.li * nvh * self.ssm_state * dv, b[5])
            self.mm(y.sout, b[5], self.x, acc=True)
        self._ablate(l, 1, self.x)
        # MoE: the routed path reads the q8 rows from WQ/WD, so the norm writes them in the same launch
        if not y.dense and self._routed_ok(y) and not getattr(self, "_preq", False):
            self.rms_q8(self.x, y.post_norm, self.xn, ne, self.WQ, self.WD)
            self._preq = True
            try: self._moe_one(y, l)
            finally: self._preq = False
        else:
            self.rms(self.x, y.post_norm, self.xn, ne)
            self._moe_one(y, l)
        self._ablate(l, 2, self.x)
        if self.cap_on and self.cap:
            cu.dtod(self.cap + 4 * l * ne, self.x, 4 * ne, stream=self.d.stream)

    def attn_mode(self, pos):
        """Part of every decode graph's key. 0: short; 1: up to 4096; 2: up to 65536; 3: beyond."""
        return 0 if pos < self.attn_split_at else 1 if pos < 4096 else 2 if pos < 65536 else 3

    # ---- a verify window's rows together (kernels.cu, "window rows together")
    def _rows_ok(self, y, R):
        ok = getattr(y, "rows_ok", None)
        if ok is None:
            ne, H, hd, nkv = self.n_embd, self.n_head, self.hd, self.n_kv
            ok = os.environ.get("DUET_ROWS", "1") != "0" and self.family != "std" and ne % 32 == 0 and ne <= 8192 and (y.dense or self._routed_ok(y))
            if ok and y.full:
                ok = hd == 256 and H % nkv == 0 and H // nkv in (2, 4, 6, 8) and self.rot <= hd and all(t.type in QQ for t in (y.q, y.k, y.v, y.o)) and y.qn is not None and y.kn is not None
            elif ok:
                ok = (self.ssm_state == 128 and self.dv % 32 == 0 and 32 <= self.dv <= 1024 and self.ssm_conv <= 8
                      and all(t.type in QQ for t in (y.qkv, y.gate, y.beta, y.alpha, y.sout)) and y.beta.type == y.alpha.type and y.beta.rb == y.alpha.rb)
            if ok and not getattr(self, "RQ", 0):
                f = self._f
                self.RQ, self.RG = f(4 * H * hd), f(4 * H * hd)
                self.RCV, self.ROR, self.RBA = f(4 * self.C), f(4 * self.ssm_inner), f(4 * max(self.big, 2 * self.ssm_dtrank))
                self.rows_split = max(256, (self.ctx + 255) // 256)      # attn_shape uses 256 blocks in any window
                self.rows_po, self.rows_ml = cu.malloc(4 * nkv * self.rows_split * 2 * (H // nkv) * hd), cu.malloc(4 * 2 * nkv * self.rows_split * 2 * (H // nkv))
            y.rows_ok = ok = bool(ok)
        return ok and R <= 4

    attn_fast = os.environ.get("DUET_ATTN_LONG", "1") != "0"

    def attn_kernel(self, gq=0, ch=0, nr=0):
        """The window's attention kernel, or its merge without arguments."""
        if self.kv8 and self.attn_fast:
            return f"k_attn_long<{gq}, {ch}, {nr}>" if gq else "k_attn_long_merge"
        return f"k_attn_win<256, {gq}, {ch}, {nr}>" if gq else "k_attn_win_merge"

    def attn_own(self, sl=0):
        """Last arguments of the attention kernel: where the conversation of each row is (k_attn_long only)."""
        return [U(sl), U(self.kv_stride if sl else 0)] if self.kv8 and self.attn_fast else []

    def attn_shape(self):
        """Positions a block takes and blocks: short chats in small pieces (more blocks at work), only as many as can be used."""
        mode = int(self.attn_long)
        return (64, 64) if mode <= 1 else (256, 256) if mode == 2 else (256, self.rows_split)

    def _layer_rows(self, y, l, X, R, dpos, snap, src=0, sl=0, groups=None):
        """One layer over R rows (1 to 4). They follow each other in one conversation, or, with sl (address of R slot
        numbers on the card), each is the next token of a conversation of its own. groups: [(first row, conversations,
        rows each)] when some have two rows; those leave the state after their first row in snapshot 0, 1."""
        ne, big, BB, L_ = self.n_embd, self.big, self.BB, self.L_
        groups = groups or [(0, R, 1) if sl else (0, 1, R)]
        L_("k_rms_q8_rows", R, 1024, [U(X), U(y.attn_norm.dev), U(self.XNB), U(self.WQ), U(self.WD), ne, self.eps])
        if y.full:
            H, hd, nkv = self.n_head, self.hd, self.n_kv
            gq, off = H // nkv, y.fi * self.ctx * self.kvpb
            kc, vc = (self.kc_pool, self.vc_pool) if sl else (self.kc, self.vc)
            if not self._fw_set([(y.q, BB[0]), (y.k, BB[1]), (y.v, BB[2])], self.WQ, self.WD, big, R):
                self.mmn(y.q, self.WQ, self.WD, BB[0], big, R); self.mmn(y.k, self.WQ, self.WD, BB[1], big, R); self.mmn(y.v, self.WQ, self.WD, BB[2], big, R)
            L_("k_win_qkv", (H + nkv, R), 256, [U(BB[0]), U(BB[1]), U(BB[2]), big, U(y.qn.dev), U(y.kn.dev), U(self.RQ), U(self.RG), U(kc + off), U(vc + off),
                                                H, nkv, hd, self.rot, self.theta, U(dpos), self.eps, U(sl), U(self.kv_stride if sl else 0)])
            ch, ns = self.attn_shape()
            for r0, z, w in groups if sl else ():
                self._attn_crew(off, dpos, sl, r0, z, w)
            for j in range(0, 0 if sl else R, 2):
                nr = min(2, R - j)
                L_(self.attn_kernel(gq, ch, nr), (nkv, ns), 256, [U(self.RQ + 4 * j * H * hd), U(self.kc + off), U(self.vc + off), U(self.rows_po), U(self.rows_ml), nkv, ns, 1.0 / math.sqrt(hd), U(dpos + 4 * j)] + self.attn_own())
                L_(self.attn_kernel(), (H, nr), hd, [U(self.rows_po), U(self.rows_ml), U(self.RG + 4 * j * H * hd), ns, gq, H, hd, U(dpos + 4 * j), ch, nr, U(self.WQ + j * H * hd), U(self.WD + 4 * j * (H * hd // 32))])
            self.mmn(y.o, self.WQ, self.WD, X, ne, R, acc=True)
        else:
            nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
            if not self._fw_set([(y.qkv, BB[0]), (y.gate, BB[1]), (y.beta, self.RBA), (y.alpha, self.RBA + 4 * nvh)], self.WQ, self.WD, big, R):
                self.mmn(y.qkv, self.WQ, self.WD, BB[0], big, R); self.mmn(y.gate, self.WQ, self.WD, BB[1], big, R)
                t = y.beta; n = t.ne[0]; G = lanes(t.type, n); Rr = 32 // G
                L_(f"k_mmvq_two<{t.type}, {R}>", (2 * t.rows + 8 * Rr - 1) // (8 * Rr), 256, [U(t.dev), U(y.alpha.dev), U(t.rb), U(self.WQ), U(self.WD), U(self.RBA), big, n, t.rows, G])
            so, co = 4 * y.li * nvh * self.ssm_state * dv, 4 * y.li * Cc * (self.ssm_conv - 1)
            # rows are written to the first R-1 snapshots; the state may be read from any of them (src)
            for r, z, w in groups:                              # z conversations, w rows each
                sp = [(a + so, b + co) for a, b in (self.sp_list[:2] if sl and w > 1 else self.sp_list[: 3 if src else min(R - 1, self._nsnap)] if snap else [])]
                sp += [(0, 0)] * (3 - len(sp))
                ssm, conv, own, frm = (self.ssm_pool, self.conv_pool, sl + 4 * r, src if w > 1 else 0) if sl else (self.ssm, self.convst, 0, src)
                L_("k_conv_win", ((Cc + 255) // 256, 1, z), 256, [U(BB[0] + 4 * r * big), big, U(conv + co), U(y.conv.dev), U(self.RCV + 4 * r * Cc), Cc, self.ssm_conv, w] + [U(b) for _, b in sp] + [U(frm), U(own), U(self.conv_n if sl else 0)])
                L_("k_delta_win<128>", (nvh, (dv + 63) // 64, z), 256, [U(self.RCV + 4 * r * Cc), Cc, U(self.RBA + 4 * r * big), U(self.RBA + 4 * nvh + 4 * r * big), big, U(y.a.dev), U(y.dt.dev), U(ssm + so), U(self.ROR + 4 * r * nvh * dv),
                                                                    nvh, self.ssm_groups, dv, self.kmap, w] + [U(a) for a, _ in sp] + [U(frm), U(own), U(self.ssm_n if sl else 0)])
            L_("k_gnorm_q8", (nvh, R), dv, [U(self.ROR), U(BB[1]), big, U(y.snorm.dev), nvh, dv, self.eps, 1 if getattr(self, "gate_sigmoid", False) else 0, U(self.WQ), U(self.WD)])
            self.mmn(y.sout, self.WQ, self.WD, X, ne, R, acc=True)
        self._ablate(l, 1, X, R)
        if y.dense:
            self.rms(X, y.post_norm, self.XNB, ne, R)
            self._ffn(y, self.XNB, X, R)
        else:
            L_("k_rms_q8_rows", R, 1024, [U(X), U(y.post_norm.dev), U(self.XNB), U(self.WQ), U(self.WD), ne, self.eps])
            self._preq = True
            try: self._moe(y, l, self.XNB, X, R)
            finally: self._preq = False
        self._ablate(l, 2, X, R)

    def _attn_crew(self, off, dpos, sl, r0, n, w):
        """Attention of n conversations with w rows each, from row r0 of the window on."""
        H, hd, nkv = self.n_head, self.hd, self.n_kv
        gq = H // nkv; ch, ns = self.attn_shape()
        room = max(1, min(4, 2 * self.rows_split // (ns * w)))           # conversations whose partial sums fit at once
        for j in range(0, n, room):
            z, r = min(room, n - j), r0 + j * w
            self.L_(self.attn_kernel(gq, ch, w), (nkv, ns, z), 256, [U(self.RQ + 4 * r * H * hd), U(self.kc_pool + off), U(self.vc_pool + off), U(self.rows_po), U(self.rows_ml), nkv, ns, 1.0 / math.sqrt(hd), U(dpos + 4 * r)] + self.attn_own(sl + 4 * r))
            self.L_(self.attn_kernel(), (H, w, z), hd, [U(self.rows_po), U(self.rows_ml), U(self.RG + 4 * r * H * hd), ns, gq, H, hd, U(dpos + 4 * r), ch, w, U(self.WQ + r * H * hd), U(self.WD + 4 * r * (H * hd // 32))])

    def attn(self, q, off, out, dp):
        """Decode attention for one row at device position *dp: grouped flash decoding when the shapes fit."""
        H, hd, nkv = self.n_head, self.hd, self.n_kv
        gq = H // nkv if H % nkv == 0 else 0
        if hd == 256 and gq in (2, 4, 6, 8) and getattr(self, "attn_long", False) and os.environ.get("DUET_ATTN_OLD") != "1":
            CH = 256
            ns = (self.ctx + CH - 1) // CH
            if not getattr(self, "attn_po", 0):
                self.attn_po, self.attn_ml = cu.malloc(4 * nkv * ns * gq * hd), cu.malloc(4 * 2 * nkv * ns * gq)
            self.L_(f"k_attn_gs<256, {gq}, 256>", (nkv, ns), 256, [U(q), U(self.kc + off), U(self.vc + off), U(self.attn_po), U(self.attn_ml), nkv, ns, 1.0 / math.sqrt(hd), U(dp)])
            self.L_("k_attn_merge", H, hd, [U(self.attn_po), U(self.attn_ml), U(out), ns, gq, hd, U(dp), CH])
        else:
            self.L_("k_attn", H, 256, [U(q), U(self.kc + off), U(self.vc + off), U(out), U(self.scores), 1, nkv, hd, H // nkv, 1.0 / math.sqrt(hd), self.ctx, U(dp)], shmem=hd * 4)

    def _attn_std(self, y, dp):
        """Standard attention (llama family): q/k/v (+bias), optional q/k RMS norm, full RoPE, cache, attention, out."""
        ne, b = self.n_embd, self.b
        H, hd, nkv = self.n_head, self.hd, self.n_kv
        qq = all(t.type in QQ for t in (y.q, y.k, y.v))
        if qq: self.quant(self.xn, ne)
        self.mm(y.q, self.xn, b[1], quantized=qq); self.mm(y.k, self.xn, b[2], quantized=qq); self.mm(y.v, self.xn, b[3], quantized=qq)
        for t, buf, n in ((y.bq, b[1], H * hd), (y.bk, b[2], nkv * hd), (y.bv, b[3], nkv * hd)):
            if t is not None:
                self.L_("k_add", (n + 255) // 256, 256, [U(buf), U(t.dev), n])
        if y.qn is not None: self.rms(b[1], y.qn, b[1], hd, H)
        if y.kn is not None: self.rms(b[2], y.kn, b[2], hd, nkv)
        rb_ = max(32, self.rot // 2)
        self.L_("k_rope_neox", H, rb_, [U(b[1]), hd, self.rot, 0, self.theta, U(dp)])
        self.L_("k_rope_neox", nkv, rb_, [U(b[2]), hd, self.rot, 0, self.theta, U(dp)])
        off = y.fi * self.ctx * self.kvpb
        self.L_("k_store_kv", (nkv * hd + 255) // 256, 256, [U(b[2]), U(b[3]), U(self.kc + off), U(self.vc + off), 0, nkv * hd, U(dp), self.hd])
        self.attn(b[1], off, b[6], dp)
        self.mm(y.o, b[6], self.x, acc=True)

    def _delta(self, qkv, z, braw, araw, y, S, out):
        args = [U(qkv), U(z), U(braw), U(araw), U(y.a.dev), U(y.dt.dev), U(y.snorm.dev), U(S), U(out), self.ssm_dtrank, self.ssm_groups]
        if self.ssm_state == 128:
            nvh, dv = self.ssm_dtrank, self.dv
            self.L_("k_delta_p<128>", (nvh, (dv + 63) // 64), 256, [U(qkv), U(braw), U(araw), U(y.a.dev), U(y.dt.dev), U(S), U(self.b[0]), nvh, self.ssm_groups, dv, self.kmap])
            self.L_("k_gnorm_sig" if getattr(self, "gate_sigmoid", False) else "k_gnorm", nvh, max(32, (dv + 31) // 32 * 32), [U(self.b[0]), U(z), U(y.snorm.dev), U(out), dv, self.eps])
        else:
            self.L_("k_delta", self.ssm_dtrank, max(128, (self.dv + 31) // 32 * 32), args[:11] + [self.ssm_state, self.dv, self.kmap, self.eps])

    def _ablate(self, l, mode, x, rows=1):
        if self.abl_on and (self.abl_mode & mode) and l < self.n_layer and self.abl_w[l] != 0.0:
            for r in range(rows):
                self.L_("k_ablate", 1, 256, [U(x + 4 * r * self.n_embd), U(self.abl + 4 * l * self.n_embd), float(self.abl_w[l]), self.n_embd])

    def _fusable(self, y):
        """Shared expert can ride along as expert k+1: same formats and width as the routed experts."""
        return bool(y.gs and y.ge.type in QQ and y.de.type in QQ and y.ue.type == y.ge.type and y.gs.type == y.ge.type
                    and y.us.type == y.ue.type and y.ds.type == y.de.type and y.gs.ne[1] == y.ge.ne[1] and self.n_exp <= 1024)

    def _routed_ok(self, y):
        """Routed experts on the q8 pair kernels (and the CPU tier); a shared expert in other formats runs beside them."""
        return bool(not y.dense and y.ge.type in QQ and y.ue.type == y.ge.type and y.de.type in QQ and self.n_exp <= 1024
                    and (not y.gs or (y.gs.type in QQ and y.us.type == y.gs.type and y.ds.type in QQ)))

    def _moe(self, y, l, Xn, X, R):
        """MoE for R rows: router -> one kernel for top-k + pointer tables (shared expert as entry k when it has the
        routed experts' formats) -> fused gate/up over every pair -> fused down + weighted sum into the residual."""
        if self._fw_moe(y, l, Xn, X, R):
            return
        ne, k = self.n_embd, self.k_exp
        fused = self._fusable(y)
        kk = k + (1 if fused else 0)
        sg = 0
        if y.sgate and R <= 4 and y.router.type == 0 and y.sgate.type == 0 and y.sgate.rows == 1 and ne % 4 == 0:
            self.L_(f"k_mvn_route<{R}>", (self.n_exp + 8) // 8, 256, [U(y.router.dev), U(y.sgate.dev), U(Xn), ne, U(self.RB), self.n_exp, U(self.SGB), ne, self.n_exp]); sg = self.SGB
        else:
            if y.sgate:
                self.mvf(y.sgate, Xn, ne, self.SGB, 1, R); sg = self.SGB
            self.mvf(y.router, Xn, ne, self.RB, self.n_exp, R)
        cpu = self.cpu if (self.cpu and not self.all_in_vram) else None
        sh = (y.gs.dev, y.us.dev, y.ds.dev) if fused else (0, 0, 0)
        self.L_("k_moe_route", R, 32, [U(self.RB), self.n_exp, k, l, U(self.d_eptr), U(self.d_res), U(self.PG), U(self.PU), U(self.PD),
                                      U(self.PTOK), U(self.PW), U(self.d_counts), U(self.d_miss), U(sh[0]), U(sh[1]), U(sh[2]), U(sg if fused else 0), 1 if fused else 0]
                + (cpu.route_args() if cpu else [U(0), U(0)]))
        if cpu:
            cpu.fork(y, l, Xn, R)   # the CPU computes the experts outside VRAM while the GPU does the rest
        if not getattr(self, "_preq", False):   # Qwen4's mixer already wrote Xn's q8 copy into WQ/WD
            self.quant(Xn, ne, R, ne, self.WQ, self.WD)
        ff, tq, td = y.ge.ne[1], y.ge.type, y.de.type
        npair = R * kk
        G = lanes(tq, ne); Rr = 32 // G
        self.L_(f"k_mmvq_gu<{tq}>", ((ff + 8 * Rr - 1) // (8 * Rr), npair), 256, [U(self.PG), U(self.PU), U(0), U(0), U(y.ge.rb), U(self.WQ), U(self.WD), ne, U(self.PTOK), U(self.EAB), ff, ne, ff, G])
        self.quant(self.EAB, ff, npair, ff, self.EQ2, self.ED2)
        G = lanes(td, ff); Rr = 32 // G
        self.L_(f"k_mmvq_down<{td}>", ((ne + 8 * Rr - 1) // (8 * Rr), R), 256, [U(self.PD), U(0), kk, U(y.de.rb), U(self.EQ2), U(self.ED2), ff, U(self.PW), 0, U(X), ne, ff, ne, G])
        if y.gs and not fused and R >= 2 and os.environ.get("DUET_SH_MMN", "0") == "1":
            # shared expert over R rows with multi-row matmuls: its weights are read once, not once per row
            fs = y.gs.ne[1]
            self.mmn(y.gs, self.WQ, self.WD, self.EGB, fs, R); self.mmn(y.us, self.WQ, self.WD, self.EUB, fs, R)
            self.L_("k_silu_mul_sg", ((fs + 255) // 256, R), 256, [U(self.EGB), U(self.EUB), U(self.SHA), fs, fs, U(self.SGB if y.sgate else 0)])
            self.quant(self.SHA, fs, R, fs, self.EQ2, self.ED2)
            self.mmn(y.ds, self.EQ2, self.ED2, X, ne, R, acc=True)
        elif y.gs and not fused:   # shared expert in its own formats, every row
            fs, ts, tds = y.gs.ne[1], y.gs.type, y.ds.type
            G = lanes(ts, ne); Rr = 32 // G
            self.L_(f"k_mmvq_gu<{ts}>", ((fs + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(0), U(y.gs.dev), U(y.us.dev), U(y.gs.rb), U(self.WQ), U(self.WD), ne, U(0), U(self.SHA), fs, ne, fs, G])
            self.quant(self.SHA, fs, R, fs, self.EQ2, self.ED2)
            G = lanes(tds, fs); Rr = 32 // G
            self.L_(f"k_mmvq_down<{tds}>", ((ne + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(y.ds.dev), 1, U(y.ds.rb), U(self.EQ2), U(self.ED2), fs, U(self.SGB if y.sgate else 0), 1 if y.sgate else 0, U(X), ne, fs, ne, G])
        if cpu:
            cpu.join(X, R)

    def _moe_one(self, y, l):
        ne, k = self.n_embd, self.k_exp
        if y.dense:
            return self._ffn(y, self.xn, self.x, 1)
        if self._routed_ok(y):
            return self._moe(y, l, self.xn, self.x, 1)
        self.mvf(y.router, self.xn, self.n_embd, self.b[6], self.n_exp, 1)
        self.L_("k_router", 1, 32, [U(self.b[6]), self.n_exp, k, U(self.eid), U(self.ew)])
        self.L_("k_route_t", 1, 32, [U(self.eid), l, self.n_exp, k, U(self.d_eptr), U(self.d_res), U(self.tG), U(self.tU), U(self.tD), U(self.d_counts), U(self.d_miss)])
        ff = y.ge.ne[1]
        tq = y.ge.type
        if tq in QQ and y.ue.type == tq and y.de.type in QQ:
            self.quant(self.xn, ne)
            G = lanes(tq, ne); R = 32 // G
            self.L_(f"k_mmvq_gu<{tq}>", ((ff + 8 * R - 1) // (8 * R), k), 256, [U(self.tG), U(self.tU), U(0), U(0), U(y.ge.rb), U(self.XQ), U(self.XD), 0, U(0), U(self.EA), ff, ne, ff, G])
            self.quant(self.EA, ff, k, ff, self.EQ, self.ED)
            td = y.de.type; G = lanes(td, ff); R = 32 // G
            self.L_(f"k_mmvq_down<{td}>", ((ne + 8 * R - 1) // (8 * R), 1), 256, [U(self.tD), U(0), k, U(y.de.rb), U(self.EQ), U(self.ED), ff, U(self.ew), 0, U(self.x), 0, ff, ne, G])
        else:
            raise RuntimeError(f"expert type {tq}/{y.de.type} needs the fp32 expert path (not built yet)")
        if y.gs:
            fs = y.gs.ne[1]
            if y.sgate: self.mvf(y.sgate, self.xn, self.n_embd, self.shg, 1, 1)
            ts = y.gs.type
            G = lanes(ts, ne); R = 32 // G
            self.L_(f"k_mmvq_gu<{ts}>", ((fs + 8 * R - 1) // (8 * R), 1), 256, [U(0), U(0), U(y.gs.dev), U(y.us.dev), U(y.gs.rb), U(self.XQ), U(self.XD), 0, U(0), U(self.SA), fs, ne, fs, G])
            self.quant(self.SA, fs, 1, fs, self.EQ, self.ED)
            td = y.ds.type; G = lanes(td, fs); R = 32 // G
            self.L_(f"k_mmvq_down<{td}>", ((ne + 8 * R - 1) // (8 * R), 1), 256, [U(0), U(y.ds.dev), 1, U(y.ds.rb), U(self.EQ), U(self.ED), fs, U(self.shg if y.sgate else 0), 1 if y.sgate else 0, U(self.x), 0, fs, ne, G])

    def _sample_kernels(self, key, dp):
        """Sampling on the GPU: repetition penalty, then argmax (greedy) or each block's top-K candidates."""
        if key is None:
            return
        greedy, K, rep, win = key
        if rep > 1.0 and win > 0:
            self.L_("k_rep", 1, 1, [U(self.logits), U(self.d_hist), U(dp), win, float(rep)])
        if greedy:
            self.L_("k_argmax1", 128, 256, [U(self.logits), self.n_vocab, U(self.am_v), U(self.am_i)])
            self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(self.d_tok)])
            cu.dtoh(self.h_out, self.d_tok, 4, stream=self.d.stream)
        else:
            nb = 128
            per = (self.n_vocab + nb - 1) // nb
            self.L_("k_topk_blocks", nb, 256, [U(self.logits), self.n_vocab, K, U(self.cv), U(self.ci)], shmem=4 * per)
            cu.dtoh(self.h_cv, self.cv, 4 * nb * K, stream=self.d.stream)
            cu.dtoh(self.h_ci, self.ci, 4 * nb * K, stream=self.d.stream)

    def step(self, tok, want_logits, sample_key=None):
        if self.pos >= self.ctx:
            raise RuntimeError(f"context full ({self.ctx} tokens)")
        if not (0 <= tok < self.tok_embd.ne[1]):
            raise RuntimeError("token out of range")
        mv = (C.c_int * 2).from_address(self.h_meta)
        mv[0], mv[1] = tok, self.pos
        key = (bool(want_logits), sample_key if want_logits else None)
        self.attn_long = self.attn_mode(self.pos)
        if self.graph_on and not self.cap_on:
            g = self.graphs.get(key + (self.attn_long,))
            if g is None:
                self.d.sync()
                g = cu.Graph(self.d.stream)
                g.begin()
                try:
                    self._token(*key)
                    g.end()
                except Exception:
                    try: g.end()
                    except Exception: pass
                    raise
                self.graphs[key + (self.attn_long,)] = g
            g.run()
        else:
            self._token(*key)
        self.d.sync()
        self.pos += 1
        self.hist.append(tok)
        self.logits_ok = bool(want_logits)
        self.sampled_key = key[1]
        self.cur = ("logits",)
        self.hprev_ok = False
        self.ntok = getattr(self, "ntok", 0) + 1
        if self.ntok % self.adapt_every == 0:
            if self.adapt():
                pass

    def graph_drop(self):
        for gd in [*getattr(self, "slot_graphs", [self.graphs]), getattr(self, "crew_graphs", {})]:
            for g in gd.values():
                g.drop()
            gd.clear()
        self.graphs = self.slot_graphs[self.slot] if getattr(self, "slot_graphs", None) else {}

    # ------------------------------------------------------------------------------------------------ parallel slots
    SLOT_FIELDS = ("pos", "hist", "logits_ok", "pending", "hprev_ok", "cur", "sampled_key", "forced", "_lk_idx", "_lk_n", "ck", "win_key")

    def activate(self, s):
        """Make slot s the active conversation: its KV cache, DeltaNet state, history and counters."""
        s = int(s)
        if not (0 <= s < self.nslots):
            raise RuntimeError(f"slot {s} out of range (0..{self.nslots - 1})")
        if s == self.slot:
            return
        self.sp.settle()                           # what the guesses left open belongs to the slot that is left
        self.d.sync()
        self.slot_state[self.slot] = {k: getattr(self, k, None) for k in self.SLOT_FIELDS}
        st = self.slot_state[s]
        self.slot = s
        self.kc, self.vc = self.kc_pool + s * self.kv_stride, self.vc_pool + s * self.kv_stride
        self.ssm, self.convst = self.ssm_pool + 4 * s * self.ssm_n, self.conv_pool + 4 * s * self.conv_n
        self.ck_ssm = (self.ck_ssm_pool + 4 * s * self.ssm_n) if self.ck_ssm_pool else 0
        self.ck_conv = (self.ck_conv_pool + 4 * s * self.conv_n) if self.ck_conv_pool else 0
        self.d_hist = self.hist_pool + s * self.hist_stride
        self.MH2 = self.mh2_pool + 16 * s * self.n_embd      # four rows of it a slot
        self.graphs = self.slot_graphs[s]          # graphs bake in the slot's pointers
        if st is None:                             # first use: an empty conversation
            self.pos, self.hist, self.logits_ok, self.pending, self.hprev_ok, self.cur = 0, [], False, None, False, ("logits",)
            self.sampled_key, self.forced, self._lk_idx, self._lk_n, self.win_key = None, None, {}, 0, None
            self.ck = None
            cu.memset0(self.ssm, 4 * self.ssm_n); cu.memset0(self.convst, 4 * self.conv_n)
        else:
            for k, v in st.items():
                setattr(self, k, v)

    def _slot_pos(self, s):
        return self.pos if s == self.slot else (self.slot_state[s] or {}).get("pos", 0)

    # ------------------------------------------------------------------------------------------------ conversations side by side
    def crew_ok(self):
        """Up to four conversations as rows of one fast pass (_layer_rows with a slot for every row)."""
        ok = getattr(self, "_crew_ok", None)
        if ok is None:
            ok = self._crew_ok = bool(self.nslots > 1 and self.family == "q35" and self.kv8 and self.attn_fast and getattr(self, "hc", 0) == 0 and self.tok_embd.type in (0, 1, 30, 8, 12, 13, 14)
                                      and self.output.type in QQ and os.environ.get("DUET_CREW_ROWS", "1") != "0" and all(self._rows_ok(y, 1) for y in self.L))
        return ok

    def crew_step(self, slots, toks, keys, tune):
        """The next token of each conversation: toks[j] is read by slots[j], keys[j] its sampler (skey), tune[j] its
        (temp, top_p, min_p). Conversations share every launch, so four cost little more than one."""
        n = len(slots)
        if n > 4:                                      # the readers take four rows: five are three and two
            h = (n + 1) // 2 if n < 8 else 4
            return self.crew_step(slots[:h], toks[:h], keys[:h], tune[:h]) + self.crew_step(slots[h:], toks[h:], keys[h:], tune[h:])
        self.sp.settle(crew=False)
        at = sorted(range(n), key=lambda j: slots[j])  # one graph for the same conversations in any order
        slots, toks, keys, tune = ([v[j] for j in at] for v in (slots, toks, keys, tune))
        M, V, R = self.d_mmeta, self.n_vocab, n
        mt = (C.c_int * 64).from_address(self.h_mmeta)
        poss = [self._slot_pos(s) for s in slots]
        for j, s in enumerate(slots):
            if poss[j] + 1 >= self.ctx:
                raise RuntimeError(f"slot {s}: context full")
            if self.kv_elastic and poss[j] + 16 > self.kv_rooms[s]:
                self.kv_need(min(self.ctx, poss[j] + 16), s)
            mt[j], mt[8 + j], mt[24 + j] = int(toks[j]), poss[j], s
        K = self._crew_k(keys)
        self.attn_long = self.attn_mode(max(poss))
        cg = self.sp.crew = crewguess.make(self.sp) if self.sp.crew is None else self.sp.crew       # False: not for this model
        if cg: cg.settle(); cg.before(slots)
        self._crew_graph(("crew", tuple(slots), tuple(keys), max(1, int(self.attn_long))), lambda: self._crew_pass(slots, keys, R, K)).run()
        self.d.sync()
        out = [0] * n
        for j, s in enumerate(slots):
            t = 4 * j * 128 * K
            out[at[j]] = int(mt[16 + j]) if keys[j][0] else self._finish(self.h_cv + t, self.h_ci + t, keys[j][1], *tune[j], stride_k=K)
            self._crew_read(s, [int(toks[j])])
        if cg: cg.note(slots, toks)
        self._crew_count(R)
        return out

    def crew_guess(self, slots, toks, samps):
        """crew_step for two or three conversations with guesses in the places left over: a list of tokens for each, or
        None where that does not apply (the caller goes on with step_multi_mixed)."""
        cg = self.sp.crew
        if not cg or not 2 <= len(slots) <= 3: return None
        at = sorted(range(len(slots)), key=lambda j: slots[j])
        slots, toks, samps = ([v[j] for j in at] for v in (slots, toks, samps))
        g = cg.able(slots)
        if not g: return None
        self.sp.settle(crew=False)
        cg.before(slots)
        got = cg.step(slots, toks, [self.skey(float(t), int(k), float(r), int(w)) for t, k, _p, _m, r, w in samps], [(float(t), float(p), float(m)) for t, _k, p, m, _r, _w in samps], g)
        out = [None] * len(slots)
        for i, j in enumerate(at): out[j] = got[i]
        return out

    def _crew_k(self, keys):
        K = max((k[1] for k in keys if not k[0]), default=0)
        if K and not getattr(self, "cv_m", 0):
            self.cv_m, self.ci_m = cu.malloc(8 * 128 * self.KMAXC * 4), cu.malloc(8 * 128 * self.KMAXC * 4)
        return K

    def _crew_graph(self, gk, body):
        g = self.crew_graphs.get(gk)
        if g is None:
            self.d.sync()
            if len(self.crew_graphs) > 96:
                for x in self.crew_graphs.values(): x.drop()
                self.crew_graphs.clear()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                body(); g.end()
            except Exception:
                try: g.end()
                except Exception: pass  # noqa: BLE001
                raise
            self.crew_graphs[gk] = g
        return g

    def _crew_read(self, s, toks):
        """Conversation s has read these tokens in a shared pass."""
        now = dict(logits_ok=False, hprev_ok=False, pending=None, forced=None, cur=("logits",))
        if s == self.slot:
            self.pos += len(toks); self.hist.extend(toks); self.__dict__.update(now)
        else:
            st = self.slot_state[s]; st["pos"] += len(toks); st["hist"].extend(toks); st.update(now)

    def _crew_count(self, n):
        self.ntok = getattr(self, "ntok", 0) + n
        if self.ntok % self.adapt_every < n:
            self.adapt()

    def _crew_pass(self, slots, keys, R, K):
        M = self.d_mmeta
        cu.htod(M, self.h_mmeta, 128, stream=self.d.stream)
        self._crew_body(slots, keys, R, K, M, M + 32, M + 64, M + 96)
        if self.sp.crew: cu.dtod(self.sp.crew.HID, self.XB, 4 * R * self.n_embd, stream=self.d.stream)
        cu.dtoh(self.h_mmeta + 64, M + 64, 4 * R, stream=self.d.stream)

    def _crew_body(self, slots, keys, R, K, tok, pos, best, sl, groups=None, src=0):
        """The model over R rows, slots[j] and keys[j] those of row j; tok, pos, best, sl: ints on the card, one a row."""
        ne, V = self.n_embd, self.n_vocab
        for j, s in enumerate(slots):
            self.L_("k_hist_at", 1, 1, [U(self.hist_pool + s * self.hist_stride), U(tok + 4 * j), U(pos + 4 * j)])
        self.L_(f"k_embed_rows<{self.tok_embd.type}>", R, 32, [U(self.embed_src), U(self.tok_embd.rb), U(tok), U(self.XB), ne])
        for y in self.L:
            self._layer_rows(y, y.idx, self.XB, R, pos, False, src=src, sl=sl, groups=groups)
        self.L_("k_rms_q8_rows", R, 1024, [U(self.XB), U(self.out_norm.dev), U(self.XNB), U(self.WQ), U(self.WD), ne, self.eps])
        self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
        for j, s in enumerate(slots):
            greedy, _, rep, win = keys[j]
            lg = self.LB + 4 * j * V
            if rep > 1.0 and win > 0:
                self.L_("k_rep", 1, 1, [U(lg), U(self.hist_pool + s * self.hist_stride), U(pos + 4 * j), win, float(rep)])
            if greedy:
                self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(best + 4 * j)])
        if K:
            self.L_("k_topk_rows", (128, R), 256, [U(self.LB), V, K, U(self.cv_m), U(self.ci_m)], shmem=4 * ((V + 127) // 128))
            cu.dtoh(self.h_cv, self.cv_m, 4 * R * 128 * K, stream=self.d.stream); cu.dtoh(self.h_ci, self.ci_m, 4 * R * 128 * K, stream=self.d.stream)

    def step_multi(self, slots, toks, key, temp, top_p, min_p):
        """One token for each of R slots (R <= 8) in a single pass: every weight and expert read once for all rows.
        toks[j] is the next input of slot slots[j] (already sampled, not yet evaluated). Returns the next token of
        each row, sampled on the GPU (greedy) or from its top-K (sampling)."""
        R = len(slots)
        if not 1 <= R <= 8:
            raise RuntimeError("step_multi takes 1..8 rows")
        if self.crew_ok():
            return self.crew_step(slots, toks, [key] * R, [(temp, top_p, min_p)] * R)
        self.sp.settle()
        ne, V, M = self.n_embd, self.n_vocab, self.d_mmeta
        mt = (C.c_int * 64).from_address(self.h_mmeta)
        poss = [self._slot_pos(s) for s in slots]
        for j in range(R):
            if poss[j] + 1 >= self.ctx:
                raise RuntimeError(f"slot {slots[j]}: context full")
            if self.kv_elastic and poss[j] + 16 > self.kv_rooms[slots[j]]:
                self.kv_need(min(self.ctx, poss[j] + 16), slots[j])
            mt[j], mt[8 + j] = int(toks[j]), poss[j]
        a = self.slot
        rowoff = [((s - a) * self.kv_stride, 4 * (s - a) * self.ssm_n, 4 * (s - a) * self.conv_n) for s in slots]
        self.attn_long = self.attn_mode(max(poss))
        gk = ("multi", tuple(slots), key, self.attn_long)
        g = self.graphs.get(gk)
        if g is None:
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                cu.htod(M, self.h_mmeta, 64, stream=self.d.stream)
                for j, s in enumerate(slots):
                    self.L_("k_hist_at", 1, 1, [U(self.hist_pool + s * self.hist_stride), U(M + 4 * j), U(M + 32 + 4 * j)])
                    self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XB + 4 * j * ne), ne])
                for y in self.L:
                    self._layer_win(y, y.idx, self.XB, R, M + 32, False, rowoff=rowoff)
                self.rms(self.XB, self.out_norm, self.XNB, ne, R)
                self.quant(self.XNB, ne, R, ne, self.WQ, self.WD)
                self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
                greedy, K, rep, win = key
                for j, s in enumerate(slots):
                    lg = self.LB + 4 * j * V
                    if rep > 1.0 and win > 0:
                        self.L_("k_rep", 1, 1, [U(lg), U(self.hist_pool + s * self.hist_stride), U(M + 32 + 4 * j), win, float(rep)])
                    if greedy:
                        self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                        self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 64 + 4 * j)])
                    else:
                        per = (V + 127) // 128
                        self.L_("k_topk_blocks", 128, 256, [U(lg), V, K, U(self.cv), U(self.ci)], shmem=4 * per)
                        cu.dtoh(self.h_cv + 4 * j * 128 * self.KMAXC, self.cv, 4 * 128 * K, stream=self.d.stream)
                        cu.dtoh(self.h_ci + 4 * j * 128 * self.KMAXC, self.ci, 4 * 128 * K, stream=self.d.stream)
                cu.dtoh(self.h_mmeta + 64, M + 64, 4 * R, stream=self.d.stream)
                g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                raise
            self.graphs[gk] = g
        g.run()
        self.d.sync()
        out = []
        greedy, K = key[0], key[1]
        for j, s in enumerate(slots):
            out.append(int(mt[16 + j]) if greedy else
                       self._finish(self.h_cv + 4 * j * 128 * self.KMAXC, self.h_ci + 4 * j * 128 * self.KMAXC, K, temp, top_p, min_p))
            # the slot advanced by one token; its MTP head and window state no longer follow
            if s == self.slot:
                self.pos += 1; self.hist.append(int(toks[j])); self.hprev_ok = False; self.pending = None
                self.logits_ok = False; self.cur = ("logits",); self.forced = None
            else:
                st = self.slot_state[s]
                st["pos"] += 1; st["hist"].append(int(toks[j])); st["hprev_ok"] = False; st["pending"] = None
                st["logits_ok"] = False; st["cur"] = ("logits",); st["forced"] = None
        self.ntok = getattr(self, "ntok", 0) + R
        if self.ntok % self.adapt_every < R:
            self.adapt()
        return out

    def step_multi_mixed(self, slots, toks, samps):
        """One pass for R <= 8 slots with independent per-row sampler tuples (temp, top_k, top_p, min_p, rep, rep_n).
        All weights and experts are read once across mixed chat/crew/greedy rows; non-greedy rows use one coalesced
        k_topk_rows launch and two contiguous DMA transfers instead of R launches and 2R transfers."""
        R = len(slots)
        if not 1 <= R <= 8:
            raise RuntimeError("step_multi_mixed takes 1..8 rows")
        keys = [self.skey(float(t), int(k), float(r), int(w)) for t, k, _p, _m, r, w in samps]
        if self.crew_ok():
            return self.crew_step(slots, toks, keys, [(float(t), float(p), float(m)) for t, _k, p, m, _r, _w in samps])
        self.sp.settle()
        if len(set(keys)) == 1 and len({(float(t), float(p), float(m)) for t, _k, p, m, _r, _w in samps}) == 1:
            t0, _k0, p0, m0, _r0, _w0 = samps[0]
            return self.step_multi(slots, toks, keys[0], float(t0), float(p0), float(m0))
        ne, V, M = self.n_embd, self.n_vocab, self.d_mmeta
        mt = (C.c_int * 64).from_address(self.h_mmeta)
        poss = [self._slot_pos(s) for s in slots]
        for j in range(R):
            if poss[j] + 1 >= self.ctx:
                raise RuntimeError(f"slot {slots[j]}: context full")
            if self.kv_elastic and poss[j] + 16 > self.kv_rooms[slots[j]]:
                self.kv_need(min(self.ctx, poss[j] + 16), slots[j])
            mt[j], mt[8 + j] = int(toks[j]), poss[j]
        any_sample = any(not k[0] for k in keys)
        k_max = max((k[1] for k in keys if not k[0]), default=0)
        if any_sample and not getattr(self, "cv_m", 0):
            self.cv_m = cu.malloc(8 * 128 * self.KMAXC * 4)
            self.ci_m = cu.malloc(8 * 128 * self.KMAXC * 4)
        a = self.slot
        rowoff = [((s - a) * self.kv_stride, 4 * (s - a) * self.ssm_n, 4 * (s - a) * self.conv_n) for s in slots]
        self.attn_long = self.attn_mode(max(poss))
        gk = ("multi_mixed", tuple(slots), tuple(keys), self.attn_long)
        g = self.graphs.get(gk)
        if g is None:
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                cu.htod(M, self.h_mmeta, 64, stream=self.d.stream)
                for j, s in enumerate(slots):
                    self.L_("k_hist_at", 1, 1, [U(self.hist_pool + s * self.hist_stride), U(M + 4 * j), U(M + 32 + 4 * j)])
                    self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XB + 4 * j * ne), ne])
                for y in self.L:
                    self._layer_win(y, y.idx, self.XB, R, M + 32, False, rowoff=rowoff)
                self.rms(self.XB, self.out_norm, self.XNB, ne, R)
                self.quant(self.XNB, ne, R, ne, self.WQ, self.WD)
                self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
                for j, s in enumerate(slots):
                    greedy, _K, rep, win = keys[j]
                    lg = self.LB + 4 * j * V
                    if rep > 1.0 and win > 0:
                        self.L_("k_rep", 1, 1, [U(lg), U(self.hist_pool + s * self.hist_stride), U(M + 32 + 4 * j), win, float(rep)])
                    if greedy:
                        self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                        self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 64 + 4 * j)])
                if any_sample:
                    per = (V + 127) // 128
                    self.L_("k_topk_rows", (128, R), 256, [U(self.LB), V, k_max, U(self.cv_m), U(self.ci_m)], shmem=4 * per)
                    nbytes = 4 * R * 128 * k_max
                    cu.dtoh(self.h_cv, self.cv_m, nbytes, stream=self.d.stream)
                    cu.dtoh(self.h_ci, self.ci_m, nbytes, stream=self.d.stream)
                cu.dtoh(self.h_mmeta + 64, M + 64, 4 * R, stream=self.d.stream)
                g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                raise
            self.graphs[gk] = g
        g.run()
        self.d.sync()
        out = []
        for j, s in enumerate(slots):
            greedy, K = keys[j][0], keys[j][1]
            temp, _tk, top_p, min_p, _rep, _win = samps[j]
            if greedy:
                out.append(int(mt[16 + j]))
            else:
                off = 4 * j * 128 * k_max
                out.append(self._finish(self.h_cv + off, self.h_ci + off, K, float(temp), float(top_p), float(min_p), stride_k=k_max))
            if s == self.slot:
                self.pos += 1; self.hist.append(int(toks[j])); self.hprev_ok = False; self.pending = None
                self.logits_ok = False; self.cur = ("logits",); self.forced = None
            else:
                st = self.slot_state[s]
                st["pos"] += 1; st["hist"].append(int(toks[j])); st["hprev_ok"] = False; st["pending"] = None
                st["logits_ok"] = False; st["cur"] = ("logits",); st["forced"] = None
        self.ntok = getattr(self, "ntok", 0) + R
        if self.ntok % self.adapt_every < R:
            self.adapt()
        return out

    # ------------------------------------------------------------------------------------------------ batch
    def step_batch(self, toks, want_logits):
        B = len(toks)
        if self.pos + B > self.ctx:
            raise RuntimeError(f"context full ({self.ctx} tokens)")
        for t in toks:
            if not (0 <= t < self.tok_embd.ne[1]):
                raise RuntimeError("token out of range")
        ne = self.n_embd
        arr = np.array(toks, np.int32)
        cu.htod(self.d_toks, arr.ctypes.data, 4 * B)
        h = np.array(toks, np.int32)
        cu.htod(self.d_hist + 4 * self.pos, h.ctypes.data, 4 * B)
        for i in range(B):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(self.d_toks + 4 * i), U(self.XB + 4 * i * ne), ne])
        for y in self.L:
            self._layer_batch(y, y.idx, self.XB, B, self.pos)
            if self.cap_on and self.cap:
                cu.dtod(self.cap + 4 * y.idx * ne, self.XB + 4 * (B - 1) * ne, 4 * ne, stream=self.d.stream)
        cu.dtod(self.x, self.XB + 4 * (B - 1) * ne, 4 * ne, stream=self.d.stream)
        if self.has_mtp and self.spec_on:
            self._mtp_build(list(toks), self.pos)
        self.pos += B
        self.hist.extend(toks)
        if want_logits:
            self.rms(self.x, self.out_norm, self.xn, ne)
            self.mm(self.output, self.xn, self.logits)
        self.d.sync()
        self.logits_ok = bool(want_logits)
        self.sampled_key = None
        self.cur = ("logits",)

    def _mtp_keys(self, X, B, p0):
        """The MTP head's cache for B rows: its keys and values, nothing else. What the layer would go on to compute
        (attention over the whole context, experts) is only needed for a draft, and drafts come from _mtp_pass."""
        y = self.Mh
        if not y.full:
            return self._layer_batch(y, self.n_layer, X, B, p0)
        ne, big, BB, hd = self.n_embd, self.big, self.BB, self.hd
        self.rms(X, y.attn_norm, self.XNB, ne, B)
        self.mvb(y.k, self.XNB, ne, BB[1], big, B); self.mvb(y.v, self.XNB, ne, BB[2], big, B)
        off = y.fi * self.ctx * self.kvpb
        for r in range(B):
            k, v = BB[1] + 4 * r * big, BB[2] + 4 * r * big
            self.rms(k, y.kn, k, hd, self.n_kv)
            self.L_("k_rope_neox", self.n_kv, max(32, self.rot // 2), [U(k), hd, self.rot, p0 + r, self.theta, U(0)])
            self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(k), U(v), U(self.kc + off), U(self.vc + off), p0 + r, self.n_kv * hd, U(0), self.hd])

    def _layer_batch(self, y, l, X, B, p0):
        ne, big, BB = self.n_embd, self.big, self.BB
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        self.rms(X, y.attn_norm, self.XNB, ne, B)
        b = self.b
        if y.full:
            self.mvb(y.q, self.XNB, ne, BB[0], big, B); self.mvb(y.k, self.XNB, ne, BB[1], big, B); self.mvb(y.v, self.XNB, ne, BB[2], big, B)
            H, hd = self.n_head, self.hd
            off = y.fi * self.ctx * self.kvpb
            for r in range(B):
                q, k, v, o = BB[0] + 4 * r * big, BB[1] + 4 * r * big, BB[2] + 4 * r * big, BB[3] + 4 * r * big
                p = p0 + r
                self.L_("k_split_qg", (H * hd + 255) // 256, 256, [U(q), U(b[4]), U(b[5]), H, hd])
                self.rms(b[4], y.qn, b[4], hd, H)
                self.rms(k, y.kn, k, hd, self.n_kv)
                rb_ = max(32, self.rot // 2)
                self.L_("k_rope_neox", H, rb_, [U(b[4]), hd, self.rot, p, self.theta, U(0)])
                self.L_("k_rope_neox", self.n_kv, rb_, [U(k), hd, self.rot, p, self.theta, U(0)])
                self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(k), U(v), U(self.kc + off), U(self.vc + off), p, self.n_kv * hd, U(0), self.hd])
                self.L_("k_attn", H, 256, [U(b[4]), U(self.kc + off), U(self.vc + off), U(o), U(self.scores), p + 1, self.n_kv, hd, H // self.n_kv, 1.0 / math.sqrt(hd), self.ctx, U(0)], shmem=hd * 4)
                self.L_("k_sigmul", (H * hd + 255) // 256, 256, [U(o), U(b[5]), H * hd])
            self.mvb(y.o, BB[3], big, BB[0], big, B)
        else:
            self.mvb(y.qkv, self.XNB, ne, BB[0], big, B); self.mvb(y.gate, self.XNB, ne, BB[1], big, B)
            self.mvb(y.beta, self.XNB, ne, BB[2], big, B); self.mvb(y.alpha, self.XNB, ne, BB[2] + 256, big, B)
            sst = self.ssm + 4 * y.li * nvh * self.ssm_state * dv
            cst = self.convst + 4 * y.li * Cc * (self.ssm_conv - 1)
            for r in range(B):
                self.L_("k_conv", (Cc + 255) // 256, 256, [U(BB[0] + 4 * r * big), U(cst), U(y.conv.dev), U(b[4]), Cc, self.ssm_conv])
                self._delta(b[4], BB[1] + 4 * r * big, BB[2] + 4 * r * big, BB[2] + 4 * r * big + 256, y, sst, BB[3] + 4 * r * big)
            self.mvb(y.sout, BB[3], big, BB[0], big, B)
        for r in range(B):
            self.L_("k_add", (ne + 255) // 256, 256, [U(X + 4 * r * ne), U(BB[0] + 4 * r * big), ne])
        self._ablate(l, 1, X, B)
        # MoE over every (row, expert) pair
        self.rms(X, y.post_norm, self.XNB, ne, B)
        if y.dense:
            ff = y.fg.ne[1]
            self.mvb(y.fg, self.XNB, ne, self.EGB, ff, B); self.mvb(y.fu, self.XNB, ne, self.EUB, ff, B)
            self.L_("k_silu_mul", (B * ff + 255) // 256, 256, [U(self.EGB), U(self.EUB), U(self.EAB), B * ff])
            self.mvb(y.fd, self.EAB, ff, self.ACC, ne, B)
            self.L_("k_moe_finish", (ne + 255) // 256, 256, [U(X), U(self.ACC), U(0), 0, U(0), ne, B])
            self._ablate(l, 2, X, B)
            return
        if self.cpu and not self.all_in_vram and self._routed_ok(y):
            # experts outside VRAM: the CPU tier path, up to 8 rows at a time (the pair path below reads them over PCIe)
            for r0 in range(0, B, 8):
                self._moe(y, l, self.XNB + 4 * r0 * ne, X + 4 * r0 * ne, min(8, B - r0))
            self._ablate(l, 2, X, B)
            return
        self.mvb(y.router, self.XNB, ne, self.RB, self.n_exp, B)
        for r in range(B):
            self.L_("k_router", 1, 32, [U(self.RB + 4 * r * self.n_exp), self.n_exp, self.k_exp, U(self.EIDB + 4 * r * 16), U(self.EWB + 4 * r * 16)])
        npair = B * self.k_exp
        ff = y.ge.ne[1]
        self.L_("k_route_pairs_t", (npair + 255) // 256, 256, [U(self.EIDB), U(self.EWB), B, self.k_exp, l, self.n_exp, U(self.d_eptr), U(self.d_res),
                                                              U(self.PG), U(self.PU), U(self.PD), U(self.PTOK), U(self.PW), U(self.d_counts), U(self.d_miss)])
        self.L_(f"k_mvpp_t<{y.ge.type}>", ((ff + 7) // 8, npair), 256, [U(self.PG), U(self.PTOK), U(y.ge.rb), U(self.XNB), ne, 1, U(self.EGB), ff, ne, ff], shmem=4 * ne)
        self.L_(f"k_mvpp_t<{y.ue.type}>", ((ff + 7) // 8, npair), 256, [U(self.PU), U(self.PTOK), U(y.ue.rb), U(self.XNB), ne, 1, U(self.EUB), ff, ne, ff], shmem=4 * ne)
        self.L_("k_silu_mul", (npair * ff + 255) // 256, 256, [U(self.EGB), U(self.EUB), U(self.EAB), npair * ff])
        self.L_(f"k_mvpp_t<{y.de.type}>", ((ne + 7) // 8, npair), 256, [U(self.PD), U(self.PTOK), U(y.de.rb), U(self.EAB), ff, 0, U(self.EOB), ne, ff, ne], shmem=4 * ff)
        cu.drv.cuMemsetD32Async(cu.u64(self.ACC), 0, B * ne, self.d.stream)
        self.L_("k_pair_add_t", (ne + 255) // 256, 256, [U(self.ACC), U(self.EOB), U(self.PTOK), U(self.PW), npair, ne])
        shp = sgp = 0; shs = 0
        if y.gs:
            fs = y.gs.ne[1]; shs = 3 * fs + ne
            self.mvb(y.gs, self.XNB, ne, self.SHB, shs, B); self.mvb(y.us, self.XNB, ne, self.SHB + 4 * fs, shs, B)
            for r in range(B):
                o = self.SHB + 4 * r * shs
                self.L_("k_silu_mul", (fs + 255) // 256, 256, [U(o), U(o + 4 * fs), U(o + 8 * fs), fs])
            self.mvb(y.ds, self.SHB + 8 * fs, shs, self.SHB + 12 * fs, shs, B)
            shp = self.SHB + 12 * fs
            if y.sgate:
                self.mvb(y.sgate, self.XNB, ne, self.SGB, 1, B); sgp = self.SGB
        self.L_("k_moe_finish", (ne + 255) // 256, 256, [U(X), U(self.ACC), U(shp), shs, U(sgp), ne, B])
        self._ablate(l, 2, X, B)

    # ------------------------------------------------------------------------------------------------ verify windows (MTP)
    fw_on = os.environ.get("DUET_FAST_READ", "1") != "0"

    def _fw_set(self, ts, q, dq, ys, R):
        """Matrices with the same q8 input (n = 2048) in one launch: [(weights, output)]. False: not for these shapes."""
        if not self.fw_on or R > 4:
            return False
        s, at = FwSet(), {14: [0, 3], 12: [3, 6], 8: [6, 8]}      # first free slot of each weight type, end of its slots
        for t, Y in ts:
            a = at.get(t.type)
            if t.ne[0] != 2048 or a is None or a[0] == a[1] or t.rb != {8: 2176, 12: 1152, 14: 1680}[t.type]:
                return False
            s.W[a[0]], s.Y[a[0]], s.rows[a[0]] = int(t.dev), int(Y), t.rows; a[0] += 1
        self.L_(f"k_fw_set<{R}>", 8 * self.d.sms, 64, [s, U(q), U(dq), ys, 2048])
        return True

    def _fw_moe(self, y, l, Xn, X, R):
        """The whole expert step for R rows, every expert's weights read once. False: not for this layer."""
        ok = getattr(y, "fw_ok", None)
        if ok is None:
            ok = (self.fw_on and self.n_embd == 2048 and self.n_exp % 32 == 0 and self.n_exp <= 256 and self.k_exp <= 16 and y.router.type == 0 and self._routed_ok(y)
                  and y.ge.type == 12 and y.ge.ne[1] == 512 and y.ge.rb == 1152 and y.de.rb == {12: 288, 13: 352, 14: 420}.get(y.de.type))
            td = y.de.type
            if ok and y.gs:
                ok = y.gs.type == 12 and y.gs.ne[1] == 512 and y.gs.rb == 1152 and y.ds.rb == {12: 288, 13: 352, 14: 420}.get(y.ds.type) and (not y.sgate or (y.sgate.type == 0 and y.sgate.rows == 1))
                td = y.ds.type
            y.fw_ok = ok = bool(ok and (y.de.type, td) in knames.FW_DOWN)
            y.fw_down = f"k_fw_down<{y.de.type}, {td}, "
        if not ok or R > 4 or (self.cpu and not self.all_in_vram):
            return False
        ne, k, ff = self.n_embd, self.k_exp, 512
        kk = k + (1 if y.gs else 0)
        sh = (y.gs.dev, y.us.dev, y.ds.dev) if y.gs else (0, 0, 0)
        self.L_(f"k_fw_route<{R}>", self.n_exp + 1, 128, [U(y.router.dev), U(y.sgate.dev if y.gs and y.sgate else 0), U(Xn), ne, U(self.RB), U(self.SGB), self.n_exp, k, l,
                                                          U(self.d_eptr), U(self.d_res), U(self.d_counts), U(self.d_miss), U(sh[0]), U(sh[1]), U(sh[2]), U(self.fw_tab)])
        if not getattr(self, "_preq", False):
            self.quant(Xn, ne, R, ne, self.WQ, self.WD)
        self.L_(f"k_fw_gu<12, {R}>", 10 * self.d.sms, 64, [U(self.fw_tab), U(self.WQ), U(self.WD), U(self.EAB), ne, ff])
        self.quant(self.EAB, ff, R * kk, ff, self.EQ2, self.ED2)
        self.L_(f"{y.fw_down}{R}>", ne // 4, 128, [U(self.fw_tab), kk, U(self.EQ2), U(self.ED2), U(X), ne, ff])
        return True

    def mmn(self, t, q, dq, Y, ys, R, acc=False):
        """R activation rows (q8, row stride n) through one weight matrix: every weight byte read once."""
        if t.type not in QQ:
            # F32/F16/BF16 weights (unsloth UD files keep some small matrices unquantized): fp32 batched kernel on
            # the rows this q8 buffer was made from
            src = getattr(self, "_qsrc", {}).get(q)
            if src is None or t.type not in knames.QT or src[2] < R:
                raise RuntimeError(f"verify window: weight type {t.type} of {t.name} has no q8 kernel")
            X, _, _, xs = src
            rows = t.rows
            if not acc:
                self.mvb(t, X, xs, Y, ys, R)
                return
            need = 4 * R * rows
            if getattr(self, "_mmn_tmp_n", 0) < need:
                self._mmn_tmp = cu.malloc(need); self._mmn_tmp_n = need
            self.mvb(t, X, xs, self._mmn_tmp, rows, R)
            for j in range(R):
                self.L_("k_add", (rows + 255) // 256, 256, [U(Y + 4 * j * ys), U(self._mmn_tmp + 4 * j * rows), rows])
            return
        n, rows = t.ne[0], t.rows
        if not acc and self._fw_set([(t, Y)], q, dq, ys, R):
            return
        if self.fw_on and n == 4096 and R <= 4 and t.type in (8, 12, 13, 14) and t.rb == n // 32 * {8: 34, 12: 18, 13: 22, 14: 26.25}[t.type]:
            self.L_(f"k_fw_wide<{t.type}, {R}>", 8 * self.d.sms, 64, [U(t.dev), U(q), U(dq), U(Y), ys, n, rows, 1 if acc else 0])
            return
        G = lanes(t.type, n); Rr = 32 // G
        self.L_(f"k_mmvq_n<{t.type}, {R}>", (rows + 8 * Rr - 1) // (8 * Rr), 256, [U(t.dev), U(t.rb), U(q), U(dq), U(Y), ys, n, rows, G, 1 if acc else 0])

    def _layer_win(self, y, l, X, R, dpos, snap, rowoff=None):
        # rowoff[j] = (kv, ssm, conv) byte offsets of row j's slot from the active slot (parallel slots); None: one sequence
        if rowoff is None and self._rows_ok(y, R):
            return self._layer_rows(y, l, X, R, dpos, snap)
        ne, big, BB, b = self.n_embd, self.big, self.BB, self.b
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        self.rms(X, y.attn_norm, self.XNB, ne, R)
        self.quant(self.XNB, ne, R, ne, self.WQ, self.WD)
        if y.full:
            self.mmn(y.q, self.WQ, self.WD, BB[0], big, R); self.mmn(y.k, self.WQ, self.WD, BB[1], big, R); self.mmn(y.v, self.WQ, self.WD, BB[2], big, R)
            H, hd = self.n_head, self.hd
            off = y.fi * self.ctx * self.kvpb
            rb_ = max(32, self.rot // 2)
            for j in range(R):
                q, k, v, o = (BB[i] + 4 * j * big for i in range(4))
                dp = dpos + 4 * j
                self.L_("k_split_qg", (H * hd + 255) // 256, 256, [U(q), U(b[4]), U(b[5]), H, hd])
                self.rms(b[4], y.qn, b[4], hd, H)
                self.rms(k, y.kn, k, hd, self.n_kv)
                self.L_("k_rope_neox", H, rb_, [U(b[4]), hd, self.rot, 0, self.theta, U(dp)])
                self.L_("k_rope_neox", self.n_kv, rb_, [U(k), hd, self.rot, 0, self.theta, U(dp)])
                offj = off + (rowoff[j][0] if rowoff else 0)
                self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(k), U(v), U(self.kc + offj), U(self.vc + offj), 0, self.n_kv * hd, U(dp), self.hd])
                self.attn(b[4], offj, o, dp)
                self.L_("k_sigmul", (H * hd + 255) // 256, 256, [U(o), U(b[5]), H * hd])
            self.quant(BB[3], H * hd, R, big, self.WQ, self.WD)
            self.mmn(y.o, self.WQ, self.WD, X, ne, R, acc=True)
        else:
            self.mmn(y.qkv, self.WQ, self.WD, BB[0], big, R); self.mmn(y.gate, self.WQ, self.WD, BB[1], big, R)
            self.mmn(y.beta, self.WQ, self.WD, BB[2], big, R); self.mmn(y.alpha, self.WQ, self.WD, BB[2] + 256, big, R)
            so = 4 * y.li * nvh * self.ssm_state * dv
            co = 4 * y.li * Cc * (self.ssm_conv - 1)
            for j in range(R):
                sj, cj = (rowoff[j][1], rowoff[j][2]) if rowoff else (0, 0)
                self.L_("k_conv", (Cc + 255) // 256, 256, [U(BB[0] + 4 * j * big), U(self.convst + co + cj), U(y.conv.dev), U(b[4]), Cc, self.ssm_conv])
                self._delta(b[4], BB[1] + 4 * j * big, BB[2] + 4 * j * big, BB[2] + 4 * j * big + 256, y, self.ssm + so + sj, BB[3] + 4 * j * big)
                if snap and j < self._nsnap:
                    s_ssm, s_conv = self.sp_list[j]
                    cu.dtod(s_ssm + so, self.ssm + so + sj, 4 * nvh * self.ssm_state * dv, stream=self.d.stream)
                    cu.dtod(s_conv + co, self.convst + co + cj, 4 * Cc * (self.ssm_conv - 1), stream=self.d.stream)
            self.quant(BB[3], self.ssm_inner, R, big, self.WQ, self.WD)
            self.mmn(y.sout, self.WQ, self.WD, X, ne, R, acc=True)
        self._ablate(l, 1, X, R)
        # MoE: every (row, expert) pair, fused gate/up, fused down+combine per row
        self.rms(X, y.post_norm, self.XNB, ne, R)
        if y.dense:
            self._ffn(y, self.XNB, X, R)
            self._ablate(l, 2, X, R)
            return
        if self._routed_ok(y):
            self._moe(y, l, self.XNB, X, R)
            self._ablate(l, 2, X, R)
            return
        self.mvf(y.router, self.XNB, ne, self.RB, self.n_exp, R)
        k = self.k_exp
        for j in range(R):
            self.L_("k_router", 1, 32, [U(self.RB + 4 * j * self.n_exp), self.n_exp, k, U(self.EIDB + 64 * j), U(self.EWB + 64 * j)])
        npair = R * k
        self.L_("k_route_pairs_t", (npair + 255) // 256, 256, [U(self.EIDB), U(self.EWB), R, k, l, self.n_exp, U(self.d_eptr), U(self.d_res),
                                                              U(self.PG), U(self.PU), U(self.PD), U(self.PTOK), U(self.PW), U(self.d_counts), U(self.d_miss)])
        self.quant(self.XNB, ne, R, ne, self.WQ, self.WD)
        ff, tq, td = y.ge.ne[1], y.ge.type, y.de.type
        G = lanes(tq, ne); Rr = 32 // G
        self.L_(f"k_mmvq_gu<{tq}>", ((ff + 8 * Rr - 1) // (8 * Rr), npair), 256, [U(self.PG), U(self.PU), U(0), U(0), U(y.ge.rb), U(self.WQ), U(self.WD), ne, U(self.PTOK), U(self.EAB), ff, ne, ff, G])
        self.quant(self.EAB, ff, npair, ff, self.EQ2, self.ED2)
        G = lanes(td, ff); Rr = 32 // G
        self.L_(f"k_mmvq_down<{td}>", ((ne + 8 * Rr - 1) // (8 * Rr), R), 256, [U(self.PD), U(0), k, U(y.de.rb), U(self.EQ2), U(self.ED2), ff, U(self.PW), 0, U(X), ne, ff, ne, G])
        if y.gs:
            fs, ts, tds = y.gs.ne[1], y.gs.type, y.ds.type
            if y.sgate: self.mvf(y.sgate, self.XNB, ne, self.SGB, 1, R)
            G = lanes(ts, ne); Rr = 32 // G
            self.L_(f"k_mmvq_gu<{ts}>", ((fs + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(0), U(y.gs.dev), U(y.us.dev), U(y.gs.rb), U(self.WQ), U(self.WD), ne, U(0), U(self.SHA), fs, ne, fs, G])
            self.quant(self.SHA, fs, R, fs, self.EQ2, self.ED2)
            G = lanes(tds, fs); Rr = 32 // G
            self.L_(f"k_mmvq_down<{tds}>", ((ne + 8 * Rr - 1) // (8 * Rr), R), 256, [U(0), U(y.ds.dev), 1, U(y.ds.rb), U(self.EQ2), U(self.ED2), fs, U(self.SGB if y.sgate else 0), 1 if y.sgate else 0, U(X), ne, fs, ne, G])
        self._ablate(l, 2, X, R)

    def _mtp_pass(self, mrows):
        """MTP head over mrows (hidden, next token) pairs; its draft for the last one goes to window token 1."""
        ne, M = self.n_embd, self.d_meta
        for i in range(mrows):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * (8 + i)), U(self.MEB + 4 * i * ne), ne])
        self.rms(self.MEB, self.enorm, self.MEB, ne, mrows)
        self.rms(self.MH2, self.hnorm, self.MHB, ne, mrows)
        self.L_("k_cat2", (ne + 255) // 256, 256, [U(self.MEB), U(self.MHB), U(self.MXB), ne, mrows])
        self.quant(self.MXB, 2 * ne, mrows, 2 * ne, self.WQ, self.WD)
        self.mmn(self.eh, self.WQ, self.WD, self.MYB, ne, mrows)
        self._layer_win(self.Mh, self.n_layer, self.MYB, mrows, M + 40, False)
        self.rms(self.MYB + 4 * (mrows - 1) * ne, self.shnorm or self.out_norm, self.xn, ne)
        self.quant(self.xn, ne)
        dh = self.draft_head()
        self.mvq(dh, self.mlog)
        self.L_("k_argmax1", 128, 256, [U(self.mlog), dh.ne[1], U(self.am_v), U(self.am_i)])
        self.L_("k_argmax2d", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 4)])
        cu.dtod(M + 48, M + 4, 4, stream=self.d.stream)

    def _mtp_chain(self, s, mrows):
        """Chained MTP draft s (2..3): the MTP layer's own output hidden stands in for the model's hidden, paired
        with draft s-1 (window token s-1); its draft goes to window token s. MTP position = meta int 20+s-2."""
        ne, M = self.n_embd, self.d_meta
        last = mrows - 1 if s == 2 else 0
        self.rms(self.MYB + 4 * last * ne, self.hnorm, self.MHB, ne, 1)
        self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * (s - 1)), U(self.MEB), ne])
        self.rms(self.MEB, self.enorm, self.MEB, ne, 1)
        self.L_("k_cat2", (ne + 255) // 256, 256, [U(self.MEB), U(self.MHB), U(self.MXB), ne, 1])
        self.quant(self.MXB, 2 * ne, 1, 2 * ne, self.WQ, self.WD)
        self.mmn(self.eh, self.WQ, self.WD, self.MYB, ne, 1)
        self._layer_win(self.Mh, self.n_layer, self.MYB, 1, M + 4 * (20 + s - 2), False)
        self.rms(self.MYB, self.shnorm or self.out_norm, self.xn, ne)
        self.quant(self.xn, ne)
        dh = self.draft_head()
        self.mvq(dh, self.mlog)
        self.L_("k_argmax1", 128, 256, [U(self.mlog), dh.ne[1], U(self.am_v), U(self.am_i)])
        self.L_("k_argmax2d", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 4 * s)])

    def _cwindow(self, k, mrows, key):
        """Chained-draft window: MTP drafts 1..k (one graph), then a verify window of k+1 rows."""
        cu.htod(self.d_meta, self.h_meta, 96, stream=self.d.stream)
        self._mtp_pass(mrows)
        for s in range(2, k + 1):
            self._mtp_chain(s, mrows)
        self._lwindow(k + 1, key, upload=False, drafts_back=True)

    def mtp_pick(self):
        """Drafts per window: DUET_MTP_DRAFTS 1-3 fixed, 0 = adaptive (the draft count with the lowest measured
        seconds per emitted token, decayed so it follows the text; each count is retried now and then)."""
        if self.mtp_k_fixed:
            return self.mtp_k_fixed
        st = self.mtp_k_stats
        self._mk_step = getattr(self, "_mk_step", 0) + 1
        for k in (1, 2, 3):
            if st[k][1] < 16:
                return k
        best = min((1, 2, 3), key=lambda k: st[k][0] / st[k][1])
        if self._mk_step % 48 == 0:
            return (best % 3) + 1
        return best

    def _mk_note(self, k, sec, ntok):
        s = self.mtp_k_stats[k]
        s[0] = s[0] * 0.97 + sec
        s[1] = s[1] * 0.97 + ntok

    def chain_step(self, a, k, key, temp, top_p, min_p, out):
        """k chained MTP drafts verified in one window; keeps the longest run the model agrees with."""
        if not self._sp_rows(k):
            return 0
        t0 = time.perf_counter()
        p = self.pos
        mrows = 2 if self.pending is not None else 1
        mt = (C.c_int * 32).from_address(self.h_meta)
        mt[0] = a
        for j in range(k + 1):
            mt[4 + j] = p + j
        if mrows == 2:
            mt[8], mt[9], mt[10], mt[11] = self.pending, a, p - 2, p - 1
        else:
            mt[8], mt[10] = a, p - 1
        for s in range(2, k + 1):
            mt[20 + s - 2] = p + s - 2
        self.win_key = key
        self.attn_long = self.attn_mode(p + k)
        self._nsnap = k
        gk = ("cwin", k, mrows, key, self.attn_long)
        g = self.graphs.get(gk)
        captured = g is None
        if g is None:
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                self._cwindow(k, mrows, key); g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                self._nsnap = 1
                raise
            self.graphs[gk] = g
        self._nsnap = 1
        g.run()
        self.d.sync()
        toks = [int(mt[j]) for j in range(k + 1)]
        self.spec_tries += k            # drafts offered (accept rate = hits / tries)
        m = 0
        while True:
            b = self._finish_row(m, key, temp, top_p, min_p)
            if m < k and b == toks[m + 1]:
                m += 1
                continue
            break
        self.spec_hits += m
        kept = toks[:m + 1]
        if m < k:
            s_ssm, s_conv = self.sp_list[m]
            cu.dtod(self.ssm, s_ssm, 4 * self.ssm_n, stream=self.d.stream)
            cu.dtod(self.convst, s_conv, 4 * self.conv_n, stream=self.d.stream)
        self.hist += kept
        self.pos = p + m + 1
        self._mtp_build_kept(kept, p)       # exact MTP cache for the kept rows (chained rows used MTP hiddens)
        self.d.sync()
        if not captured:
            self._mk_note(k, time.perf_counter() - t0, m + 1)
        self.forced = b
        self.cur = ("row", m)
        self.ntok = getattr(self, "ntok", 0) + m + 1
        if self.ntok % self.adapt_every < m + 1:
            self.adapt()
        for i, t in enumerate(kept):
            out[i] = t
        return m + 1

    def _window(self, mrows, key):
        ne, V, M = self.n_embd, self.n_vocab, self.d_meta
        cu.htod(M, self.h_meta, 48, stream=self.d.stream)
        self._mtp_pass(mrows)
        self.L_("k_hist_win", 1, 32, [U(self.d_hist), U(M), U(M + 16), 2])
        for j in range(2):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XB + 4 * j * ne), ne])
        for y in self.L:
            self._layer_win(y, y.idx, self.XB, 2, M + 16, True)
        cu.dtod(self.MH2, self.XB, 8 * ne, stream=self.d.stream)
        self.rms(self.XB, self.out_norm, self.XNB, ne, 2)
        self.quant(self.XNB, ne, 2, ne, self.WQ, self.WD)
        self.mmn(self.output, self.WQ, self.WD, self.LB, V, 2)
        greedy, K, rep, win = key
        for j in range(2):
            lg = self.LB + 4 * j * V
            if rep > 1.0 and win > 0:
                self.L_("k_rep", 1, 1, [U(lg), U(self.d_hist), U(M + 16 + 4 * j), win, float(rep)])
            if greedy:
                self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 52 + 4 * j)])
            else:
                per = (V + 127) // 128
                self.L_("k_topk_blocks", 128, 256, [U(lg), V, K, U(self.cv), U(self.ci)], shmem=4 * per)
                cu.dtoh(self.h_cv + 4 * j * 128 * self.KMAXC, self.cv, 4 * 128 * K, stream=self.d.stream)
                cu.dtoh(self.h_ci + 4 * j * 128 * self.KMAXC, self.ci, 4 * 128 * K, stream=self.d.stream)
        cu.dtoh(self.h_meta + 48, M + 48, 16, stream=self.d.stream)

    def draft_head(self):
        """The draft's head reads only the first DUET_DRAFT_VOCAB rows of the output matrix (the most common
        byte-pair tokens come first): a draft outside it is simply rejected, so output never changes."""
        if getattr(self, "_dh", None) is None:
            vd = int(os.environ.get("DUET_DRAFT_VOCAB", "32768"))
            vd = self.n_vocab if vd <= 0 else min(vd, self.n_vocab)
            t = self.output
            v = gguf.Tensor(t.name + "#draft", t.type, [t.ne[0], vd], t.file, t.off)
            v.dev = t.dev
            self._dh = v
        return self._dh

    # ---------------------------------------------------------------------------- prompt lookup (copy drafts)
    LK_N, LK_MAX = 3, 3   # match the last 3 tokens; draft up to 3 tokens (window of 4 rows: the kernels' limit)

    def _lk_index(self):
        """n-gram -> latest end position in hist, built incrementally (rebuilt after a reset or rollback)."""
        h, n = self.hist, self.LK_N
        if self._lk_n > len(h):
            self._lk_idx, self._lk_n = {}, 0
        for i in range(max(n - 1, self._lk_n), len(h)):
            self._lk_idx[tuple(h[i - n + 1:i + 1])] = i
        self._lk_n = len(h)

    def lookup_drafts(self, a):
        """Tokens that followed the last earlier occurrence of (hist[-2:], a): text the reply is copying."""
        if not self.lk_on or len(self.hist) < self.LK_N + 2:
            return []
        self._lk_index()
        key = tuple(self.hist[-(self.LK_N - 1):] + [a])
        i = self._lk_idx.get(key)
        if i is None or i + 1 >= len(self.hist):
            return []
        h = self.hist
        if tuple(h[i - self.LK_N + 1:i + 1]) != key:   # stale after a rollback
            return []
        return h[i + 1:i + 1 + self.LK_MAX]

    def _sp_rows(self, n):
        """DeltaNet snapshots for n window rows (allocated on first use; False when VRAM is short)."""
        try:
            while len(self.sp_list) < n:
                self.sp_list.append((cu.malloc(4 * self.ssm_n), cu.malloc(4 * self.conv_n)))
            return True
        except cu.CudaError:
            self.lk_on = False
            self.notes.append("prompt lookup off: no VRAM for its snapshots")
            return False

    def _lwindow(self, R, key, upload=True, drafts_back=False):
        """Verify window of R rows: the sampled token then R-1 copied drafts (no MTP pass: the MTP head is
        brought up to date afterwards for the rows that were kept). Chained MTP windows reuse it with drafts
        already on the GPU (drafts_back: the drafted tokens are copied back too)."""
        ne, V, M = self.n_embd, self.n_vocab, self.d_meta
        if upload:
            cu.htod(M, self.h_meta, 48, stream=self.d.stream)
        self.L_("k_hist_win", 1, 32, [U(self.d_hist), U(M), U(M + 16), R])
        for j in range(R):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XB + 4 * j * ne), ne])
        for y in self.L:
            self._layer_win(y, y.idx, self.XB, R, M + 16, True)
        self.rms(self.XB, self.out_norm, self.XNB, ne, R)
        self.quant(self.XNB, ne, R, ne, self.WQ, self.WD)
        self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
        greedy, K, rep, win = key
        for j in range(R):
            lg = self.LB + 4 * j * V
            if rep > 1.0 and win > 0:
                self.L_("k_rep", 1, 1, [U(lg), U(self.d_hist), U(M + 16 + 4 * j), win, float(rep)])
            if greedy:
                self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 52 + 4 * j)])
            else:
                per = (V + 127) // 128
                self.L_("k_topk_blocks", 128, 256, [U(lg), V, K, U(self.cv), U(self.ci)], shmem=4 * per)
                cu.dtoh(self.h_cv + 4 * j * 128 * self.KMAXC, self.cv, 4 * 128 * K, stream=self.d.stream)
                cu.dtoh(self.h_ci + 4 * j * 128 * self.KMAXC, self.ci, 4 * 128 * K, stream=self.d.stream)
        if drafts_back:
            cu.dtoh(self.h_meta, M, 4 * R, stream=self.d.stream)
        cu.dtoh(self.h_meta + 52, M + 52, 4 * R, stream=self.d.stream)

    def lookup_step(self, a, drafts, key, temp, top_p, min_p, out):
        """Runs a lookup window; keeps the longest run of drafts the model agrees with. Returns tokens emitted."""
        R = 1 + len(drafts)
        if not self._sp_rows(R - 1):
            return 0
        self._lk_t0 = time.perf_counter()
        p = self.pos
        mt = (C.c_int * 32).from_address(self.h_meta)
        toks = [a] + list(drafts)
        for j in range(R):
            mt[j], mt[4 + j] = toks[j], p + j
        self.win_key = key
        self.attn_long = self.attn_mode(p + R - 1)
        self._nsnap = R - 1
        gk = ("lwin", R, key, self.attn_long)
        g = self.graphs.get(gk)
        captured = g is None        # a first run includes the graph capture: not a fair cost sample
        if g is None:
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                self._lwindow(R, key); g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                self._nsnap = 1
                raise
            self.graphs[gk] = g
        self._nsnap = 1
        g.run()
        self.d.sync()
        self.lk_tries += 1
        m = 0                       # drafts kept
        b = None
        while True:
            b = self._finish_row(m, key, temp, top_p, min_p)
            if m < R - 1 and b == toks[m + 1]:
                m += 1
                continue
            break
        self.lk_hits += m
        self.lk_tok += m + 1
        kept = toks[:m + 1]
        if m < R - 1:               # DeltaNet state back to just after row m
            s_ssm, s_conv = self.sp_list[m]
            cu.dtod(self.ssm, s_ssm, 4 * self.ssm_n, stream=self.d.stream)
            cu.dtod(self.convst, s_conv, 4 * self.conv_n, stream=self.d.stream)
        self.hist += kept
        self.pos = p + m + 1
        t1 = time.perf_counter()
        if self.has_mtp:            # the MTP head's cache for the kept rows (their hidden states are in XB)
            self._mtp_build_kept(kept, p)
        self.d.sync(); t2 = time.perf_counter()
        # seconds per emitted token, kept as a running average: lookup is used only while it beats MTP windows
        if not captured:
            self.lk_sum = [getattr(self, "lk_sum", [0.0, 0])[0] + (t2 - self._lk_t0), getattr(self, "lk_sum", [0.0, 0])[1] + m + 1]
        if os.environ.get("DUET_LK_PROF"):
            self.lk_prof = getattr(self, "lk_prof", [0.0, 0.0])
            self.lk_prof[0] += t1 - self._lk_t0; self.lk_prof[1] += t2 - t1
        self.lk_full = m == R - 1
        self.forced = b             # row m's token is already drawn: the next step emits it as is
        self.cur = ("row", m)
        self.ntok = getattr(self, "ntok", 0) + m + 1
        for i, t in enumerate(kept):
            out[i] = t
        return m + 1

    def _mtp_build_kept(self, kept, p0):
        """_mtp_build for window rows that were kept: pairs (hidden of row i, token i+1); MH2 = last row."""
        hp, self.hprev_ok = self.hprev_ok, self.hprev_ok
        self._mtp_build(kept, p0)

    def spec_ready(self):
        return self.has_mtp and self.spec_on and self.hprev_ok and self.pos >= 2 and self.pos + 2 < self.ctx

    def spec_step(self, temp, top_k, top_p, min_p, rep, rep_n, out):
        key = self.skey(temp, top_k, rep, rep_n)
        a = self.sample_cur(temp, top_k, top_p, min_p, rep, rep_n)
        if self.sp.ok and self.spec_ready() and self.pos + 5 < self.ctx:
            return self.sp.run(a, key, temp, top_p, min_p, out)
        self.sp.settle()
        # copied text: verify up to 3 drafts from an earlier occurrence in one pass. On a MoE model every extra
        # row reads more experts, so lookup only runs while its measured cost per token beats MTP's (a retry
        # every 64 steps keeps the comparison fresh); on a dense model it wins and stays on.
        self._lk_step = getattr(self, "_lk_step", 0) + 1
        if self.lk_on and self.pos + 4 < self.ctx:
            ls, ms = getattr(self, "lk_sum", [0.0, 0]), getattr(self, "mtp_sum", [0.0, 0])
            lc = ls[0] / ls[1] if ls[1] >= 24 else None          # seconds per token, from all timed windows
            mc = ms[0] / ms[1] if ms[1] >= 24 else None
            streak = getattr(self, "lk_full", False)              # the last lookup window kept every draft
            worth = (lc is None or mc is None or lc < mc or streak or self._lk_step % 64 == 0
                     or os.environ.get("DUET_LK_FORCE") == "1")
            drafts = self.lookup_drafts(a) if worth else []
            if drafts:
                n = self.lookup_step(a, drafts, key, temp, top_p, min_p, out)
                if n:
                    return n
        t_mtp = time.perf_counter()
        if not self.spec_ready():
            self.step_batch([a], True)
            out[0] = a
            return 1
        k = self.mtp_pick() if self.pos + 4 < self.ctx else 1
        self._mk_last = k
        if k > 1:
            n = self.chain_step(a, k, key, temp, top_p, min_p, out)
            if n:
                return n
            k = self._mk_last = 1
        p = self.pos
        mrows = 2 if self.pending is not None else 1
        mt = (C.c_int * 16).from_address(self.h_meta)
        mt[0], mt[4], mt[5] = a, p, p + 1
        if mrows == 2:
            mt[8], mt[9], mt[10], mt[11] = self.pending, a, p - 2, p - 1
        else:
            mt[8], mt[10] = a, p - 1
        self.win_key = key
        self.attn_long = self.attn_mode(p + 1)
        gk = ("win", mrows, key, self.attn_long)
        g = self.graphs.get(gk)
        if g is None:
            t_mtp = None            # this window includes the graph capture: no cost sample
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                self._window(mrows, key); g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                raise
            self.graphs[gk] = g
        g.run()
        self.d.sync()
        d = int(mt[12])
        self.spec_tries += 1
        self.hist += [a, d]
        self.pos = p + 2
        b = self._finish_row(0, key, temp, top_p, min_p)
        self.ntok = getattr(self, "ntok", 0) + 2
        if self.ntok % self.adapt_every < 2:
            self.adapt()
        if b == d:
            self.spec_hits += 1
            self.pending, self.cur = d, ("row", 1)
            out[0], out[1] = a, d
            if t_mtp:
                dt = time.perf_counter() - t_mtp
                self.mtp_sum = [getattr(self, "mtp_sum", [0.0, 0])[0] + dt, getattr(self, "mtp_sum", [0.0, 0])[1] + 2]
                self._mk_note(1, dt, 2)
            return 2
        # rejected: DeltaNet state back to just after `a` (attention entries past pos are overwritten later)
        cu.dtod(self.ssm, self.sp_ssm, 4 * self.ssm_n, stream=self.d.stream)
        cu.dtod(self.convst, self.sp_conv, 4 * self.conv_n, stream=self.d.stream)
        self.pos = p + 1
        self.hist.pop()
        self.pending, self.cur = None, ("row", 0)
        self.forced = b
        out[0] = a
        if t_mtp:
            dt = time.perf_counter() - t_mtp
            self.mtp_sum = [getattr(self, "mtp_sum", [0.0, 0])[0] + dt, getattr(self, "mtp_sum", [0.0, 0])[1] + 1]
            self._mk_note(1, dt, 1)
        return 1

    @staticmethod
    def _ema(old, new, k=0.1):
        return new if old is None else old + k * (new - old)

    def mtp_blank(self, p):
        """The MTP head's cache row for position p, when what belongs there is not known (the model's hidden state for
        it is gone): zeros, which add nothing. Left as it was, it is whatever the memory held before."""
        y = self.Mh
        if y is not None and y.full:
            a = y.fi * self.ctx * self.kvpb + p * self.kvpb
            cu.memset0(self.kc + a, self.kvpb); cu.memset0(self.vc + a, self.kvpb)

    def _mtp_build(self, toks, p0):
        """Keep the MTP head's cache in step while reading a prompt (fp32 batch path)."""
        ne = self.n_embd
        srcs, nx = [], []
        start = p0
        if self.hprev_ok:
            if self.pending is not None:
                srcs += [self.MH2, self.MH2 + 4 * ne]; nx += [self.pending, toks[0]]; start = p0 - 2
            else:
                srcs += [self.MH2]; nx += [toks[0]]; start = p0 - 1
        elif p0 > 0:
            self.mtp_blank(p0 - 1)
        for i in range(len(toks) - 1):
            srcs.append(self.XB + 4 * i * ne); nx.append(toks[i + 1])
        for c in range(0, len(srcs), self.BMAX):
            S, T_ = srcs[c:c + self.BMAX], nx[c:c + self.BMAX]
            R = len(S)
            for i, sp in enumerate(S):
                cu.dtod(self.GX + 4 * i * ne, sp, 4 * ne, stream=self.d.stream)
            arr = np.array(T_, np.int32)
            cu.htod(self.d_toks, arr.ctypes.data, 4 * R)
            for i in range(R):
                self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(self.d_toks + 4 * i), U(self.MEB + 4 * i * ne), ne])
            self.rms(self.MEB, self.enorm, self.MEB, ne, R)
            self.rms(self.GX, self.hnorm, self.MHB, ne, R)
            self.L_("k_cat2", (ne + 255) // 256, 256, [U(self.MEB), U(self.MHB), U(self.MXB), ne, R])
            self.mvb(self.eh, self.MXB, 2 * ne, self.MYB, ne, R)
            self._mtp_keys(self.MYB, R, start + c)
        B = len(toks)
        cu.dtod(self.MH2, self.XB + 4 * (B - 1) * ne, 4 * ne, stream=self.d.stream)
        self.pending = None
        self.hprev_ok = True

    # ------------------------------------------------------------------------------------------------ sampling
    def skey(self, temp, top_k, rep, rep_n):
        greedy = temp <= 0.0
        K = min(top_k, self.n_vocab) if top_k > 0 else min(256, self.n_vocab)
        K = min(K, self.KMAXC)
        return (greedy, 0 if greedy else K, float(rep) if rep > 1.0 and rep_n > 0 else 1.0, int(rep_n) if rep > 1.0 else 0)

    def sample_cur(self, temp, top_k, top_p, min_p, rep, rep_n):
        """Sample from the current logits: the last eval's, or a verify window row's (already sampled on the GPU)."""
        if self.forced is not None and self.cur[0] == "row":
            # a rejected draft's row was already sampled to check the draft: emit that very token (exact sampling)
            t, self.forced = self.forced, None
            return t
        if self.cur[0] == "row":
            key = self.skey(temp, top_k, rep, rep_n)
            if key == self.win_key:
                return self._finish_row(self.cur[1], key, temp, top_p, min_p)
            # other sampler settings: copy the row's logits and sample them like an eval's
            cu.dtod(self.logits, self.LB + 4 * self.cur[1] * self.n_vocab, 4 * self.n_vocab, stream=self.d.stream)
            self.sampled_key = None
            self.logits_ok = True
        return self.sample(temp, top_k, top_p, min_p, rep, rep_n)

    def _finish_row(self, j, key, temp, top_p, min_p):
        greedy, K = key[0], key[1]
        if greedy:
            return int((C.c_int * 32).from_address(self.h_meta)[13 + j])
        return self._finish(self.h_cv + 4 * j * 128 * self.KMAXC, self.h_ci + 4 * j * 128 * self.KMAXC, K, temp, top_p, min_p)

    def sample(self, temp, top_k, top_p, min_p, rep, rep_n):
        if not self.logits_ok:
            raise RuntimeError("no logits yet")
        key = self.skey(temp, top_k, rep, rep_n)
        greedy, K = key[0], key[1]
        if self.sampled_key != key:  # the graph ran another sampler (or none): run it now on the logits
            dp = self.d_meta + 4
            mv = (C.c_int * 2).from_address(self.h_meta)
            mv[1] = self.pos - 1
            cu.htod(self.d_meta, self.h_meta, 8, stream=self.d.stream)
            self._sample_kernels(key, dp)
            self.d.sync()
            self.sampled_key = key
        if greedy:
            return int(C.c_int.from_address(self.h_out).value)
        return self._finish(self.h_cv, self.h_ci, K, temp, top_p, min_p)

    def _finish(self, hcv, hci, K, temp, top_p, min_p, stride_k=None):
        """Picks the word: hcv, hci hold 128 lists of candidates, each sorted from the best down. Runs for every row of
        every pass, so only the few candidates that can be among the best K are looked at."""
        w = K if stride_k is None else stride_k
        v = np.ctypeslib.as_array((C.c_float * (128 * w)).from_address(hcv))
        i = np.ctypeslib.as_array((C.c_int * (128 * w)).from_address(hci))
        few = None
        if K < 128:                                    # K lists start at or above this value, so the best K do too
            top = np.partition(v[::w], 128 - K)[128 - K]
            if np.isfinite(top): few = np.flatnonzero(v >= top)
        cand = [(-a, t) for a, t in (zip(v.tolist(), i.tolist()) if few is None else zip(v[few].tolist(), i[few].tolist()))
                if t >= 0 and -math.inf < a < math.inf]
        if not cand:
            raise RuntimeError("the model's output is not a number any more (damaged state)")
        cand.sort()
        del cand[K:]
        best = cand[0][0]
        p = [math.exp((best - a) / temp) for a, _ in cand]
        whole, floor = math.fsum(p), min_p * p[0] if min_p > 0 else 0.0
        stop = top_p * whole if 0 < top_p < 1 else math.inf
        acc, run = 0.0, []
        for q in p:
            if q < floor and run: break
            acc += q; run.append(acc)
            if acc >= stop: break
        r = self.rng.uniform(0, acc)
        return cand[min(bisect.bisect_left(run, r), len(run) - 1)][1]

    # ------------------------------------------------------------------------------------------------ state
    def reset(self):
        self.pos = 0; self.hist = []; self.logits_ok = False; self.pending = None; self.hprev_ok = False; self.cur = ("logits",); self.sp.forget()
        self.forced = None; self._lk_idx, self._lk_n = {}, 0
        cu.memset0(self.ssm, 4 * self.ssm_n); cu.memset0(self.convst, 4 * self.conv_n)

    def save(self):
        self.sp.settle()
        if not self.ck_ssm:
            if not self.ck_ssm_pool:
                self.ck_ssm_pool, self.ck_conv_pool = self._f(self.nslots * self.ssm_n), self._f(self.nslots * self.conv_n)
            self.ck_ssm = self.ck_ssm_pool + 4 * self.slot * self.ssm_n
            self.ck_conv = self.ck_conv_pool + 4 * self.slot * self.conv_n
        cu.dtod(self.ck_ssm, self.ssm, 4 * self.ssm_n); cu.dtod(self.ck_conv, self.convst, 4 * self.conv_n)
        self.ck = (self.pos, list(self.hist))

    def restore(self):
        if not self.ck:
            return False
        cu.dtod(self.ssm, self.ck_ssm, 4 * self.ssm_n); cu.dtod(self.convst, self.ck_conv, 4 * self.conv_n)
        self.sp.forget(); self.pos, h = self.ck; self.hist = list(h); self.logits_ok = False; self.pending = None; self.hprev_ok = False; self.cur = ("logits",)
        return True

    def _kvrow(self):
        return self.n_kv * self.hd

    def slot_save(self, sid):
        self.sp.settle()
        per = self.pos * self.kvpb          # bytes of the used KV rows per layer (fp16 or int8 rows)
        k = np.empty(self.n_full * per, np.uint8); v = np.empty_like(k)
        for f in range(self.n_full):
            off = f * self.ctx * self.kvpb
            if per:
                cu.dtoh(k[f * per:].ctypes.data, self.kc + off, per); cu.dtoh(v[f * per:].ctypes.data, self.vc + off, per)
        s = np.empty(self.ssm_n, np.float32); c = np.empty(self.conv_n, np.float32)
        cu.dtoh(s.ctypes.data, self.ssm, 4 * self.ssm_n); cu.dtoh(c.ctypes.data, self.convst, 4 * self.conv_n)
        mh = np.empty(0, np.float32)
        if self.has_mtp and self.hprev_ok:
            mh = np.empty(2 * self.n_embd, np.float32); cu.dtoh(mh.ctypes.data, self.MH2, mh.nbytes)
        self.snaps[sid] = {"pos": self.pos, "k": k, "v": v, "ssm": s, "conv": c, "hist": list(self.hist), "mh": mh, "pending": self.pending}

    @staticmethod
    def carry_out(S):
        return {"mh": S["mh"], "pending": -1 if S["pending"] is None else S["pending"]}

    @staticmethod
    def carry_in(z):
        return {"mh": z["mh"], "pending": None if int(z["pending"]) < 0 else int(z["pending"])}

    def slot_load(self, sid):
        S = self.snaps.get(sid)
        if not S or S["pos"] > self.ctx:
            return False
        self.sp.forget()
        self.kv_need(S["pos"] + 16)
        per = S["pos"] * self.kvpb
        if S["k"].nbytes != self.n_full * per:     # saved with the other KV format: not usable
            return False
        for f in range(self.n_full):
            off = f * self.ctx * self.kvpb
            if per:
                cu.htod(self.kc + off, S["k"][f * per:].ctypes.data, per); cu.htod(self.vc + off, S["v"][f * per:].ctypes.data, per)
        cu.htod(self.ssm, S["ssm"].ctypes.data, 4 * self.ssm_n); cu.htod(self.convst, S["conv"].ctypes.data, 4 * self.conv_n)
        self.pos = S["pos"]; self.hist = list(S["hist"]); self.logits_ok = False; self.pending = None; self.hprev_ok = False; self.cur = ("logits",)
        self.forced = None
        if len(S["hist"]):                             # the repeat penalty reads the tokens from the card
            h = np.array(S["hist"], np.int32); cu.htod(self.d_hist, h.ctypes.data, h.nbytes)
        if self.has_mtp and S["mh"].size == 2 * self.n_embd:
            cu.htod(self.MH2, S["mh"].ctypes.data, S["mh"].nbytes)
            self.hprev_ok, self.pending = True, S["pending"]
        return True

    def slot_bytes(self, sid):
        S = self.snaps.get(sid)
        return 0 if not S else S["k"].nbytes * 2 + S["ssm"].nbytes + S["conv"].nbytes + 4 * len(S["hist"])

    def slot_write(self, sid, path):
        S = self.snaps.get(sid)
        if not S:
            return False
        np.savez(path, pos=S["pos"], k=S["k"], v=S["v"], ssm=S["ssm"], conv=S["conv"], hist=np.array(S["hist"], np.int32), **self.carry_out(S))
        if not str(path).endswith(".npz") and os.path.exists(str(path) + ".npz"):
            os.replace(str(path) + ".npz", path)
        return True

    def slot_read(self, sid, path):
        try:
            with np.load(path) as z:
                self.snaps[sid] = {"pos": int(z["pos"]), "k": z["k"], "v": z["v"], "ssm": z["ssm"], "conv": z["conv"], "hist": z["hist"].tolist(), **self.carry_in(z)}
            return True
        except Exception:
            return False

    def info(self):
        fr, tot = self.d.mem()
        return {"name": self.name, "arch": self.arch, "engine": "Duet Core 2 (NVRTC)", "layers": self.n_layer, "experts": self.n_exp,
                "experts_per_token": self.k_exp, "vocab": self.n_vocab, "ctx": self.ctx, "pos": self.pos,
                "window_now": self.kv_room, "window_moves": self.kv_moves,
                "ram_repairs": getattr(self, "mended", 0), "ram_unrepaired": getattr(self, "unmended", 0),
                "expert_slots": int((self.res == 1).sum()), "experts_total": int(self.TE), "all_in_vram": self.all_in_vram,
                "swapped": self.swapped, "vram_used_gb": round((tot - fr) / 2**30, 2), "vram_total_gb": round(tot / 2**30, 2),
                "cpu_threads": self.cpu.nt if self.cpu else 0, "cpu_experts": self.cpu.stats() if self.cpu else None,
                "guess": self.sp.report() if getattr(self, "sp", None) is not None and self.sp.ok else None,
                "ablated": self.abl_on, "notes": " ".join(self.notes)}


def _engine_for(paths):
    """The engine class for a model file: Qwen4 (qwen4exp: hyper-connections, PLE, QSA) has its own; the rest share Engine."""
    try:
        import hf
        if not hf.is_hf(paths[0]):
            meta = gguf.read(paths[:1])[0]
            if meta.get("general.architecture") == "qwen4exp":
                import q4
                return q4.Q4()
    except Exception:
        pass
    return Engine()


# ---------------------------------------------------------------------------------------------------- dc_* facade
class _Fn:
    """A callable that tolerates ctypes-style attribute setting (argtypes/restype) from core.py."""

    def __init__(self, f, lib=None):
        self.f, self.lib = f, lib

    def __call__(self, *a):
        E = self.lib.E if self.lib is not None else None
        if E is not None and getattr(E, "d", None) is not None:
            cu.drv.cuCtxSetCurrent(E.d.ctx)  # the host serves requests on other threads: make the context current here
        return self.f(*a)


def _val(p):
    return p._obj if hasattr(p, "_obj") else p


class Lib:
    def __init__(self):
        self.E = None
        self.err = b""

    def __getattr__(self, name):
        f = getattr(self, "_" + name, None)
        if f is None:
            raise AttributeError(name)
        fn = _Fn(f, self)
        self.__dict__[name] = fn
        return fn

    # parallel slots
    def _dc_slots(self): return self.E.nslots if self.E else 1
    def _dc_activate(self, s): return self._guard(lambda: (self.E.activate(int(s)), 0)[1])
    def _dc_slot_of(self): return self.E.slot if self.E else 0
    def _dc_multi_ok(self):
        """Batched slots need the hybrid (qwen35) layer path with q8 weights."""
        E = self.E
        return 1 if E and E.nslots > 1 and E.family != "std" and (E.pf.ok or getattr(E, "multi_ok", False)) else 0
    def _dc_multi(self, n, slots, toks, temp, top_k, top_p, min_p, rep, rep_n, out):
        E = self.E
        def go():
            sl = [int(slots[i]) for i in range(int(n))]; tk = [int(toks[i]) for i in range(int(n))]
            key = E.skey(float(temp), int(top_k), float(rep), int(rep_n))
            res = E.step_multi(sl, tk, key, float(temp), float(top_p), float(min_p))
            for i, t in enumerate(res):
                out[i] = t
            return 0
        return self._guard(go)
    def _dc_multi_mixed(self, n, slots, toks, samps, out):
        E = self.E
        def go():
            sl = [int(slots[i]) for i in range(int(n))]; tk = [int(toks[i]) for i in range(int(n))]
            res = E.step_multi_mixed(sl, tk, list(samps))
            for i, t in enumerate(res):
                out[i] = t
            return 0
        return self._guard(go)
    def _dc_multi_guess(self, slots, toks, samps):
        """Tokens for each of two or three conversations, one or more; None: use dc_multi_mixed; -1: error."""
        return self._guard(lambda: self.E.crew_guess([int(s) for s in slots], [int(t) for t in toks], samps))
    def _dc_sample_cur(self, temp, top_k, top_p, min_p, rep, rep_n):
        E = self.E
        return self._guard(lambda: E.sample_cur(float(temp), int(top_k), float(top_p), float(min_p), float(rep), int(rep_n)))

    def _guard(self, f, *a, bad=-1):
        try:
            return f(*a)
        except Exception as e:  # noqa: BLE001
            self.err = str(e).encode("utf-8", "replace")
            return bad

    def _dc_error(self): return self.err
    def _dc_load(self, paths, ctx, reserve, kmap):
        def go():
            ps = paths.decode("utf-8").split("\n")
            self.E = _engine_for(ps); self.E.load(ps, int(ctx), float(reserve), int(kmap)); return 0
        return self._guard(go)

    def _dc_eval(self, arr, n, want_logits):
        E = self.E
        toks = [int(arr[i]) for i in range(int(n))]

        def go():
            t0 = time.perf_counter()
            E.kv_need(min(E.ctx, E.pos + len(toks) + 16))
            E.sp.settle()
            if len(toks) > 1 and E.sp.ok: E.sp.seen(toks)
            E.forced = None   # new input: a token drawn for a rejected draft no longer applies
            if E.batch_on and len(toks) > 1 and E.pf.ok and os.environ.get("DUET_PREFILL", "1") != "0":
                for i in range(0, len(toks), E.pf.P):
                    E.pf.chunk(toks[i:i + E.pf.P], bool(want_logits) and i + E.pf.P >= len(toks))
            elif (E.batch_on and len(toks) > 1) or (E.has_mtp and E.spec_on):
                piece = getattr(E, "P4", 0) or E.BMAX      # Qwen4 reads prompts in its own chunks
                for i in range(0, len(toks), piece):
                    E.step_batch(toks[i:i + piece], bool(want_logits) and i + piece >= len(toks))
            else:
                for i, t in enumerate(toks):
                    E.step(t, bool(want_logits) and i == len(toks) - 1, getattr(E, "last_key", None))
            self._rest(t0)
            return E.pos
        return self._guard(go)

    def _rest(self, t0):
        E = self.E
        if E.gpu_pct >= 100:
            return
        ms = (time.perf_counter() - t0) * 1000
        time.sleep(min(ms * (100 - E.gpu_pct) / max(5, E.gpu_pct), 2000) / 1000)

    def _dc_sample(self, temp, top_k, top_p, min_p, rep, rep_n):
        E = self.E

        def go():
            t = E.sample(float(temp), int(top_k), float(top_p), float(min_p), float(rep), int(rep_n))
            K = min(int(top_k), E.KMAXC) if int(top_k) > 0 else min(256, E.KMAXC)
            E.last_key = (float(temp) <= 0, 0 if float(temp) <= 0 else K, float(rep) if float(rep) > 1 and int(rep_n) > 0 else 1.0, int(rep_n) if float(rep) > 1 else 0)
            return t
        return self._guard(go)

    def _dc_seed(self, s):
        if self.E: self.E.rng = np.random.default_rng(int(s))
    def _dc_cpu(self, threads, promote): return 0
    def _dc_pos(self): return self.E.pos if self.E else -1
    def _dc_reset(self): return self._guard(lambda: (self.E.reset(), 0)[1])
    def _dc_save(self): return self._guard(lambda: (self.E.save(), 0)[1])
    def _dc_restore(self): return 0 if self.E and self.E.restore() else 1
    def _dc_info(self): return json.dumps(self.E.info() if self.E else {}).encode()
    def _dc_dims(self, a, b):
        if not self.E: return 1
        _val(a).value = self.E.n_layer; _val(b).value = self.E.n_embd; return 0

    def _dc_capture_on(self, on):
        E = self.E
        if on and not E.cap:
            E.cap = cu.malloc(4 * E.n_layer * E.n_embd)
        E.cap_on = bool(on); return 0   # graphs stay: every graphed path checks cap_on and runs eagerly while capturing

    def _dc_capture_get(self, out):
        E = self.E
        if not E.cap: return 1
        E.d.sync()
        cu.dtoh(C.addressof(out), E.cap, 4 * E.n_layer * E.n_embd); return 0

    def _dc_logits(self, out):
        """The last eval's logits (n_vocab floats, before any sampler penalty) into out; 1 when there are none."""
        E = self.E
        if E is None or not getattr(E, "logits_ok", False): return 1
        E.d.sync()
        cu.dtoh(C.addressof(out), E.logits, 4 * E.n_vocab); return 0

    def _dc_ablate(self, dirs, weights):
        E = self.E
        if dirs is None:
            E.abl_on = False; E.graph_drop(); return 0
        n = E.n_layer * E.n_embd
        if not E.abl: E.abl = cu.malloc(4 * n)
        cu.htod(E.abl, C.addressof(dirs), 4 * n)
        E.abl_w = [float(weights[i]) for i in range(E.n_layer)]
        E.abl_on = True; E.graph_drop(); return 0

    def _dc_ablate_mode(self, m):
        self.E.abl_mode = (int(m) & 3) or 3; self.E.graph_drop()

    def _dc_slot_save(self, i): return self._guard(lambda: (self.E.slot_save(int(i)), 0)[1], bad=1)
    def _dc_slot_load(self, i): return 0 if self.E.slot_load(int(i)) else 1
    def _dc_slot_drop(self, i): self.E.snaps.pop(int(i), None)
    def _dc_slot_bytes(self, i): return self.E.slot_bytes(int(i))
    def _dc_slot_write(self, i, path): return 0 if self.E.slot_write(int(i), path.decode() if isinstance(path, bytes) else path) else 1
    def _dc_slot_read(self, i, path): return 0 if self.E.slot_read(int(i), path.decode() if isinstance(path, bytes) else path) else 1
    def _dc_has_mtp(self): return 1 if (self.E and self.E.has_mtp and self.E.spec_on) else 0
    def _dc_spec_on(self, on):
        if self.E: self.E.spec_on = bool(on) and self.E.has_mtp
    def _dc_spec_stats(self, a, b): _val(a).value = self.E.spec_tries; _val(b).value = self.E.spec_hits
    def _dc_spec(self, temp, top_k, top_p, min_p, rep, rep_n, out):
        E = self.E

        def go():
            t0 = time.perf_counter()
            E.kv_need(min(E.ctx, E.pos + 16))
            k = E.spec_step(float(temp), int(top_k), float(top_p), float(min_p), float(rep), int(rep_n), out)
            self._rest(t0)
            return k
        return self._guard(go)
    def _dc_profile(self, on, out):
        if out is not None:
            for i in range(8): out[i] = 0.0
    def _dc_zero_copy(self, on): pass
    def _dc_graphs(self, on):
        self.E.graph_on = bool(on); self.E.graph_drop()
    def _dc_gpu_limit(self, pct): self.E.gpu_pct = max(5, min(100, int(pct)))
    def _dc_batch(self, on): self.E.batch_on = bool(on)
    def _dc_free(self):
        if self.E: self.E._mv_end(wait=True)
        self.E = None
