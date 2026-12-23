"""Qwen4-Exp (GGUF arch qwen4exp) on Duet Core 2.

Reference: transformers models/qwen4_exp/modeling_qwen4_exp.py and the official config (Qwen/Qwen4-35B-A3B).
Hidden state: hc = 4 streams of n_embd. Every layer: [PLE on its layer] -> attention GatedResidual (stream norm,
low-rank mix, inject) around a Gated DeltaNet or QSA attention block -> MoE GatedResidual. Final: a mixer (no inject)
then the head (no output norm). QSA equals full causal attention while the context holds at most `indexer.top_k`
(2048) tokens of complete groups; this build runs full attention (the indexer selection beyond that comes later).
DeltaNet output gate: sigmoid (config output_gate_type), not silu as in Qwen3.5/3.6: getting that wrong is what made
every earlier Qwen4 attempt print garbage.
Guessing: the MTP layer drafts up to three tokens, one pass checks them (spec_step). The n-gram table stays in RAM.
"""
from __future__ import annotations

import ctypes
import os
import threading
import time

import numpy as np

import cu
import gguf
import knames
from dcore import Engine, Layer, HERE, U, QQ

MASK64 = (1 << 64) - 1


class _Range(ctypes.Structure):
    _fields_ = [("at", ctypes.c_void_p), ("n", ctypes.c_size_t)]


def _prefetch(arr, pages):
    """Ask the OS to read these 4 KB pages of a mapped file now, all in one go. Only a hint: errors do not matter."""
    base = arr.__array_interface__["data"][0]
    try:
        if os.name == "nt":
            r = (_Range * len(pages))()
            v = np.frombuffer(r, np.uint64).reshape(-1, 2)
            v[:, 0], v[:, 1] = ((base + (pages << 12)) & ~4095).astype(np.uint64), 4096
            k = ctypes.windll.kernel32
            k.GetCurrentProcess.restype = ctypes.c_void_p
            k.PrefetchVirtualMemory(ctypes.c_void_p(k.GetCurrentProcess()), ctypes.c_size_t(len(pages)), r, ctypes.c_ulong(0))
        else:
            c = ctypes.CDLL(None)
            for p in pages.tolist():
                c.madvise(ctypes.c_void_p((base + (p << 12)) & ~4095), ctypes.c_size_t(8192), 3)     # MADV_WILLNEED
    except Exception:
        pass


def _ram_free():
    """Bytes of RAM a program can still use without anything being pushed out (0: not known)."""
    try:
        if os.name == "nt":
            r = (ctypes.c_ulonglong * 8)(); r[0] = 64
            return int(r[2]) if ctypes.windll.kernel32.GlobalMemoryStatusEx(r) else 0
        with open("/proc/meminfo") as f:
            return next(int(x.split()[1]) << 10 for x in f if x.startswith("MemAvailable"))
    except Exception:
        return 0


def _s64(v):
    v &= MASK64
    return v - (1 << 64) if v >> 63 else v


class Q4(Engine):
    RW = 8   # rows the multi-row path handles at once
    GMAX = 3 # guesses a pass
    def load(self, paths, ctx, reserve_gb, kmap):
        self.d = d = cu.Device()
        self.kv8 = os.environ.get("DUET_KV8", "1") != "0"
        self.m = cu.Module(d, (HERE / "kernels.cu").read_text(encoding="utf-8"), knames.NAMES + (knames.LONG if self.kv8 else []), tag="core", opts=["-DDUET_KV8=1"] if self.kv8 else [])
        self.fn = self.m.fn
        import direct as _direct
        self.direct = _direct.Direct(cu) if _direct.available() else None
        self._dl_layer = None
        self.meta, self.T, self.files = gguf.read(paths)
        M, A = self.meta, "qwen4exp."
        self.arch, self.name, self.family = M["general.architecture"], M.get("general.name", "qwen4exp"), "q4"
        num = lambda k, dflt=0: M.get(A + k, dflt)
        self.ctx, self.kmap = ctx, kmap
        self.gate_sigmoid = os.environ.get("DUET_Q4_GATE", "sigmoid") == "sigmoid"
        self.hc_fused = os.environ.get("DUET_Q4_HC_FUSED", "1") != "0"
        self.n_embd = int(num("embedding_length"))
        self.n_layer = int(num("block_count")) - int(num("nextn_predict_layers", 0))
        self.n_head, self.n_kv = int(num("attention.head_count")), int(num("attention.head_count_kv"))
        self.hd, self.rot = int(num("attention.key_length", 256)), int(num("rope.dimension_count", 64))
        self.theta, self.eps = float(num("rope.freq_base", 1e7)), float(num("attention.layer_norm_rms_epsilon", 1e-6))
        self.n_exp, self.k_exp = int(num("expert_count")), int(num("expert_used_count"))
        self.ssm_conv, self.ssm_state = int(num("ssm.conv_kernel", 4)), int(num("ssm.state_size", 128))
        self.ssm_groups, self.ssm_dtrank, self.ssm_inner = int(num("ssm.group_count", 16)), int(num("ssm.time_step_rank", 32)), int(num("ssm.inner_size", 4096))
        self.full_every = int(num("full_attention_interval", 4))
        self.hc, self.lowrank = int(num("hyper_connection.count", 4)), int(num("hyper_connection.low_rank", 256))
        rec = num("attention.recurrent_layers")
        T = self.T
        g = lambda n, req=True: T.get(n) if (n in T or not req) else (_ for _ in ()).throw(RuntimeError("missing tensor " + n))
        self.tok_embd, self.output = g("token_embd.weight"), g("output.weight")
        self.out_norm = None
        self.n_vocab = self.output.ne[1]
        self.out_hc_norm, self.out_hc_down, self.out_hc_up = g("output_hc_norm.weight"), g("output_hc_down.weight"), g("output_hc_up.weight")

        def hc_pair(p, kind):
            """(norm, down+inject rows, up): merged in newer GGUFs, separate (down | inject) in older ones."""
            if (p + f"hc_{kind}_down_inject.weight") in T:
                return (g(p + f"hc_{kind}_norm.weight"), g(p + f"hc_{kind}_down_inject.weight"), g(p + f"hc_{kind}_up.weight"))
            raise RuntimeError("this Qwen4 GGUF stores hc down/inject separately; re-convert with a current converter")

        self.L, self.n_full, self.n_lin = [], 0, 0

        def mk(l, full):
            p = f"blk.{l}."
            y = Layer(); y.idx = l; y.kind = "q4"; y.dense = False; y.bq = y.bk = y.bv = None
            y.full = full
            y.hca, y.hcf = hc_pair(p, "attn"), hc_pair(p, "ffn")
            if y.full:
                y.fi = self.n_full; self.n_full += 1
                y.q, y.k, y.v, y.o = g(p + "attn_q.weight"), g(p + "attn_k.weight"), g(p + "attn_v.weight"), g(p + "attn_output.weight")
                y.qn, y.kn = g(p + "attn_q_norm.weight"), g(p + "attn_k_norm.weight")
            else:
                y.li = self.n_lin; self.n_lin += 1
                y.qkv = g(p + "attn_qkv_gate.weight")        # rows: qkv (2*kdim + vdim) | z (vdim)
                y.ba = g(p + "ssm_beta_alpha.weight")         # rows: beta (v heads) | alpha (v heads)
                y.gate, y.beta, y.alpha = y.qkv, y.ba, y.ba
                y.conv, y.a, y.dt, y.snorm, y.sout = g(p + "ssm_conv1d.weight"), g(p + "ssm_a"), g(p + "ssm_dt.bias"), g(p + "ssm_norm.weight"), g(p + "ssm_out.weight")
            y.router = g(p + "ffn_gate_inp.weight")
            y.ge, y.ue, y.de = g(p + "ffn_gate_exps.weight"), g(p + "ffn_up_exps.weight"), g(p + "ffn_down_exps.weight")
            y.gs, y.us, y.ds = g(p + "ffn_gate_shexp.weight", False), g(p + "ffn_up_shexp.weight", False), g(p + "ffn_down_shexp.weight", False)
            y.sgate = g(p + "ffn_gate_inp_shexp.weight", False)
            y.fg = y.fu = y.fd = None
            y.gsz, y.usz, y.dsz = y.ge.bytes // self.n_exp, y.ue.bytes // self.n_exp, y.de.bytes // self.n_exp
            y.ple = None
            if (p + "ple_key.weight") in T:   # the converter files PLE under its zero-based block (HF ple_layer_ids - 1)
                y.ple = dict(key=g(p + "ple_key.weight"), value=g(p + "ple_value.weight"), nk=g(p + "ple_norm_key.weight"),
                             nq=g(p + "ple_norm_query.weight"), nc=g(p + "ple_norm_conv.weight"), conv=g(p + "ple_conv1d.weight"))
            return y

        for l in range(self.n_layer):
            self.L.append(mk(l, not rec[l]))
        # MTP head (blk.<n_layer>.nextn): [enorm(embed) ; hnorm(stream)] -> eh_proj per stream -> one full Qwen4 layer ->
        # head mixer (hc_head_*) -> the shared output matrix. The HF code drops these weights; the layout above is the
        # one the tensors describe, and the measured draft acceptance confirms it.
        self.has_mtp, self.Mh = False, None
        pm = f"blk.{self.n_layer}."
        if int(num("nextn_predict_layers", 0)) > 0 and (pm + "nextn.eh_proj.weight") in T and os.environ.get("DUET_SPEC", "1") != "0":
            self.Mh = mk(self.n_layer, True)
            self.eh, self.enorm, self.hnorm = g(pm + "nextn.eh_proj.weight"), g(pm + "nextn.enorm.weight"), g(pm + "nextn.hnorm.weight")
            self.mhead = (g(pm + "nextn.hc_head_norm.weight"), g(pm + "nextn.hc_head_down.weight"), g(pm + "nextn.hc_head_up.weight"))
            self.shnorm = None
            self.has_mtp = True
            self.notes.append("mtp")
        self.ple_table = g("per_layer_token_embd.weight", False)
        self.ple_mult = [int(v) for v in num("ple.layer_multipliers", [])]
        self.ple_off = [int(v) for v in num("ple.head_offsets", [])]
        self.ple_sizes = [int(v) for v in num("ple.head_vocab_sizes", [])]
        self.ple_ngram, self.ple_hpn = int(num("ple.ngram_size", 3)), int(num("ple.heads_per_ngram", 8))
        self.ple_eos, self.ple_hd = int(num("ple.eos_token_id", 0)), int(num("embedding_length_per_layer_input", 128))
        self.ple_K, self.ple_D = int(num("ple.conv_kernel", 4)), self.ple_ngram
        # dense weights to VRAM as stored (norms already carry +1; ssm_a is -exp(A_log); ssm_norm is raw)
        up = self._upload
        for t in (self.output, self.out_hc_norm, self.out_hc_down, self.out_hc_up): up(t)
        if self.has_mtp:
            for t in (self.eh, self.enorm, self.hnorm) + self.mhead: up(t)
        for y in self.L + ([self.Mh] if self.Mh else []):
            for t in y.hca + y.hcf: up(t)
            if y.full:
                for t in (y.q, y.k, y.v, y.o, y.qn, y.kn): up(t)
            else:
                for t in (y.qkv, y.ba, y.conv, y.a, y.dt, y.snorm, y.sout): up(t)
            for t in (y.router, y.gs, y.us, y.ds, y.sgate): up(t)
            if y.ple:
                for k in ("key", "value", "nk", "nq", "nc"): up(y.ple[k])
                cw = np.frombuffer(y.ple["conv"].raw(), np.float16).astype(np.float32)
                y.ple["convf"] = cu.malloc(4 * cw.size); cu.htod(y.ple["convf"], cw.ctypes.data, 4 * cw.size)
        self._buffers()
        Hn = self.hc * self.n_embd
        f = self._f
        self.H, self.Hn, self.HD, self.HU, self.Y = f(Hn), f(Hn), f(512), f(Hn), f(self.n_embd)
        self.MIX = self.xn   # the mixer writes the block input straight into xn (no copy per block)
        self.PE, self.PK, self.PV, self.PKn, self.PQn, self.PG, self.PGn = f(2048), f(Hn), f(self.n_embd), f(Hn), f(Hn), f(Hn), f(Hn)
        self.ple_L = (self.ple_K - 1) * self.ple_D
        S = self.nslots
        self.ple_n = self.ple_L * Hn
        self.ple_pool, self.ple_ck_pool = f(S * self.ple_n), f(S * self.ple_n)
        self.ple_st = self.ple_pool
        self.ple_hist = []
        if self.ple_table is not None:
            self.ple_rb = self.ple_table.rb
            self.h_plerows = cu.host_alloc(16 * self.ple_rb + 64)
            self.d_plerows = cu.malloc(16 * self.ple_rb + 64)
            seq = np.arange(16, dtype=np.int32)
            self.d_pleseq = cu.malloc(64); cu.htod(self.d_pleseq, seq.ctypes.data, 64)
            self.ple_raw = self.ple_table.raw()
            self.ple_warm = False
            if os.environ.get("DUET_PLE_WARM", "1") != "0":
                threading.Thread(target=self._ple_warmup, daemon=True).start()
        # multi-row path (MTP verify windows, draft head): up to RW rows of streams, block inputs and outputs
        RW = self.RW
        self.HR, self.HnR, self.HDR = f(RW * Hn), f(RW * Hn), f(RW * 512)
        self.XR, self.YR = f(RW * self.n_embd), f(RW * self.n_embd)
        self.mh2q_pool = f(S * 4 * Hn)                          # per slot: streams after the last layer of the rows a pass kept
        cu.memset0(self.mh2q_pool, 4 * S * 4 * Hn)
        self.MH2q = self.mh2q_pool
        self.MEq, self.EEq = f(RW * self.n_embd), f(self.hc * self.n_embd)
        self.MXq = f(RW * self.hc * 2 * self.n_embd)            # [enorm(embed) ; hnorm(stream)] per (row, stream)
        self.sp_ple = f(self.GMAX * self.ple_L * Hn)            # n-gram state after each checked row but the last
        self.hG, self.dG = cu.host_alloc(256), cu.malloc(256); cu.memset0(self.dG, 256)      # one pass's numbers, places as in spec.py
        self.mG = (ctypes.c_int * 64).from_address(self.hG)
        self.g_right, self.g_sec, self.g_step = [0.8, 0.7, 0.65], {}, 0
        if self.ple_table is not None:
            self.h_plerowsR = cu.host_alloc(RW * 16 * self.ple_rb + 64)
            self.d_plerowsR = cu.malloc(RW * 16 * self.ple_rb + 64)
        self.PREVq = f(RW * Hn)                                 # MTP inputs while reading a prompt: streams of the token before each row
        # prompt chunks (_chunk_q4): P4 tokens a pass
        self.P4 = min(self.pf.P, max(64, int(os.environ.get("DUET_Q4_CHUNK", "1024") or 1024))) if self.pf_ready else 0
        if self.P4:
            P = self.P4
            self.HB0 = f((P + 1) * Hn); self.HB = self.HB0 + 4 * Hn      # row -1: the token before the chunk (for the MTP head)
            self.HNB, self.HDB, self.YB, self.MIXB = f(P * Hn), f(P * 512), f(P * self.n_embd), f(P * self.n_embd)
            self.MG = max(1, self.pf.P // self.hc)                       # MTP rows at a time (hc streams each share pf.Q)
            self.MXB = f(min(P, self.MG) * self.hc * 2 * self.n_embd)
            if self.ple_table is not None:
                self.h_pleB, self.d_pleB = cu.host_alloc(P * 16 * self.ple_rb + 64), cu.malloc(P * 16 * self.ple_rb + 64)
                seq = np.arange(16 * P, dtype=np.int32)
                self.d_seqB = cu.malloc(4 * 16 * P); cu.htod(self.d_seqB, seq.ctypes.data, 4 * 16 * P)
                self.PEB, self.PVB = f(P * 2048), f(P * self.n_embd)
                self.PKB, self.PGB, self.PNB = f(P * Hn), f(P * Hn), f(P * Hn)
        self.h_rmeta, self.d_rmeta = cu.host_alloc(128), cu.malloc(128)   # rows: tokens 0-7, positions 8-15, MTP positions 16-23
        self.notes.append(f"qwen4exp hc={self.hc} (sigmoid DeltaNet gate)")
        self._finish_load(reserve_gb)

    SLOT_FIELDS = Engine.SLOT_FIELDS + ("ple_hist", "_ple_ck")
    multi_ok = True

    def activate(self, s):
        super().activate(s)
        s = int(s)
        HS = self.hc * self.n_embd
        self.ple_st = self.ple_pool + 4 * s * self.ple_n
        self.ple_ck_buf = self.ple_ck_pool + 4 * s * self.ple_n
        self.MH2q = self.mh2q_pool + 4 * s * 4 * HS
        if self.slot_state[s] is None or "ple_hist" not in (self.slot_state[s] or {}):
            if getattr(self, "ple_pool", 0):
                cu.memset0(self.ple_st, 4 * self.ple_n)
            self.ple_hist, self._ple_ck = [], None

    def _buffers(self):
        super()._buffers()
        self.pf_ready = self.pf.ok      # its buffers and kernels serve _chunk_q4
        self.zero = self._f(max(self.n_embd, 8192))
        self.pf.ok = False      # prompt reading: token by token through the graphed step for now
        self.lk_on = False      # lookup windows run the qwen3.5 layer path

    def reset(self):
        super().reset()
        if getattr(self, "ple_st", 0):
            cu.memset0(self.ple_st, 4 * self.ple_L * self.hc * self.n_embd)
        self.ple_hist = []

    def save(self):
        r = super().save()
        self._ple_ck = (list(self.ple_hist), None)
        if getattr(self, "ple_st", 0):
            if not getattr(self, "ple_ck_buf", 0):
                self.ple_ck_buf = self.ple_ck_pool
            cu.dtod(self.ple_ck_buf, self.ple_st, 4 * self.ple_n, stream=self.d.stream)
        return r

    def restore(self):
        r = super().restore()
        if r and getattr(self, "_ple_ck", None) is not None:
            self.ple_hist = list(self._ple_ck[0])
            if getattr(self, "ple_ck_buf", 0):
                cu.dtod(self.ple_st, self.ple_ck_buf, 4 * self.ple_L * self.hc * self.n_embd, stream=self.d.stream)
        return r

    # ---------------------------------------------------------------------------------------- PLE ids (host)
    def ple_ids(self):
        """16 table rows for the newest token of ple_hist: 2-gram and 3-gram hashes (EOS starts a new segment)."""
        h = self.ple_hist
        cur = len(h) - 1
        last_eos = -1
        for i in range(cur - 1, -1, -1):
            if h[i] == self.ple_eos:
                last_eos = i
                break
        seg = last_eos + 1
        shifted = [h[cur - s] if (cur - s >= 0 and cur - seg >= s) else self.ple_eos for s in range(self.ple_ngram)]
        ids = []
        for ng in range(2, self.ple_ngram + 1):
            mixed = _s64(shifted[0] * self.ple_mult[0])
            for pos in range(1, ng):
                mixed = _s64(mixed ^ _s64(shifted[pos] * self.ple_mult[pos]))
            start = (ng - 2) * self.ple_hpn
            for hh in range(self.ple_hpn):
                ids.append(mixed % self.ple_sizes[start + hh] + self.ple_off[start + hh])
        return ids

    # ---------------------------------------------------------------------------------------- hyper-connections
    def hc_begin(self, w, H=None, Hn=None, HD=None, MIX=None):
        """Norm the streams, low-rank mix -> MIX (the block input); inject logits stay at HD[lowrank:+hc].
        Buffers default to the one-token ones; the multi-row path passes one row's."""
        n, hc, L_ = self.n_embd, self.hc, self.L_
        H, Hn, HD, MIX = H or self.H, Hn or self.Hn, HD or self.HD, MIX or self.MIX
        norm, dinj, upm = w
        L_("k_rms_g", hc, 256, [U(H), U(norm.dev), U(Hn), n, self.eps])
        if self.hc_fused:
            rows = dinj.rows
            L_(f"k_hc_down<{dinj.type}>", (rows + 7) // 8, 256, [U(dinj.dev), U(dinj.rb), U(Hn), U(HD), dinj.ne[0], rows, self.lowrank, float(hc)])
            L_(f"k_hc_upmix<{upm.type}>", (n + 7) // 8, 256, [U(upm.dev), U(upm.rb), U(HD), U(Hn), U(MIX), n, hc, self.lowrank], shmem=4 * self.lowrank)
            return
        self.mm(dinj, Hn, HD)
        L_("k_silu_div", 1, 256, [U(HD), self.lowrank, float(hc)])
        self.mm(upm, HD, self.HU)
        L_("k_hc_mix", (n + 255) // 256, 256, [U(self.HU), U(Hn), U(MIX), n, hc])

    def hc_end(self, y_out, H=None, HD=None):
        n = self.n_embd
        self.L_("k_hc_inject", (n + 255) // 256, 256, [U(H or self.H), U(y_out), U((HD or self.HD) + 4 * self.lowrank), n, self.hc])

    # Launch fusion: a block's output is injected into the streams together with the next block's norm
    # (k_hc_inject_rms), and the mixer writes the q8 copy the next matmuls read (k_hc_upmix_rq).
    _pend = None

    def _begin(self, w, R, H, Hn, HD, MIX, q=None, dq=None):
        n, hc, L_ = self.n_embd, self.hc, self.L_
        HS = hc * n
        norm, dinj, upm = w
        if self._pend is not None:
            Y = self._pend
            self._pend = None
            L_("k_hc_inject_rms", (hc, R), 256, [U(H), HS, U(Y), U(HD + 4 * self.lowrank), 512, U(norm.dev), U(Hn), n, hc, self.eps])
        else:
            L_("k_rms_gr", (hc, R), 256, [U(H), U(norm.dev), U(Hn), n, self.eps, hc])
        rows = dinj.rows
        rm = R >= 6 and os.environ.get("DUET_Q4_RM", "0") == "1"
        if rm and dinj.ne[0] % 2048 == 0 and dinj.rb % 8 == 0:   # several rows: one read of the weights for all
            L_(f"k_hc_down_rm<{dinj.type}>", rows, 256, [U(dinj.dev), U(dinj.rb), U(Hn), HS, U(HD), 512, dinj.ne[0], rows, self.lowrank, float(hc), R])
        elif dinj.ne[0] % 2048 == 0 and dinj.rb % 8 == 0:   # long rows: split over the 8 warps of a block
            L_(f"k_hc_down_r2<{dinj.type}>", (rows, R), 256, [U(dinj.dev), U(dinj.rb), U(Hn), HS, U(HD), 512, dinj.ne[0], rows, self.lowrank, float(hc)])
        else:
            L_(f"k_hc_down_r<{dinj.type}>", ((rows + 7) // 8, R), 256, [U(dinj.dev), U(dinj.rb), U(Hn), HS, U(HD), 512, dinj.ne[0], rows, self.lowrank, float(hc)])
        if q and rm:
            L_(f"k_hc_upmix_rqm<{upm.type}>", n // 32, 1024, [U(upm.dev), U(upm.rb), U(HD), 512, U(Hn), HS, U(MIX), U(q), U(dq), n, hc, self.lowrank, R],
               shmem=4 * R * (self.lowrank + 32))
        elif q:
            L_(f"k_hc_upmix_rq<{upm.type}>", (n // 32, R), 1024, [U(upm.dev), U(upm.rb), U(HD), 512, U(Hn), HS, U(MIX), U(q), U(dq), n, hc, self.lowrank], shmem=4 * (self.lowrank + 32))
        else:
            L_(f"k_hc_upmix_r<{upm.type}>", ((n + 7) // 8, R), 256, [U(upm.dev), U(upm.rb), U(HD), 512, U(Hn), HS, U(MIX), n, hc, self.lowrank], shmem=4 * self.lowrank)

    def _end(self, Y, R, H, HD):
        self._flush()
        self._pend = Y
        self._pend_args = (R, H, HD)

    def _flush(self):
        if self._pend is not None:
            R, H, HD = self._pend_args
            Y, self._pend = self._pend, None
            n = self.n_embd
            self.L_("k_hc_inject_r", ((n + 255) // 256, R), 256, [U(H), self.hc * n, U(Y), U(HD + 4 * self.lowrank), 512, n, self.hc])

    def ple(self, y, rows=None, H=None, st=None):
        """Per-layer embedding for one token: its 16 hashed rows (rows: device copy), state = the dilated conv ring."""
        P, n, hc, L_ = y.ple, self.n_embd, self.hc, self.L_
        H = H or self.H
        L_("k_ple_gather", 16, 128, [U(rows or self.d_plerows), U(self.ple_rb), U(self.d_pleseq), U(self.PE), 16, self.ple_hd])
        self.mv(P["key"], self.PE, self.PK)
        self.mv(P["value"], self.PE, self.PV)
        L_("k_rms_g", hc, 256, [U(self.PK), U(P["nk"].dev), U(self.PKn), n, self.eps])
        L_("k_rms_g", hc, 256, [U(H), U(P["nq"].dev), U(self.PQn), n, self.eps])
        L_("k_ple_gate", hc, 256, [U(self.PKn), U(self.PQn), U(self.PV), U(self.PG), n])
        L_("k_rms_g", hc, 256, [U(self.PG), U(P["nc"].dev), U(self.PGn), n, self.eps])
        C = hc * n
        L_("k_ple_conv", (C + 255) // 256, 256, [U(self.PGn), U(self.PG), U(st or self.ple_st), U(P["convf"]), U(H), C, self.ple_K, self.ple_D])

    # ---------------------------------------------------------------------------------------- one token
    def _token(self, want_logits, sample_key):
        n = self.n_embd
        dp = self.d_meta + 4
        cu.htod(self.d_meta, self.h_meta, 48, stream=self.d.stream)
        if self.ple_table is not None:
            cu.htod(self.d_plerows, self.h_plerows, 16 * self.ple_rb, stream=self.d.stream)
        if self.has_mtp:
            # keep the MTP head's cache in step: pair (streams of the previous token, this token) at position pos-1
            self._mtp_q4(1, head=False, upload=False)
        self.L_("k_hist_put", 1, 32, [U(self.d_hist), U(self.d_meta)])
        self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(self.d_meta), U(self.x), n])
        self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.H), U(self.x), n, self.hc])
        H, Hn, HD = self.H, self.Hn, self.HD
        for y in self.L:
            if y.ple:
                self._flush()
                self.ple(y)
            self._begin(y.hca, 1, H, Hn, HD, self.MIX, self.XQ, self.XD)
            if y.full:
                self._attn_q4(y, dp)
            else:
                self._gdn_q4(y)
            self._ablate(y.idx, 1, self.Y, 1)
            self._end(self.Y, 1, H, HD)
            self._begin(y.hcf, 1, H, Hn, HD, self.MIX, self.WQ, self.WD)
            cu.ck(cu.drv.cuMemsetD32Async(cu.u64(self.x), 0, n, self.d.stream), "memset")
            self._preq = True
            self._moe_one(y, y.idx)          # x = moe(xn) (x was zeroed; the MoE adds into it)
            self._preq = False
            self._ablate(y.idx, 2, self.x, 1)
            self._end(self.x, 1, H, HD)
            if self.cap_on and self.cap:
                self._flush()
                self.L_("k_hc_mean", (n + 255) // 256, 256, [U(self.H), U(self.cap + 4 * y.idx * n), n, self.hc])
        if want_logits:
            self._begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), 1, H, Hn, HD, self.MIX, self.XQ, self.XD)
        self._flush()
        if self.has_mtp:
            cu.dtod(self.MH2q, self.H, 4 * self.hc * n, stream=self.d.stream)
        if want_logits:
            self.mm(self.output, self.MIX, self.logits, quantized=self.output.type in QQ)
            self._sample_kernels(sample_key, dp)

    def _q8(self, x, ts):
        """Quantize x once when every weight in ts takes q8 activations; True = mm may skip its own quantization."""
        from dcore import QQ
        if all(t.type in QQ for t in ts):
            self.quant(x, ts[0].ne[0])
            return True
        return False

    def _attn_q4(self, y, dp):
        """QSA layer in its full-attention form: gated q, q/k norm, partial RoPE, int8/fp16 KV like the other models."""
        b, H, hd = self.b, self.n_head, self.hd
        q8 = all(t.type in QQ for t in (y.q, y.k, y.v))   # the mixer already wrote xn's q8 copy
        self.mm(y.q, self.xn, b[1], quantized=q8); self.mm(y.k, self.xn, b[2], quantized=q8); self.mm(y.v, self.xn, b[3], quantized=q8)
        self.L_("k_qk_prep", H + self.n_kv, hd, [U(b[1]), U(b[2]), U(b[4]), U(b[5]), U(y.qn.dev), U(y.kn.dev), H, hd, self.rot, self.theta, U(dp), self.eps])
        off = y.fi * self.ctx * self.kvpb
        self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(b[2]), U(b[3]), U(self.kc + off), U(self.vc + off), 0, self.n_kv * hd, U(dp), hd])
        self.attn(b[4], off, b[6], dp)
        self.L_("k_sigmul", (H * hd + 255) // 256, 256, [U(b[6]), U(b[5]), H * hd])
        self.mm(y.o, b[6], self.Y)

    def _gdn_q4(self, y):
        """Gated DeltaNet: qkv|z in one projection, beta|alpha in one projection, sigmoid output gate."""
        b = self.b
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        q8 = all(t.type in QQ for t in (y.qkv, y.ba))
        self.mm(y.qkv, self.xn, b[1], quantized=q8)
        self.mm(y.ba, self.xn, b[3], quantized=q8)
        self.L_("k_conv", (Cc + 255) // 256, 256, [U(b[1]), U(self.convst + 4 * y.li * Cc * (self.ssm_conv - 1)), U(y.conv.dev), U(b[4]), Cc, self.ssm_conv])
        self._delta(b[4], b[1] + 4 * Cc, b[3], b[3] + 4 * nvh, y, self.ssm + 4 * y.li * nvh * self.ssm_state * dv, b[5])
        self.mm(y.sout, b[5], self.Y)

    def _ple_warmup(self):
        """Read the n-gram table (11 GB) once in the background, so that its rows come from RAM: 16 rows from the drive
        cost 5 ms a token. Only where 8 GB stay free beside it; the OS may take the memory back at any time."""
        t = self.ple_table
        if _ram_free() < t.bytes + (8 << 30):
            return
        try:
            buf = bytearray(8 << 20)
            with open(t.file.path, "rb", buffering=0) as f:
                f.seek(t.off); left = t.bytes
                while left > 0:
                    n = f.readinto(buf)
                    if not n:
                        return
                    left -= n
                    time.sleep(0.002)      # the drive and the memory are for others, too
            self.ple_warm = True
        except OSError:
            pass

    def _ple_rows(self, host, slot):
        """Copy the newest ple_hist token's 16 hashed table rows into pinned host memory at row group `slot`."""
        rb = self.ple_rb
        buf = np.frombuffer((ctypes.c_ubyte * (16 * rb)).from_address(host + slot * 16 * rb), np.uint8)
        ids = list(self.ple_ids())
        if not self.ple_warm:                      # ask for all of them at once, instead of one wait after the other
            v = np.asarray(ids, np.int64) * rb
            _prefetch(self.ple_raw, np.unique(np.concatenate([v >> 12, (v + rb - 1) >> 12])))
        for i, v in enumerate(ids):
            buf[i * rb:(i + 1) * rb] = self.ple_raw[v * rb:(v + 1) * rb]

    def step(self, tok, want_logits, sample_key=None):
        if self.has_mtp and self.pending is not None and self.hprev_ok:
            self._mtp_catchup()
        if self.ple_table is not None:
            self.ple_hist.append(int(tok))
            self._ple_rows(self.h_plerows, 0)
        mt = (ctypes.c_int * 16).from_address(self.h_meta)
        mt[8], mt[10] = int(tok), max(self.pos - 1, 0)       # the MTP pair for this token (position pos-1)
        super().step(tok, want_logits, sample_key)
        self.hprev_ok = self.has_mtp
        self.pending = None

    def step_batch(self, toks, want_logits):
        """Prompt reading: up to RW tokens per pass through the multi-row path (single tokens: the graphed step)."""
        toks = [int(t) for t in toks]
        i = 0
        if self.P4 and len(toks) >= 32 and os.environ.get("DUET_Q4_FAST", "1") != "0":
            while len(toks) - i >= 32:
                c = toks[i:i + self.P4]
                self._chunk_q4(c, bool(want_logits) and i + len(c) >= len(toks))
                i += len(c)
        while i < len(toks):
            c = toks[i:i + self.RW]
            last = i + len(c) >= len(toks)
            if len(c) >= 2 and self.pos + len(c) <= self.ctx and os.environ.get("DUET_Q4_ROWS", "1") != "0":
                self._rows_step(c, bool(want_logits) and last)
            else:
                for j, t in enumerate(c):
                    self.step(t, bool(want_logits) and last and j == len(c) - 1, None)
            i += len(c)
        self.sampled_key = None
        self.cur = ("logits",)

    # ---------------------------------------------------------------------------------------- prompt chunks
    def _view(self, t, r0, rows):
        """Rows [r0, r0+rows) of a weight that holds two projections."""
        vs = self.__dict__.setdefault("_views", {})
        v = vs.get((t.name, r0))
        if v is None:
            v = vs[(t.name, r0)] = gguf.Tensor(f"{t.name}#{r0}", t.type, [t.ne[0], rows], t.file, t.off + r0 * t.rb)
            v.dev = t.dev + r0 * t.rb
        return v

    def _ple_ids_many(self, toks):
        """ple_ids for every new token at once: int64 [B, 16]. ple_hist already ends with toks."""
        B, G = len(toks), self.ple_ngram
        k = min(len(self.ple_hist), B + G)                  # the hashes look back G-1 tokens, to the last EOS at most
        h = np.array(self.ple_hist[-k:], np.int64)
        idx = np.arange(k)
        last = np.maximum.accumulate(np.where(h == self.ple_eos, idx, -1))
        seg = np.concatenate([[0], last[:-1] + 1]) if k > 1 else np.zeros(1, np.int64)   # start of the segment each token is in
        i = idx[-B:]
        sh = [np.where((i - s >= 0) & (i - seg[i] >= s), h[np.maximum(i - s, 0)], self.ple_eos) for s in range(G)]
        out = np.empty((B, (G - 1) * self.ple_hpn), np.int64)
        with np.errstate(over="ignore"):
            for ng in range(2, G + 1):
                m = sh[0] * np.int64(_s64(self.ple_mult[0]))
                for p in range(1, ng):
                    m = m ^ (sh[p] * np.int64(_s64(self.ple_mult[p])))
                a = (ng - 2) * self.ple_hpn
                for hh in range(self.ple_hpn):
                    out[:, a + hh] = m % self.ple_sizes[a + hh] + self.ple_off[a + hh]
        return out

    def _ple_fetch(self, ids):
        """The table rows for all ids into pinned memory. The table is 11 GB on the drive: the OS is asked for every
        page at once, instead of waiting for them one after the other."""
        rb, flat = self.ple_rb, ids.reshape(-1)
        _prefetch(self.ple_raw, np.unique(np.concatenate([(flat * rb) >> 12, (flat * rb + rb - 1) >> 12])))
        dst = np.frombuffer((ctypes.c_ubyte * (len(flat) * rb)).from_address(self.h_pleB), np.uint8).reshape(-1, rb)
        np.take(self.ple_raw.reshape(-1, rb), flat, axis=0, out=dst, mode="clip")
        cu.htod(self.d_pleB, self.h_pleB, len(flat) * rb, stream=self.d.stream)

    def _ple_chunk(self, y, B):
        """ple() for B rows: everything in one launch each except the gate and the conv, which run row by row."""
        P, n, hc, L_, HS = y.ple, self.n_embd, self.hc, self.L_, self.hc * self.n_embd
        L_("k_ple_gather", 16 * B, 128, [U(self.d_pleB), U(self.ple_rb), U(self.d_seqB), U(self.PEB), 16 * B, self.ple_hd])
        for t, out, w in ((P["key"], self.PKB, HS), (P["value"], self.PVB, n)):
            for j in range(0, B, 16):                    # k_mvb takes up to 16 rows a launch
                self.mvb(t, self.PEB + 4 * j * t.ne[0], t.ne[0], out + 4 * j * w, w, min(16, B - j))
        L_("k_rms_gr", (hc, B), 256, [U(self.PKB), U(P["nk"].dev), U(self.PKB), n, self.eps, hc])
        L_("k_rms_gr", (hc, B), 256, [U(self.HB), U(P["nq"].dev), U(self.PNB), n, self.eps, hc])
        for j in range(B):
            o = 4 * j * HS
            L_("k_ple_gate", hc, 256, [U(self.PKB + o), U(self.PNB + o), U(self.PVB + 4 * j * n), U(self.PGB + o), n])
        L_("k_rms_gr", (hc, B), 256, [U(self.PGB), U(P["nc"].dev), U(self.PNB), n, self.eps, hc])
        for j in range(B):
            o = 4 * j * HS
            L_("k_ple_conv", (HS + 255) // 256, 256, [U(self.PNB + o), U(self.PGB + o), U(self.ple_st), U(P["convf"]), U(self.HB + o), HS, self.ple_K, self.ple_D])

    def _kv_chunk(self, y, B, p0):
        """Keys and values of B normed rows (pf.KB, pf.VB) into the cache from position p0."""
        pf, hd, nkv = self.pf, self.hd, self.n_kv
        self.rms(pf.KB, y.kn, pf.KB, hd, B * nkv)
        self.L_("k_rope_rows", (nkv, B), max(32, self.rot // 2), [U(pf.KB), hd, self.rot, p0, self.theta, nkv])
        off = y.fi * self.ctx * self.kvpb + p0 * self.kvpb
        self.L_("k_store_kv", (B * nkv * hd + 255) // 256, 256, [U(pf.KB), U(pf.VB), U(self.kc + off), U(self.vc + off), 0, B * nkv * hd, U(0), hd])

    def _chunk_q4(self, toks, want_logits):
        """Prompt reading, up to P4 tokens a pass: the streams of all rows go through a layer together, dense weights
        are read once per 32 rows, experts once per group, DeltaNet and attention in one kernel each."""
        e, pf, B, n, hc, L_ = self, self.pf, len(toks), self.n_embd, self.hc, self.L_
        HS, H, hd, nkv, p0 = hc * n, self.n_head, self.hd, self.n_kv, self.pos
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        if self.has_mtp and self.pending is not None and self.hprev_ok:
            self._mtp_catchup()
        arr = np.array(toks, np.int32)
        cu.htod(pf.TOK, arr.ctypes.data, 4 * B)
        cu.htod(self.d_hist + 4 * p0, arr.ctypes.data, 4 * B)
        if self.ple_table is not None:
            self.ple_hist.extend(toks)
            self._ple_fetch(self._ple_ids_many(toks))
        for j in range(B):
            L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(pf.TOK + 4 * j), U(self.YB + 4 * j * n), n])
            L_("k_hc_fill", (n + 255) // 256, 256, [U(self.HB + 4 * j * HS), U(self.YB + 4 * j * n), n, hc])
        for y in self.L:
            if y.ple:
                self._flush()
                self._ple_chunk(y, B)
            self._begin(y.hca, B, self.HB, self.HNB, self.HDB, pf.XN)
            pf.q8(pf.XN, n, B)
            if y.full:
                pf.mmt(y.q, pf.QG, y.q.rows, B); pf.mmt(y.k, pf.KB, nkv * hd, B); pf.mmt(y.v, pf.VB, nkv * hd, B)
                L_("k_split_qg", (B * H * hd + 255) // 256, 256, [U(pf.QG), U(pf.QB), U(pf.GB), B * H, hd])
                self.rms(pf.QB, y.qn, pf.QB, hd, B * H)
                L_("k_rope_rows", (H, B), max(32, self.rot // 2), [U(pf.QB), hd, self.rot, p0, self.theta, H])
                self._kv_chunk(y, B, p0)
                pf.attn(y.fi * self.ctx * self.kvpb, B, p0)
                L_("k_sigmul", (B * H * hd + 255) // 256, 256, [U(pf.AO), U(pf.GB), B * H * hd])
                pf.q8(pf.AO, H * hd, B)
                pf.mmt(y.o, self.YB, n, B)
            else:
                pf.mmt(self._view(y.qkv, 0, Cc), pf.QKV, Cc, B)
                pf.mmt(self._view(y.qkv, Cc, self.ssm_inner), pf.Z, self.ssm_inner, B)
                pf.mmt(y.ba, pf.BA, 2 * nvh, B)
                so, co = 4 * y.li * nvh * self.ssm_state * dv, 4 * y.li * Cc * (self.ssm_conv - 1)
                L_("k_conv_seq", (Cc + 255) // 256, 256, [U(pf.QKV), Cc, U(self.convst + co), U(y.conv.dev), U(pf.CV), Cc, self.ssm_conv, B])
                L_("k_delta_seq<128>", (nvh, (dv + 63) // 64), 256, [U(pf.CV), Cc, U(pf.BA), U(pf.BA + 4 * nvh), 2 * nvh, U(y.a.dev), U(y.dt.dev),
                                                                   U(self.ssm + so), U(pf.OR), nvh, self.ssm_groups, dv, self.kmap, B])
                L_("k_gnorm_sig" if self.gate_sigmoid else "k_gnorm", B * nvh, max(32, (dv + 31) // 32 * 32), [U(pf.OR), U(pf.Z), U(y.snorm.dev), U(pf.DO), dv, self.eps])
                pf.q8(pf.DO, self.ssm_inner, B)
                pf.mmt(y.sout, self.YB, n, B)
            self._ablate(y.idx, 1, self.YB, B)
            self._end(self.YB, B, self.HB, self.HDB)
            self._begin(y.hcf, B, self.HB, self.HNB, self.HDB, self.MIXB)
            cu.ck(cu.drv.cuMemsetD32Async(cu.u64(self.YB), 0, B * n, self.d.stream), "memset")
            pf.moe(y, y.idx, self.YB, B, XN=self.MIXB)
            self._ablate(y.idx, 2, self.YB, B)
            self._end(self.YB, B, self.HB, self.HDB)
            if self.cap_on and self.cap:
                self._flush()
                L_("k_hc_mean", (n + 255) // 256, 256, [U(self.HB + 4 * (B - 1) * HS), U(self.cap + 4 * y.idx * n), n, hc])
        self._flush()
        last = self.HB + 4 * (B - 1) * HS
        if want_logits:
            self.hc_begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), H=last, Hn=self.HnR, HD=self.HDR, MIX=self.xn)
            self.mm(self.output, self.xn, self.logits)
        if self.has_mtp:
            self._mtp_chunk(B, p0)
            cu.dtod(self.MH2q, last, 4 * HS, stream=self.d.stream)
        self.d.sync()
        self.pos += B
        self.hist.extend(toks)
        self.logits_ok = bool(want_logits)
        self.hprev_ok, self.pending = self.has_mtp, None
        self.sampled_key, self.cur = None, ("logits",)
        self.ntok = getattr(self, "ntok", 0) + B
        self._since = getattr(self, "_since", 0) + B
        if self._since >= 1024:
            self._since = 0
            self.adapt()

    def _mtp_chunk(self, B, p0):
        """The MTP head's keys and values for the pairs (streams of token i-1, token i) at positions i-1: all a later
        draft reads of them. Nothing else of the head runs while a prompt is read."""
        pf, y, n, hc, L_, HS = self.pf, self.Mh, self.n_embd, self.hc, self.L_, self.hc * self.n_embd
        nkv, hd = self.n_kv, self.hd
        cu.dtod(self.HB0, self.MH2q, 4 * HS, stream=self.d.stream)
        a = 0 if p0 > 0 and self.hprev_ok else 1          # no token before the first one
        if a and p0 > 0: self.mtp_blank(p0 - 1)
        while a < B:
            m = min(self.MG, B - a)
            src, Hm = self.HB0 + 4 * a * HS, self.HNB      # row a-1 .. a+m-2 of the chunk
            for j in range(m):
                L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(pf.TOK + 4 * (a + j)), U(self.YB + 4 * j * n), n])
            self.rms(self.YB, self.enorm, self.YB, n, m)
            for j in range(m):
                L_("k_hc_fill", (n + 255) // 256, 256, [U(self.MIXH(j)), U(self.YB + 4 * j * n), n, hc])
            L_("k_rms_gr", (hc, m), 256, [U(src), U(self.hnorm.dev), U(Hm), n, self.eps, hc])
            L_("k_cat2", (n + 255) // 256, 256, [U(self.MIXH(0)), U(Hm), U(self.MXB), n, m * hc])
            pf.q8(self.MXB, 2 * n, m * hc)
            pf.mmt(self.eh, self.MXB, n, m * hc)          # row j, stream s -> MXB[(j*hc + s) * n]
            self._begin(y.hca, m, self.MXB, Hm, self.HDB, pf.XN)
            pf.q8(pf.XN, n, m)
            pf.mmt(y.k, pf.KB, nkv * hd, m); pf.mmt(y.v, pf.VB, nkv * hd, m)
            self._kv_chunk(y, m, p0 + a - 1)
            a += m

    def MIXH(self, j):
        """Scratch for the embedding copied to every stream (the DeltaNet part of the shared arena is free here)."""
        return self.pf.arena + 4 * j * self.hc * self.n_embd

    def _rows_step(self, toks, want_logits):
        R = len(toks)
        if self.has_mtp and self.pending is not None and self.hprev_ok:
            self._mtp_catchup()
        mt = (ctypes.c_int * 32).from_address(self.h_rmeta)
        for j, t in enumerate(toks):
            mt[j], mt[8 + j], mt[16 + j] = t, self.pos + j, max(self.pos + j - 1, 0)
            if self.ple_table is not None:
                self.ple_hist.append(t); self._ple_rows(self.h_plerowsR, j)
        self.attn_long = self.attn_mode(self.pos + R - 1)
        if self.cap_on:                     # capture runs eagerly: the cached graphs do not write the capture buffer
            self._rows_q4(R, want_logits); self.d.sync()
        else:
            self._graph(("q4rows", R, want_logits, self.attn_long), lambda: self._rows_q4(R, want_logits))
        self.pos += R
        self.hist.extend(toks)
        self.logits_ok = bool(want_logits)
        self.hprev_ok = self.has_mtp
        self.pending = None
        self.ntok = getattr(self, "ntok", 0) + R
        if self.ntok % self.adapt_every < R:
            self.adapt()

    def _rows_q4(self, R, want_logits):
        n, hc, D = self.n_embd, self.hc, self.d_rmeta
        HS = hc * n
        cu.htod(D, self.h_rmeta, 128, stream=self.d.stream)
        if self.ple_table is not None:
            cu.htod(self.d_plerowsR, self.h_plerowsR, R * 16 * self.ple_rb, stream=self.d.stream)
        for j in range(R):
            self.L_("k_hist_at", 1, 1, [U(self.d_hist), U(D + 4 * j), U(D + 32 + 4 * j)])
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(D + 4 * j), U(self.XR + 4 * j * n), n])
        for j in range(R):
            self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.HR + 4 * j * HS), U(self.XR + 4 * j * n), n, hc])
        for y in self.L:
            self._layer_rows(y, y.idx, R, D + 32, False)
            if self.cap_on and self.cap:    # capture: the last row's residual (mean of the streams) after this layer
                self._flush()
                self.L_("k_hc_mean", (n + 255) // 256, 256, [U(self.HR + 4 * (R - 1) * HS), U(self.cap + 4 * y.idx * n), n, hc])
        self._flush()
        if want_logits:
            last = self.HR + 4 * (R - 1) * HS
            self.hc_begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), H=last, Hn=self.HnR, HD=self.HDR, MIX=self.xn)
            self.mm(self.output, self.xn, self.logits)
        if self.has_mtp:
            # MTP cache for every row: pair (streams of the token before, this token) at position-1, two rows at a time
            cu.dtod(self.PREVq, self.MH2q, 4 * HS, stream=self.d.stream)
            if R > 1:
                cu.dtod(self.PREVq + 4 * HS, self.HR, 4 * (R - 1) * HS, stream=self.d.stream)
            cu.dtod(self.MH2q, self.HR + 4 * (R - 1) * HS, 4 * HS, stream=self.d.stream)
            for g in range(0, R, 2):
                m = min(2, R - g)
                self._mtp_q4(m, head=False, upload=False, src=self.PREVq + 4 * g * HS, tokp=D + 4 * g, posp=D + 64 + 4 * g)

    # ---------------------------------------------------------------------------------------- several rows at once
    def _row(self, buf, j, width):
        return buf + 4 * j * width

    def _hc_begin_rows(self, w, R, H, Hn, HD, MIX):
        """hc_begin for R rows in 3 launches (rows: streams at H + r*hc*n, block inputs at MIX + r*n, HD stride 512)."""
        n, hc, L_ = self.n_embd, self.hc, self.L_
        HS = hc * n
        norm, dinj, upm = w
        L_("k_rms_gr", (hc, R), 256, [U(H), U(norm.dev), U(Hn), n, self.eps, hc])
        rows = dinj.rows
        L_(f"k_hc_down_r<{dinj.type}>", ((rows + 7) // 8, R), 256, [U(dinj.dev), U(dinj.rb), U(Hn), HS, U(HD), 512, dinj.ne[0], rows, self.lowrank, float(hc)])
        L_(f"k_hc_upmix_r<{upm.type}>", ((n + 7) // 8, R), 256, [U(upm.dev), U(upm.rb), U(HD), 512, U(Hn), HS, U(MIX), n, hc, self.lowrank], shmem=4 * self.lowrank)

    def _hc_end_rows(self, R, Y, H, HD):
        n = self.n_embd
        self.L_("k_hc_inject_r", ((n + 255) // 256, R), 256, [U(H), self.hc * n, U(Y), U(HD + 4 * self.lowrank), 512, n, self.hc])

    def _slotbase(self, s):
        """Absolute state addresses of slot s: (k cache, v cache, DeltaNet state, conv state, PLE state)."""
        return (self.kc_pool + s * self.kv_stride, self.vc_pool + s * self.kv_stride, self.ssm_pool + 4 * s * self.ssm_n,
                self.conv_pool + 4 * s * self.conv_n, self.ple_pool + 4 * s * self.ple_n)

    def _layer_rows(self, y, l, R, dpos, snap, slots=None, sl=0, groups=None):
        """One Qwen4 layer for R rows (positions at dpos, ints): hyper-connections per row, weights read once for all
        rows (q8 multi-row matmuls, the MoE pair path), DeltaNet and attention row by row."""
        n, HS = self.n_embd, self.hc * self.n_embd
        Hj = lambda j: self.HR + 4 * j * HS
        Nj = lambda j: self.HnR + 4 * j * HS
        Dj = lambda j: self.HDR + 4 * j * 512
        Xj = lambda j: self.XR + 4 * j * n
        Yj = lambda j: self.YR + 4 * j * n
        if y.ple:
            self._flush()
            for j in range(R):
                self.ple(y, rows=self.d_plerowsR + j * 16 * self.ple_rb, H=Hj(j), st=self._slotbase(slots[j])[4] if slots else None)
                if groups and any(r <= j < r + z * w and w > 1 and not (j - r) % w for r, z, w in groups):      # after the first row of a guessing conversation
                    cu.dtod(self.sp_ple + 4 * (j // 2) * self.ple_n, self._slotbase(slots[j])[4], 4 * self.ple_n, stream=self.d.stream)
                if snap and j < R - 1:
                    cu.dtod(self.sp_ple + 4 * j * self.ple_n, self.ple_st, 4 * self.ple_L * HS, stream=self.d.stream)
        self._begin(y.hca, R, self.HR, self.HnR, self.HDR, self.XR, self.WQ, self.WD)
        if y.full:
            self._attn_rows(y, R, dpos, slots, sl, groups)
        else:
            self._gdn_rows(y, R, snap, slots, sl, groups)
        self._ablate(l, 1, self.YR, R)
        self._end(self.YR, R, self.HR, self.HDR)
        self._begin(y.hcf, R, self.HR, self.HnR, self.HDR, self.XR, self.WQ, self.WD)
        cu.ck(cu.drv.cuMemsetD32Async(cu.u64(self.YR), 0, R * n, self.d.stream), "memset")
        if R >= 3 and not (self.cpu and not self.all_in_vram) and os.environ.get("DUET_Q4_GRP", "0") == "1":
            self.pf.moe(y, l, self.YR, R, XN=self.XR)   # rows grouped by expert: each expert read once for every row
        else:
            self._preq = True
            self._moe(y, l, self.XR, self.YR, R)
            self._preq = False
        self._ablate(l, 2, self.YR, R)
        self._end(self.YR, R, self.HR, self.HDR)

    FAST = os.environ.get("DUET_Q4_FAST", "1") != "0"

    def _attn_rows(self, y, R, dpos, slots=None, sl=0, groups=None):
        n, b, BB, big, H, hd = self.n_embd, self.b, self.BB, self.big, self.n_head, self.hd
        if self.FAST and (sl or not slots) and self._rows_ok(y, R):
            nkv = self.n_kv; gq, off, L_ = H // nkv, y.fi * self.ctx * self.kvpb, self.L_
            kc, vc = (self.kc_pool, self.vc_pool) if sl else (self.kc, self.vc)
            if not self._fw_set([(y.q, BB[0]), (y.k, BB[1]), (y.v, BB[2])], self.WQ, self.WD, big, R):
                for i, t in enumerate((y.q, y.k, y.v)): self.mmn(t, self.WQ, self.WD, BB[i], big, R)
            L_("k_win_qkv", (H + nkv, R), 256, [U(BB[0]), U(BB[1]), U(BB[2]), big, U(y.qn.dev), U(y.kn.dev), U(self.RQ), U(self.RG), U(kc + off), U(vc + off),
                                                H, nkv, hd, self.rot, self.theta, U(dpos), self.eps, U(sl), U(self.kv_stride if sl else 0)])
            ch, ns = self.attn_shape()
            for r0, z, w in (groups or [(0, R, 1)]) if sl else ():
                self._attn_crew(off, dpos, sl, r0, z, w)
            for j in range(0, 0 if sl else R, 2):
                nr = min(2, R - j)
                L_(self.attn_kernel(gq, ch, nr), (nkv, ns), 256, [U(self.RQ + 4 * j * H * hd), U(self.kc + off), U(self.vc + off), U(self.rows_po), U(self.rows_ml), nkv, ns, 1.0 / hd ** 0.5, U(dpos + 4 * j)] + self.attn_own())
                L_(self.attn_kernel(), (H, nr), hd, [U(self.rows_po), U(self.rows_ml), U(self.RG + 4 * j * H * hd), ns, gq, H, hd, U(dpos + 4 * j), ch, nr, U(self.WQ + j * H * hd), U(self.WD + 4 * j * (H * hd // 32))])
            self.mmn(y.o, self.WQ, self.WD, self.YR, n, R)
            return
        self.mmn(y.q, self.WQ, self.WD, BB[0], big, R); self.mmn(y.k, self.WQ, self.WD, BB[1], big, R); self.mmn(y.v, self.WQ, self.WD, BB[2], big, R)
        off = y.fi * self.ctx * self.kvpb
        rb_ = max(32, self.rot // 2)
        for j in range(R):
            q, k, v, o = (BB[i] + 4 * j * big for i in range(4))
            dp = dpos + 4 * j
            self.L_("k_qk_prep", H + self.n_kv, hd, [U(q), U(k), U(b[4]), U(b[5]), U(y.qn.dev), U(y.kn.dev), H, hd, self.rot, self.theta, U(dp), self.eps])
            kc, vc = (self._slotbase(slots[j])[:2]) if slots else (self.kc, self.vc)
            self.L_("k_store_kv", (self.n_kv * hd + 255) // 256, 256, [U(k), U(v), U(kc + off), U(vc + off), 0, self.n_kv * hd, U(dp), hd])
            if slots:
                ka, va = self.kc, self.vc
                self.kc, self.vc = kc, vc          # attn() reads the active cache pointers
                self.attn(b[4], off, o, dp)
                self.kc, self.vc = ka, va
            else:
                self.attn(b[4], off, o, dp)
            self.L_("k_sigmul", (H * hd + 255) // 256, 256, [U(o), U(b[5]), H * hd])
        self.quant(BB[3], H * hd, R, big, self.WQ, self.WD)
        self.mmn(y.o, self.WQ, self.WD, self.YR, n, R)

    def _gdn_rows(self, y, R, snap, slots=None, sl=0, groups=None):
        n, b, BB, big = self.n_embd, self.b, self.BB, self.big
        nvh, dv, Cc = self.ssm_dtrank, self.dv, self.C
        if self.FAST and (sl or not slots) and self._rows_ok(y, R):
            if not self._fw_set([(y.qkv, BB[0]), (y.ba, self.RBA)], self.WQ, self.WD, big, R):
                self.mmn(y.qkv, self.WQ, self.WD, BB[0], big, R); self.mmn(y.ba, self.WQ, self.WD, self.RBA, big, R)
            so, co = 4 * y.li * nvh * self.ssm_state * dv, 4 * y.li * Cc * (self.ssm_conv - 1)
            for r, z, w in groups or [(0, R, 1) if sl else (0, 1, R)]:       # z conversations, w rows each
                sp = [(s + so, c + co) for s, c in (self.sp_list[:2] if sl and w > 1 else self.sp_list[: min(w - 1, self._nsnap)] if snap else [])]
                sp += [(0, 0)] * (3 - len(sp))
                ssm, conv, own = (self.ssm_pool, self.conv_pool, sl + 4 * r) if sl else (self.ssm, self.convst, 0)
                self.L_("k_conv_win", ((Cc + 255) // 256, 1, z), 256, [U(BB[0] + 4 * r * big), big, U(conv + co), U(y.conv.dev), U(self.RCV + 4 * r * Cc), Cc, self.ssm_conv, w] + [U(c) for _, c in sp]
                        + [U(0), U(own), U(self.conv_n if sl else 0)])
                self.L_("k_delta_win<128>", (nvh, (dv + 63) // 64, z), 256, [U(self.RCV + 4 * r * Cc), Cc, U(self.RBA + 4 * r * big), U(self.RBA + 4 * nvh + 4 * r * big), big, U(y.a.dev), U(y.dt.dev), U(ssm + so),
                        U(self.ROR + 4 * r * nvh * dv), nvh, self.ssm_groups, dv, self.kmap, w] + [U(s) for s, _ in sp] + [U(0), U(own), U(self.ssm_n if sl else 0)])
            self.L_("k_gnorm_q8", (nvh, R), dv, [U(self.ROR), U(BB[0] + 4 * Cc), big, U(y.snorm.dev), nvh, dv, self.eps, 1 if self.gate_sigmoid else 0, U(self.WQ), U(self.WD)])
            self.mmn(y.sout, self.WQ, self.WD, self.YR, n, R)
            return
        self.mmn(y.qkv, self.WQ, self.WD, BB[0], big, R)      # per row: qkv (Cc) | z (inner)
        self.mmn(y.ba, self.WQ, self.WD, BB[2], big, R)       # per row: beta | alpha
        so = 4 * y.li * nvh * self.ssm_state * dv
        co = 4 * y.li * Cc * (self.ssm_conv - 1)
        for j in range(R):
            r0, r2, r3 = BB[0] + 4 * j * big, BB[2] + 4 * j * big, BB[3] + 4 * j * big
            ssm, conv = (self._slotbase(slots[j])[2:4]) if slots else (self.ssm, self.convst)
            self.L_("k_conv", (Cc + 255) // 256, 256, [U(r0), U(conv + co), U(y.conv.dev), U(b[4]), Cc, self.ssm_conv])
            self._delta(b[4], r0 + 4 * Cc, r2, r2 + 4 * nvh, y, ssm + so, r3)
            if snap and j < self._nsnap:
                s_ssm, s_conv = self.sp_list[j]
                cu.dtod(s_ssm + so, self.ssm + so, 4 * nvh * self.ssm_state * dv, stream=self.d.stream)
                cu.dtod(s_conv + co, self.convst + co, 4 * Cc * (self.ssm_conv - 1), stream=self.d.stream)
        self.quant(BB[3], self.ssm_inner, R, big, self.WQ, self.WD)
        self.mmn(y.sout, self.WQ, self.WD, self.YR, n, R)

    # ---------------------------------------------------------------------------------------- MTP draft head
    def _mtp_q4(self, mrows, head=True, upload=True, src=None, tokp=None, posp=None, best=0, slots=None, sl=0, heads=()):
        """MTP head over mrows pairs (streams of token i at MH2q row i, token i+1 at meta[8+i], position meta[10+i]).
        head: draft the next token from the last pair into meta[1] (and meta[12] for the host), or only into best."""
        n, M, hc = self.n_embd, self.d_meta, self.hc
        HS = hc * n
        src, tokp, posp = src or self.MH2q, tokp or (M + 32), posp or (M + 40)
        if upload:
            cu.htod(M, self.h_meta, 48, stream=self.d.stream)
        for i in range(mrows):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(tokp + 4 * i), U(self.MEq + 4 * i * n), n])
        self.rms(self.MEq, self.enorm, self.MEq, n, mrows)
        for i in range(mrows):
            self.L_("k_rms_g", hc, 256, [U(src + 4 * i * HS), U(self.hnorm.dev), U(self.HnR + 4 * i * HS), n, self.eps])
            self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.EEq), U(self.MEq + 4 * i * n), n, hc])
            self.L_("k_cat2", (n + 255) // 256, 256, [U(self.EEq), U(self.HnR + 4 * i * HS), U(self.MXq + 8 * i * HS), n, hc])
        for i in range(0, mrows, 2):                                     # row i, stream s -> HR[(i*hc + s) * n]
            rows = min(2, mrows - i) * hc
            self.quant(self.MXq + 8 * i * HS, 2 * n, rows, 2 * n, self.WQ, self.WD)
            self.mmn(self.eh, self.WQ, self.WD, self.HR + 4 * i * HS, n, rows)
        self._layer_rows(self.Mh, self.n_layer, mrows, posp, False, slots, sl)
        self._flush()
        for r, to in heads:
            self._guess_head(self.HR + 4 * r * HS, to)
        if head:
            last = self.HR + 4 * (mrows - 1) * HS
            self.hc_begin(self.mhead, H=last, Hn=self.HnR, HD=self.HDR, MIX=self.xn)
            self.quant(self.xn, n)
            dh = self.draft_head()
            self.mvq(dh, self.mlog)
            self.L_("k_argmax1", 128, 256, [U(self.mlog), dh.ne[1], U(self.am_v), U(self.am_i)])
            self.L_("k_argmax2d", 1, 32, [U(self.am_v), U(self.am_i), 128, U(best or (M + 4))])
            if best: return
            cu.dtod(M + 48, M + 4, 4, stream=self.d.stream)
            cu.dtoh(self.h_meta + 48, M + 48, 4, stream=self.d.stream)

    def _guess_head(self, H, to):
        """The draft layer's best next token for the streams at H."""
        self.hc_begin(self.mhead, H=H, Hn=self.HnR, HD=self.HDR, MIX=self.xn)
        self.quant(self.xn, self.n_embd)
        dh = self.draft_head()
        self.mvq(dh, self.mlog)
        self.L_("k_argmax1", 128, 256, [U(self.mlog), dh.ne[1], U(self.am_v), U(self.am_i)])
        self.L_("k_argmax2d", 1, 32, [U(self.am_v), U(self.am_i), 128, U(to)])

    def _pairs(self, toks):
        """The draft layer's next pairs (token, position) into the numbers of this pass: they end just before self.pos."""
        for i, t in enumerate(toks): self.mG[24 + i], self.mG[32 + i] = int(t), self.pos - len(toks) + i

    def _mtp_catchup(self):
        """After a pass whose guesses were kept, the draft layer's cache lacks those tokens: add them."""
        n, HS = len(self.pending), self.hc * self.n_embd
        for i, t in enumerate(self.pending): self.mG[24 + i], self.mG[32 + i] = int(t), self.pos - n - 1 + i
        cu.htod(self.dG, self.hG, 160, stream=self.d.stream)
        self._mtp_q4(n, head=False, upload=False, tokp=self.dG + 96, posp=self.dG + 128)
        cu.dtod(self.MH2q, self.MH2q + 4 * n * HS, 4 * HS, stream=self.d.stream)
        self.d.sync()
        self.pending = None

    # ---------------------------------------------------------------------------------------- verify window
    def _draft_q4(self, n, k):
        """n pairs into the draft layer, then k guesses, each from the one before (the layer's own streams stand in for the model's)."""
        G, HS = self.dG, self.hc * self.n_embd
        cu.htod(G, self.hG, 192, stream=self.d.stream)
        self._mtp_q4(n, upload=False, tokp=G + 96, posp=G + 128, best=G + 4)
        for s in range(1, k):
            self._mtp_q4(1, upload=False, src=self.HR + 4 * (n - 1 if s == 1 else 0) * HS, tokp=G + 4 * s, posp=G + 160 + 4 * (s - 1), best=G + 4 * (s + 1))
        cu.dtoh(self.hG, G, 16, stream=self.d.stream)

    def _window_q4(self, key, R):
        """R rows [a, guesses] through every layer; each row's best candidates on the host, the state after each row but the last kept."""
        n, V, M, hc = self.n_embd, self.n_vocab, self.dG, self.hc
        HS = hc * n
        if self.ple_table is not None:
            cu.htod(self.d_plerowsR, self.h_plerowsR, R * 16 * self.ple_rb, stream=self.d.stream)
        self.L_("k_hist_win", 1, 32, [U(self.d_hist), U(M), U(M + 32), R])
        for j in range(R):
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XR + 4 * j * n), n])
            self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.HR + 4 * j * HS), U(self.XR + 4 * j * n), n, hc])
        for y in self.L:
            self._layer_rows(y, y.idx, R, M + 32, True)
        self._begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), R, self.HR, self.HnR, self.HDR, self.XR, self.WQ, self.WD)
        cu.dtod(self.MH2q, self.HR, 4 * R * HS, stream=self.d.stream)
        self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
        greedy, K, rep, win = key
        for j in range(R):
            lg = self.LB + 4 * j * V
            if rep > 1.0 and win > 0:
                self.L_("k_rep", 1, 1, [U(lg), U(self.d_hist), U(M + 32 + 4 * j), win, float(rep)])
            if greedy:
                self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 64 + 4 * j)])
        if not greedy:
            self.L_("k_topk_rows", (128, R), 256, [U(self.LB), V, K, U(self.cv_m), U(self.ci_m)], shmem=4 * ((V + 127) // 128))
            cu.dtoh(self.h_cv, self.cv_m, 4 * R * 128 * K, stream=self.d.stream); cu.dtoh(self.h_ci, self.ci_m, 4 * R * 128 * K, stream=self.d.stream)
        cu.dtoh(self.hG + 64, M + 64, 16, stream=self.d.stream)

    def _graph(self, gk, fn):
        g = self.graphs.get(gk)
        if g is None:
            self.d.sync()
            g = cu.Graph(self.d.stream); g.begin()
            try:
                fn(); g.end()
            except Exception:
                try: g.end()
                except Exception: pass
                raise
            self.graphs[gk] = g
        g.run()
        self.d.sync()

    def _guesses(self):
        """How many words to guess: what has been cheapest a token on this text, every number tried again now and then."""
        if self.mtp_k_fixed: return min(self.GMAX, self.mtp_k_fixed)
        self.g_step += 1
        def cost(k):
            n = p = 1.0
            for r in self.g_right[:k]: p *= r; n += p
            return self.g_sec[k] / n
        ks = range(1, self.GMAX + 1)
        new = [k for k in ks if k not in self.g_sec]
        if new: return new[0]
        return ks[(self.g_step // 24) % len(ks)] if self.g_step % 24 == 0 else min(ks, key=cost)

    def spec_step(self, temp, top_k, top_p, min_p, rep, rep_n, out):
        """The draft layer guesses 1 to 3 tokens, one pass checks them all, the longest right run is kept: the text is the
        one without guessing. Between the two the host looks up the n-gram rows of the guesses (too big a table for the card)."""
        key = self.skey(temp, top_k, rep, rep_n)
        a = self.sample_cur(temp, top_k, top_p, min_p, rep, rep_n)
        k = self._guesses()
        if not self.spec_ready() or self.pos + self.GMAX + 2 >= self.ctx or not self._sp_rows(k):
            self.step_batch([a], True)
            out[0] = a
            return 1
        t0, m, p, R, fresh = time.perf_counter(), self.mG, self.pos, k + 1, len(self.graphs)
        pend = list(self.pending or []); n = len(pend) + 1
        m[0] = int(a)
        for j in range(R): m[8 + j] = p + j
        for s in range(1, k): m[40 + s - 1] = p + s - 1
        self._pairs(pend + [a])
        self._nsnap = k; self._crew_k([key])
        self.attn_long = self.attn_mode(p + k)
        self._graph(("q4mtp", n, k, self.attn_long), lambda: self._draft_q4(n, k))
        toks = [int(m[j]) for j in range(R)]
        if self.ple_table is not None:
            for j, t in enumerate(toks):
                self.ple_hist.append(t); self._ple_rows(self.h_plerowsR, j)
        self.win_key = key
        self._graph(("q4win", key, R, self.attn_long), lambda: self._window_q4(key, R))
        i = 0
        while True:
            nxt = int(m[16 + i]) if key[0] else self._finish(self.h_cv + 4 * i * 128 * key[1], self.h_ci + 4 * i * 128 * key[1], key[1], temp, top_p, min_p, stride_k=key[1])
            if i < k and nxt == toks[i + 1]:
                i += 1
                continue
            break
        self.spec_tries += k; self.spec_hits += i
        kept = toks[: i + 1]
        if i < k:                                   # the state after the last right row
            s, c = self.sp_list[i]
            cu.dtod(self.ssm, s, 4 * self.ssm_n, stream=self.d.stream); cu.dtod(self.convst, c, 4 * self.conv_n, stream=self.d.stream)
            if self.ple_table is not None:
                cu.dtod(self.ple_st, self.sp_ple + 4 * i * self.ple_n, 4 * self.ple_n, stream=self.d.stream)
                del self.ple_hist[i - k:]
        self.hist += kept
        self.pos = p + i + 1
        self.pending, self.cur, self.forced, self.logits_ok = kept[1:] or None, ("row", i), nxt, False
        if len(self.graphs) == fresh:               # a pass that built a graph says nothing about its cost
            t = time.perf_counter() - t0; was = self.g_sec.get(k, t)
            self.g_sec[k] = was + 0.1 * (min(t, 3 * was) - was)
        for j in range(min(i + 1, k)): self.g_right[j] += 0.06 * ((1.0 if j < i else 0.0) - self.g_right[j])
        self.ntok = getattr(self, "ntok", 0) + i + 1
        if self.ntok % self.adapt_every < i + 1:
            self.adapt()
        for j, t in enumerate(kept): out[j] = t
        return i + 1

    # ---------------------------------------------------------------------------------------- several conversations
    def _st(self, s):
        """What the engine knows about conversation s: its own fields when it is the active one."""
        return self.__dict__ if s == self.slot else self.slot_state[s]

    def share_ok(self):
        return self.FAST and self.has_mtp and all(self._rows_ok(y, 1) for y in self.L + [self.Mh])

    def _share_pass(self, slots, rows, keys, take, g, K):
        """slots: the conversations; rows: the conversation of every row; take: (conversation, row of its kept streams) of every pair."""
        M, HS, n, R, V = self.dG, self.hc * self.n_embd, self.n_embd, len(rows), self.n_vocab
        if self.ple_table is not None:
            cu.htod(self.d_plerowsR, self.h_plerowsR, R * 16 * self.ple_rb, stream=self.d.stream)
        rs = [slots[j] for j in rows]
        for r, s in enumerate(rs):
            self.L_("k_hist_at", 1, 1, [U(self.hist_pool + s * self.hist_stride), U(M + 4 * r), U(M + 32 + 4 * r)])
            self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * r), U(self.XR + 4 * r * n), n])
            self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.HR + 4 * r * HS), U(self.XR + 4 * r * n), n, self.hc])
        groups = ([(0, g, 2)] if g else []) + ([(2 * g, R - 2 * g, 1)] if R > 2 * g else [])
        for y in self.L:
            self._layer_rows(y, y.idx, R, M + 32, False, rs, M + 192, groups)
        self._begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), R, self.HR, self.HnR, self.HDR, self.XR, self.WQ, self.WD)
        for r, j in enumerate(rows):                       # each conversation's streams for its draft layer
            cu.dtod(self.mh2q_pool + 4 * (4 * slots[j] + (r % 2 if j < g else 0)) * HS, self.HR + 4 * r * HS, 4 * HS, stream=self.d.stream)
        self.mmn(self.output, self.WQ, self.WD, self.LB, V, R)
        for r, j in enumerate(rows):
            greedy, _, rep, win = keys[j]; lg = self.LB + 4 * r * V
            if rep > 1.0 and win > 0:
                self.L_("k_rep", 1, 1, [U(lg), U(self.hist_pool + slots[j] * self.hist_stride), U(M + 32 + 4 * r), win, float(rep)])
            if greedy:
                self.L_("k_argmax1", 128, 256, [U(lg), V, U(self.am_v), U(self.am_i)])
                self.L_("k_argmax2", 1, 32, [U(self.am_v), U(self.am_i), 128, U(M + 64 + 4 * r)])
        if K:
            self.L_("k_topk_rows", (128, R), 256, [U(self.LB), V, K, U(self.cv_m), U(self.ci_m)], shmem=4 * ((V + 127) // 128))
            cu.dtoh(self.h_cv, self.cv_m, 4 * R * 128 * K, stream=self.d.stream); cu.dtoh(self.h_ci, self.ci_m, 4 * R * 128 * K, stream=self.d.stream)
        cu.dtoh(self.hG + 64, M + 64, 16, stream=self.d.stream)

    def _share_pairs(self, slots, take, g):
        """Every conversation's newest tokens into its draft-layer cache; the first g get a guess."""
        M, HS = self.dG, self.hc * self.n_embd
        cu.htod(M, self.hG, 256, stream=self.d.stream)
        for i, (j, r) in enumerate(take):
            cu.dtod(self.PREVq + 4 * i * HS, self.mh2q_pool + 4 * (4 * slots[j] + r) * HS, 4 * HS, stream=self.d.stream)
        last = {j: i for i, (j, r) in enumerate(take)}
        self._mtp_q4(len(take), head=False, upload=False, src=self.PREVq, tokp=M + 96, posp=M + 128, slots=[slots[j] for j, _ in take], sl=M + 224,
                     heads=[(last[j], M + 4 * (2 * j + 1)) for j in range(g)])
        if g: cu.dtoh(self.hG, M, 16, stream=self.d.stream)

    def share_step(self, slots, toks, keys, tune, guess=True):
        """The next tokens of 2 to 4 conversations from one pass, a list each: toks[j] is read by slots[j]. Weights and experts are
        read once for all. With two or three, the free rows check a guess. keys, tune: each one's own sampler."""
        n = len(slots); at = sorted(range(n), key=lambda j: slots[j])
        back = {j: i for i, j in enumerate(at)}
        slots, toks, keys, tune = ([v[j] for j in at] for v in (slots, toks, keys, tune))
        poss = [self._slot_pos(s) for s in slots]
        for s, p in zip(slots, poss):
            if p + 1 >= self.ctx: raise RuntimeError(f"slot {s}: context full")      # the scheduler goes on until there
            if self.kv_elastic and p + 16 > self.kv_rooms[s]: self.kv_need(min(self.ctx, p + 16), s)
        g = {2: 2, 3: 1}.get(n, 0) if guess and self.spec_on and self._sp_rows(2) else 0
        if any(p + 3 >= self.ctx for p in poss[:g]): g = 0      # no room for a guess: this pass goes without
        for j, s in enumerate(slots):                       # more kept tokens than fit beside the others: written before
            if self._st(s).get("hprev_ok") and len(self._st(s).get("pending") or []) > (1 if n == 2 or n == 3 and not j else 0):
                was = self.slot; self.activate(s); self._mtp_catchup(); self.activate(was)
        m, take = self.mG, []
        for j, s in enumerate(slots):
            pend = list(self._st(s).get("pending") or []) if self._st(s).get("hprev_ok") else []
            ts = pend + [int(toks[j])]
            for r, t in enumerate(ts):
                i = len(take); take.append((j, r)); m[24 + i], m[32 + i], m[56 + i] = t, poss[j] - len(ts) + r, s
        if len(take) > 4: raise RuntimeError("shared pass: too many draft rows")
        rows = [j for j in range(n) for _ in range(2 if j < g else 1)]
        firsts = {j: rows.index(j) for j in range(n)}
        for r, j in enumerate(rows): m[r], m[8 + r], m[48 + r] = int(toks[j]), poss[j] + r - firsts[j], slots[j]
        self.attn_long = self.attn_mode(max(poss) + 1)
        K, mode = self._crew_k(keys), max(1, int(self.attn_long))
        self._crew_run(("q4pairs", tuple(slots), tuple(take), g, mode), lambda: self._share_pairs(slots, take, g), g > 0)
        if self.ple_table is not None:
            mine = self.ple_hist
            for r, j in enumerate(rows):
                h = self._st(slots[j]).setdefault("ple_hist", [])
                h.append(int(m[r])); self.ple_hist = h; self._ple_rows(self.h_plerowsR, r); self.ple_hist = mine
        self._crew_run(("q4share", tuple(slots), tuple(keys), g, mode), lambda: self._share_pass(slots, rows, keys, take, g, K), True)

        def pick(r):
            k, t = keys[rows[r]], 4 * r * 128 * K
            return int(m[16 + r]) if k[0] else self._finish(self.h_cv + t, self.h_ci + t, k[1], *tune[rows[r]], stride_k=K)
        out = []
        for j, s in enumerate(slots):
            r = firsts[j]; new, read = [pick(r)], [int(toks[j])]
            if j < g:
                self.spec_tries += 1
                if new[0] == int(m[r + 1]):
                    self.spec_hits += 1; read.append(new[0]); new.append(pick(r + 1))
                else:                                       # back to the state after its first row
                    _, _, ssm, conv, ple = self._slotbase(s); a, c = self.sp_list[j]
                    cu.dtod(ssm, a, 4 * self.ssm_n, stream=self.d.stream); cu.dtod(conv, c, 4 * self.conv_n, stream=self.d.stream)
                    if self.ple_table is not None:
                        cu.dtod(ple, self.sp_ple + 4 * j * self.ple_n, 4 * self.ple_n, stream=self.d.stream); self._st(s)["ple_hist"].pop()
            st = self._st(s)
            st["pos"] += len(read); st["hist"].extend(read)
            st.update(logits_ok=False, hprev_ok=True, pending=read[1:] or None, forced=None, cur=("logits",))
            out.append(new)
        self.ntok = getattr(self, "ntok", 0) + sum(map(len, out))
        if self.ntok % self.adapt_every < 2 * n: self.adapt()
        return [out[back[j]] for j in range(n)]

    def crew_guess(self, slots, toks, samps):
        if not 2 <= len(slots) <= 3 or not self.share_ok() or not self.spec_on: return None
        return self.share_step(slots, toks, [self.skey(float(t), int(k), float(r), int(w)) for t, k, _p, _m, r, w in samps], [(float(t), float(p), float(m)) for t, _k, p, m, _r, _w in samps])

    def _crew_run(self, gk, body, wait):
        self._crew_graph(gk, body).run()
        if wait: self.d.sync()

    def step_multi_mixed(self, slots, toks, samps):
        keys = [self.skey(float(t), int(k), float(r), int(w)) for t, k, _p, _m, r, w in samps]
        tune = [(float(t), float(p), float(m)) for t, _k, p, m, _r, _w in samps]
        n = len(slots)
        if n > 4 and self.share_ok():                       # the readers take four rows
            h = (n + 1) // 2 if n < 8 else 4
            return self.step_multi_mixed(slots[:h], toks[:h], samps[:h]) + self.step_multi_mixed(slots[h:], toks[h:], samps[h:])
        if self.share_ok() and n > 1:
            return [t[0] for t in self.share_step(slots, toks, keys, tune, guess=False)]
        out = []                                            # the old way: one pass for each sampler
        for j in range(n): out += self.step_multi([slots[j]], [toks[j]], keys[j], *tune[j])
        return out

    # ---------------------------------------------------------------------------------------- parallel slots
    def step_multi(self, slots, toks, key, temp, top_p, min_p):
        """One token for each of R conversations (slots) in one pass: weights and experts are read once for all rows;
        each row keeps its own KV cache, DeltaNet state, PLE state and history."""
        R = len(slots)
        if not 1 <= R <= self.RW:
            raise RuntimeError("step_multi takes 1..8 rows")
        n, V, M, hc = self.n_embd, self.n_vocab, self.d_mmeta, self.hc
        HS = hc * n
        mt = (ctypes.c_int * 64).from_address(self.h_mmeta)
        poss = [self._slot_pos(s) for s in slots]
        for j, s in enumerate(slots):
            if poss[j] + 1 >= self.ctx:
                raise RuntimeError(f"slot {s}: context full")
            if self.kv_elastic and poss[j] + 16 > self.kv_rooms[s]: self.kv_need(min(self.ctx, poss[j] + 16), s)
            mt[j], mt[8 + j] = int(toks[j]), poss[j]
            if self.ple_table is not None:
                st = self.slot_state[s] if s != self.slot else None
                hist = self.ple_hist if s == self.slot else (st or {}).setdefault("ple_hist", [])
                hist.append(int(toks[j]))
                keep, self.ple_hist = self.ple_hist, hist
                self._ple_rows(self.h_plerowsR, j)
                self.ple_hist = keep
        self.attn_long = self.attn_mode(max(poss))

        def body():
            cu.htod(M, self.h_mmeta, 64, stream=self.d.stream)
            if self.ple_table is not None:
                cu.htod(self.d_plerowsR, self.h_plerowsR, R * 16 * self.ple_rb, stream=self.d.stream)
            for j, s in enumerate(slots):
                self.L_("k_hist_at", 1, 1, [U(self.hist_pool + s * self.hist_stride), U(M + 4 * j), U(M + 32 + 4 * j)])
                self.L_(f"k_row_dev<{self.tok_embd.type}>", 1, 32, [U(self.embed_src), U(self.tok_embd.rb), U(M + 4 * j), U(self.XR + 4 * j * n), n])
                self.L_("k_hc_fill", (n + 255) // 256, 256, [U(self.HR + 4 * j * HS), U(self.XR + 4 * j * n), n, hc])
            for y in self.L:
                self._layer_rows(y, y.idx, R, M + 32, False, slots)
            self._begin((self.out_hc_norm, self.out_hc_down, self.out_hc_up), R, self.HR, self.HnR, self.HDR, self.XR, self.WQ, self.WD)
            for j, s in enumerate(slots):   # each slot's streams for its MTP head
                cu.dtod(self.mh2q_pool + 4 * s * 4 * HS, self.HR + 4 * j * HS, 4 * HS, stream=self.d.stream)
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

        self._graph(("q4multi", tuple(slots), key, self.attn_long), body)
        out = []
        greedy, K = key[0], key[1]
        for j, s in enumerate(slots):
            out.append(int(mt[16 + j]) if greedy else
                       self._finish(self.h_cv + 4 * j * 128 * self.KMAXC, self.h_ci + 4 * j * 128 * self.KMAXC, K, temp, top_p, min_p))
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

    # ---------------------------------------------------------------------------------------- saved states (prefix cache)
    # The base snapshot holds KV rows, DeltaNet and conv state; Qwen4 also carries the PLE conv ring, the PLE token
    # history and the streams the MTP head reads. Without them a restored prefix continued with the wrong PLE state.
    def slot_save(self, sid):
        super().slot_save(sid)
        S = self.snaps[sid]
        HS = self.hc * self.n_embd
        ple = np.empty(self.ple_n, np.float32); cu.dtoh(ple.ctypes.data, self.ple_st, 4 * self.ple_n)
        mh2 = np.empty(4 * HS, np.float32); cu.dtoh(mh2.ctypes.data, self.MH2q, 4 * 4 * HS)
        S.update(ple=ple, mh2=mh2, ple_hist=list(self.ple_hist))

    def slot_load(self, sid):
        if not super().slot_load(sid):
            return False
        S = self.snaps[sid]
        HS = self.hc * self.n_embd
        if "ple" in S and S["ple"].size == self.ple_n:
            cu.htod(self.ple_st, S["ple"].ctypes.data, 4 * self.ple_n)
            cu.htod(self.MH2q, S["mh2"].ctypes.data, S["mh2"].nbytes)
            self.ple_hist = list(S["ple_hist"])
        else:   # a snapshot without Qwen4 state cannot be continued exactly
            return False
        return True

    def slot_bytes(self, sid):
        S = self.snaps.get(sid)
        return 0 if not S else super().slot_bytes(sid) + S.get("ple", np.empty(0)).nbytes + S.get("mh2", np.empty(0)).nbytes

    def slot_write(self, sid, path):
        S = self.snaps.get(sid)
        if not S or "ple" not in S:
            return False
        np.savez(path, pos=S["pos"], k=S["k"], v=S["v"], ssm=S["ssm"], conv=S["conv"], hist=np.array(S["hist"], np.int32),
                 ple=S["ple"], mh2=S["mh2"], ple_hist=np.array(S["ple_hist"], np.int64), **self.carry_out(S))
        if not str(path).endswith(".npz") and os.path.exists(str(path) + ".npz"):
            os.replace(str(path) + ".npz", path)
        return True

    def slot_read(self, sid, path):
        try:
            with np.load(path) as z:
                if "ple" not in z:
                    return False
                self.snaps[sid] = {"pos": int(z["pos"]), "k": z["k"], "v": z["v"], "ssm": z["ssm"], "conv": z["conv"], "hist": z["hist"].tolist(),
                                   "ple": z["ple"], "mh2": z["mh2"], "ple_hist": z["ple_hist"].tolist(), **self.carry_in(z)}
            return True
        except Exception:
            return False

