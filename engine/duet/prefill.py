"""Duet Core 2 prompt reading: chunks of up to PMAX tokens per pass.

Dense projections stream each weight once per 8 rows; experts are grouped (pairs sorted by expert, tiles of 8) so
each expert's weights stream once per tile; DeltaNet runs the whole chunk in one kernel with its state in
registers; attention is a tiled causal flash kernel over the cache. The MTP head's cache is built the same way.
"""
from __future__ import annotations

import ctypes
import math
import os

import numpy as np

import cu

U = cu.U64


class Prefill:
    def __init__(self, E):
        self.E = E
        e = E
        self.pre_on, self.pre_ok, self.pre_pos, self.pre_seq, self.pre_idx = False, False, {}, [], {}
        # int8 tensor cores for prompt reading on Ampere and newer (a Pascal card keeps the dp4a kernels)
        self.mma = e.d.cc >= (8, 0) and os.environ.get("DUET_MMQ", "1") != "0"
        # chunk 0 = auto: the tensor-core expert path needs many tokens per expert, so 2048 there (about 2x the
        # prompt speed of 256, for ~0.6 GB less VRAM kept for experts); 256 on older cards
        P = int(os.environ.get("DUET_CHUNK", "0") or 0)
        if P <= 0 and self.mma and e.n_exp > 1:
            # a model that just fits next to buffers half the size has every expert on the card, which is worth more than
            # the longer piece (35B: prompts of 5,000 tokens read a quarter faster, and nothing waits in RAM)
            want = sum(t.bytes for y in e.L + ([e.Mh] if e.Mh else []) if not y.dense for t in (y.ge, y.ue, y.de))
            left = e.d.mem()[0] - (getattr(e, "reserve_gb", 2.5) + 0.19) * 2**30
            if left - 0.36 * 2**30 < want <= left - 0.18 * 2**30: P = 1024
        self.P = P = P if P > 0 else (2048 if self.mma else 256)
        ne, H, hd, nkv = e.n_embd, e.n_head, e.hd, e.n_kv
        self.gq = H // nkv if H % nkv == 0 else 0
        self.flash = hd == 256 and self.gq in (2, 4, 6, 8)
        # the flash kernel's tile needs this much shared memory; cards with less (Pascal: 48 KiB) use the plain path
        need = 4 * (4 * self.gq * hd + 4 * self.gq * 32 + 3 * 4 * self.gq) + 2 * 32 * (hd + 2)
        if self.flash and need > getattr(e.d, "smem_max", 1 << 30):
            self.flash = False
        if e.family == "std":
            self.ok = all(self._qq(y) for y in e.L)
        else:
            self.ok = (self.flash and e.ssm_state == 128 and e.ssm_conv <= 8 and e.n_exp <= 1024
                   and all(self._qq(y) for y in e.L + ([e.Mh] if e.Mh else [])))
        if not self.ok:
            return
        f = e._f
        k, ff, ffs = e.k_exp, e.ff, e.ffs
        maxn = max(2 * ne, H * hd, e.ssm_inner, ne, ff)
        self.X, self.XN = f((P + 2) * ne), f((P + 2) * ne)
        self.Q, self.Dq = cu.malloc((P + 2) * maxn + 64), f((P + 2) * maxn // 32 + 16)
        self.RB = f((P + 2) * e.n_exp)
        self.EID, self.EW = cu.malloc(4 * 16 * (P + 2)), f(16 * (P + 2))
        npair = (P + 2) * k
        self.maxtiles = npair // 8 + e.n_exp + 1
        # pinned cold experts: from this many prompt tokens, copying a layer's used cold experts to VRAM once beats
        # the grouped kernels pulling them over PCIe tile by tile (DUET_STAGE_MIN)
        self.stage_min = int(os.environ.get("DUET_STAGE_MIN", "64"))
        self.ORD, self.TIL, self.NT = cu.malloc(4 * npair), cu.malloc(4 * 3 * self.maxtiles), cu.malloc(16)
        self.TOK = cu.malloc(4 * (P + 2))
        # One arena for the per-phase buffers of a layer. Attention, DeltaNet and the MoE/FFN never hold live data at
        # the same time (each phase reads its inputs from X/XN/Q and adds its result into X before the next starts),
        # so they share memory: ~0.75 GB of scratch became ~0.3 GB on the 35B, and the expert pool, placed after
        # this, gets the difference (35B decode 114 -> ~165 tok/s at the default 2.5 GB reserve).
        R = P + 2
        attn = [("QG", 4 * R * 2 * H * hd), ("QB", 4 * R * H * hd), ("GB", 4 * R * H * hd), ("AO", 4 * R * H * hd),
                ("KB", 4 * R * nkv * hd), ("VB", 4 * R * nkv * hd)]
        ssm = [("QKV", 4 * R * e.C), ("CV", 4 * R * e.C), ("Z", 4 * R * e.ssm_inner), ("BA", 4 * R * 2 * e.ssm_dtrank),
               ("OR", 4 * R * e.ssm_inner), ("DO", 4 * R * e.ssm_inner)]
        moe = [("EA", 4 * npair * ff), ("EQ", npair * ff + 64), ("ED", 4 * (npair * ff // 32 + 16)), ("O", 4 * npair * ne),
               ("EU", 4 * npair * ff), ("SG", 4 * R * ffs), ("SU", 4 * R * ffs), ("SA", 4 * R * ffs), ("SO", 4 * R * ne), ("SGT", 4 * R)]
        if any(y.dense for y in e.L):
            moe += [("FG", 4 * R * ff), ("FU", 4 * R * ff), ("FA", 4 * R * ff)]
        al = lambda n: (n + 255) & ~255
        need = max(sum(al(n) for _, n in ph) for ph in (attn, ssm, moe))
        # The states kept while a guess is checked (dcore.sp_list) live here too: before a prompt is read they have been
        # brought home (Spec.settle), and between prompts the arena is free. 0.18 GB less, ~100 experts of the 35B more.
        snap = al(4 * e.ssm_n) + al(4 * e.conv_n)
        share = e.has_mtp and e.family == "q35" and os.environ.get("DUET_PF_ALIAS", "1") != "0" and os.environ.get("DUET_SNAP_SHARE", "1") != "0"
        if share: need = max(need, 3 * snap)
        self.arena_bytes = need
        self.legacy_bytes = sum(al(n) for ph in (attn, ssm, moe) for _, n in ph)
        if os.environ.get("DUET_PF_ALIAS", "1") == "0":
            for name, n in (b for ph in (attn, ssm, moe) for b in ph):
                setattr(self, name, cu.malloc(n))
        else:
            self.arena = cu.malloc(need)
            cu.memset0(self.arena, need)
            if share: self.snaps = [(self.arena + i * snap, self.arena + i * snap + al(4 * e.ssm_n)) for i in range(3)]
            for ph in (attn, ssm, moe):
                off = 0
                for name, n in ph:
                    setattr(self, name, self.arena + off)
                    off += al(n)
        if e.has_mtp:
            self.GX, self.ME, self.MH, self.MX = f((P + 2) * ne), f((P + 2) * ne), f((P + 2) * ne), f((P + 2) * 2 * ne)
        # overlapped prefetch of cold experts (two staging halves, dcore._place_experts): from this many rows a chunk
        # touches nearly every expert, so each layer's cold experts are copied whole on the copy stream while the
        # previous layer computes (DUET_PREFETCH_MIN)
        self.pre_min = int(os.environ.get("DUET_PREFETCH_MIN", "384"))
        self.mmq_min = int(os.environ.get("DUET_MMQ_MIN", "256"))   # rows from which experts use the tensor-core tiles

    def _pre_ready(self):
        """Set up the prefetch buffers on first use (expert placement runs after this object is built)."""
        e = self.E
        if not (getattr(e, "stage_half", 0) and getattr(e, "stage", 0)) or getattr(e, "nvme", False) or e.n_exp <= 1:
            return False
        if not self.pre_ok:
            n = e.n_exp
            self.TABD = cu.malloc(2 * 24 * n)
            nl = e.n_layer + (1 if e.Mh else 0)
            self.TABH = cu.host_alloc(nl * 24 * n)   # pinned: the table copies stay asynchronous
            self.ev_ready, self.ev_done = [cu.new_event(), cu.new_event()], [cu.new_event(), cu.new_event()]
            self.pre_ok = True
        return True

    @staticmethod
    def _qq(y):
        from dcore import QQ
        ts = [y.fg, y.fu, y.fd] if y.dense else [y.ge, y.ue, y.de] + ([y.gs, y.us, y.ds] if y.gs else [])
        ts += [y.o] if y.full else [y.sout]
        # projections written (not added) from the normed rows may be F32/F16/BF16 (unsloth UD files keep ssm_beta /
        # ssm_alpha in F32): mmt reads them in fp32 from the rows the q8 copy was made of
        free = [y.q, y.k, y.v] if y.full else [y.qkv, y.gate, y.beta, y.alpha]
        return all(t.type in QQ for t in ts) and all(t.type in QQ or t.type in (0, 1, 30) for t in free)

    # ---------------------------------------------------------------------------------------- helpers
    def mmt(self, t, Y, ys, B, acc=False):
        from dcore import lanes, QQ
        n, rows = t.ne[0], t.rows
        if t.type not in QQ:   # fp32/fp16/bf16 weight (see _qq): the fp32 rows behind the current q8 copy
            x, xn, xr, xs = self.E._qsrc[self.Q]
            assert not acc and xn == n and xr >= B, "fp weight in the prompt path must be a plain projection"
            if t.type == 0:
                self.mvf(t, x, xs, Y, ys, B)
            else:
                self.E.mvb(t, x, xs, Y, ys, B)
            return
        if self.mma and t.type in (8, 12, 13, 14) and B >= 64 and n % 256 == 0:
            # tensor cores: 64x64 tiles (kernels.cu k_mmq)
            self.E.L_(f"k_mmq<{t.type}>", ((rows + 63) // 64, (B + 63) // 64), 128,
                      [U(t.dev), U(t.rb), U(self.Q), U(self.Dq), U(Y), ys, n, rows, B, 1 if acc else 0])
            return
        G = lanes(t.type, n); R = 32 // G
        self.E.L_(f"k_mmvq_t<{t.type}>", ((rows + 8 * R - 1) // (8 * R), (B + 31) // 32), 256,
                  [U(t.dev), U(t.rb), U(self.Q), U(self.Dq), U(Y), ys, n, rows, B, G, 1 if acc else 0])

    def q8(self, x, n, B, xs=None):
        self.E.quant(x, n, B, xs or n, self.Q, self.Dq)

    def mvf(self, t, X, xs, Y, ys, B):
        self.E.L_("k_mvf_t", ((t.rows + 7) // 8, (B + 3) // 4), 256, [U(t.dev), U(X), xs, U(Y), ys, t.ne[0], t.rows, B])

    # ---------------------------------------------------------------------------------------- one layer, B rows
    def layer(self, y, l, X, B, p0, kv_only=False):
        e = self.E
        ne, H, hd, nkv = e.n_embd, e.n_head, e.hd, e.n_kv
        nvh, dv, Cc = e.ssm_dtrank, e.dv, e.C
        L_ = e.L_
        if self.pre_on and l in self.pre_idx:   # next layer's cold experts copy while this one computes
            self._prefetch(self.pre_idx[l] + 1)
        e.rms(X, y.attn_norm, self.XN, ne, B)
        self.q8(self.XN, ne, B)
        if y.kind == "std":
            self.attn_std(y, X, B, p0)
        elif y.full:
            if kv_only:   # the MTP head while a prompt is read: only its keys and values are ever used
                self.mmt(y.k, self.KB, nkv * hd, B); self.mmt(y.v, self.VB, nkv * hd, B)
                e.rms(self.KB, y.kn, self.KB, hd, B * nkv)
                L_("k_rope_rows", (nkv, B), max(32, e.rot // 2), [U(self.KB), hd, e.rot, p0, e.theta, nkv])
                off = y.fi * e.ctx * e.kvpb + p0 * e.kvpb
                L_("k_store_kv", (B * nkv * hd + 255) // 256, 256, [U(self.KB), U(self.VB), U(e.kc + off), U(e.vc + off), 0, B * nkv * hd, U(0), hd])
                return
            self.mmt(y.q, self.QG, y.q.rows, B); self.mmt(y.k, self.KB, nkv * hd, B); self.mmt(y.v, self.VB, nkv * hd, B)
            L_("k_split_qg", (B * H * hd + 255) // 256, 256, [U(self.QG), U(self.QB), U(self.GB), B * H, hd])
            e.rms(self.QB, y.qn, self.QB, hd, B * H)
            e.rms(self.KB, y.kn, self.KB, hd, B * nkv)
            rb_ = max(32, e.rot // 2)
            L_("k_rope_rows", (H, B), rb_, [U(self.QB), hd, e.rot, p0, e.theta, H])
            L_("k_rope_rows", (nkv, B), rb_, [U(self.KB), hd, e.rot, p0, e.theta, nkv])
            off = y.fi * e.ctx * e.kvpb + p0 * e.kvpb
            L_("k_store_kv", (B * nkv * hd + 255) // 256, 256, [U(self.KB), U(self.VB), U(e.kc + off), U(e.vc + off), 0, B * nkv * hd, U(0), hd])
            base = y.fi * e.ctx * e.kvpb
            self.attn(base, B, p0)
            L_("k_sigmul", (B * H * hd + 255) // 256, 256, [U(self.AO), U(self.GB), B * H * hd])
            self.q8(self.AO, H * hd, B)
            self.mmt(y.o, X, ne, B, acc=True)
        else:
            self.mmt(y.qkv, self.QKV, Cc, B); self.mmt(y.gate, self.Z, e.ssm_inner, B)
            self.mmt(y.beta, self.BA, 2 * nvh, B); self.mmt(y.alpha, self.BA + 4 * nvh, 2 * nvh, B)
            so = 4 * y.li * nvh * e.ssm_state * dv
            co = 4 * y.li * Cc * (e.ssm_conv - 1)
            L_("k_conv_seq", (Cc + 255) // 256, 256, [U(self.QKV), Cc, U(e.convst + co), U(y.conv.dev), U(self.CV), Cc, e.ssm_conv, B])
            L_("k_delta_seq<128>", (nvh, (dv + 63) // 64), 256, [U(self.CV), Cc, U(self.BA), U(self.BA + 4 * nvh), 2 * nvh, U(y.a.dev), U(y.dt.dev),
                                                             U(e.ssm + so), U(self.OR), nvh, e.ssm_groups, dv, e.kmap, B])
            L_("k_gnorm", B * nvh, max(32, (dv + 31) // 32 * 32), [U(self.OR), U(self.Z), U(y.snorm.dev), U(self.DO), dv, e.eps])
            self.q8(self.DO, e.ssm_inner, B)
            self.mmt(y.sout, X, ne, B, acc=True)
        e._ablate(l, 1, X, B)
        self.moe(y, l, X, B)
        e._ablate(l, 2, X, B)

    def attn_std(self, y, X, B, p0):
        e = self.E
        ne, H, hd, nkv, L_ = e.n_embd, e.n_head, e.hd, e.n_kv, e.L_
        self.mmt(y.q, self.QB, H * hd, B); self.mmt(y.k, self.KB, nkv * hd, B); self.mmt(y.v, self.VB, nkv * hd, B)
        for t, buf, n in ((y.bq, self.QB, H * hd), (y.bk, self.KB, nkv * hd), (y.bv, self.VB, nkv * hd)):
            if t is not None:
                L_("k_add_bias", ((n + 255) // 256, B), 256, [U(buf), U(t.dev), n])
        if y.qn is not None: e.rms(self.QB, y.qn, self.QB, hd, B * H)
        if y.kn is not None: e.rms(self.KB, y.kn, self.KB, hd, B * nkv)
        rb_ = max(32, e.rot // 2)
        L_("k_rope_rows", (H, B), rb_, [U(self.QB), hd, e.rot, p0, e.theta, H])
        L_("k_rope_rows", (nkv, B), rb_, [U(self.KB), hd, e.rot, p0, e.theta, nkv])
        off = y.fi * e.ctx * e.kvpb + p0 * e.kvpb
        L_("k_store_kv", (B * nkv * hd + 255) // 256, 256, [U(self.KB), U(self.VB), U(e.kc + off), U(e.vc + off), 0, B * nkv * hd, U(0), hd])
        base = y.fi * e.ctx * e.kvpb
        if self.flash:
            self.attn(base, B, p0)
        else:  # any head size / group: row by row over the cache
            for r in range(B):
                L_("k_attn", H, 256, [U(self.QB + 4 * r * H * hd), U(e.kc + base), U(e.vc + base), U(self.AO + 4 * r * H * hd), U(e.scores),
                                      p0 + r + 1, nkv, hd, H // nkv, 1.0 / math.sqrt(hd), e.ctx, U(0)], shmem=hd * 4)
        self.q8(self.AO, H * hd, B)
        self.mmt(y.o, X, ne, B, acc=True)

    def attn(self, base, B, p0):
        """Causal attention of B query rows (QB) over the cache up to p0+B, into AO."""
        e = self.E
        hd, nkv, H, gq = e.hd, e.n_kv, e.n_head, self.gq
        if self.mma and gq in (2, 4, 6, 8) and os.environ.get("DUET_ATTN_TC", "1") != "0":
            qt = 64 // gq
            e.L_(f"k_attn_tc<{gq}>", (nkv, (B + qt - 1) // qt), 128, [U(self.QB), U(e.kc + base), U(e.vc + base), U(self.AO), nkv, H, p0, B, 1.0 / math.sqrt(hd)])
            return
        QT, KT = 4, 32
        sm = 4 * (QT * gq * hd + QT * gq * KT + 3 * QT * gq) + 2 * KT * (hd + 2)
        e.L_(f"k_attn_pf<256, {gq}, 4, 32>", (nkv, (B + QT - 1) // QT), 256, [U(self.QB), U(e.kc + base), U(e.vc + base), U(self.AO), nkv, H, p0, B, 1.0 / math.sqrt(hd)], shmem=sm)

    def _stage(self, y, l, B):
        """NVMe tier: the experts this chunk routes to that are not in VRAM are copied (from the file pages, which
        the OS reads from NVMe if they are not cached) into the staging area, and the layer's pointer table is
        pointed at them. One sync per layer: a long chunk touches most experts, a short one only a few."""
        e = self.E
        n, k = e.n_exp, e.k_exp
        e.d.sync()
        ids = np.empty(16 * B, np.int32)
        cu.dtoh(ids.ctypes.data, self.EID, 4 * 16 * B)
        u, cnt = np.unique(ids.reshape(B, 16)[:, :k], return_counts=True)
        keys = l * n + u
        sel = e.res[keys] != 1
        cold, cnt = keys[sel], cnt[sel]
        if not len(cold):
            return False
        cold = cold[np.argsort(-cnt, kind="stable")]   # most-used first: a small staging area takes the busiest
        tab = e.eptr[3 * l * n:3 * (l + 1) * n].copy()
        off = 0
        cap = getattr(e, "stage_bytes", 0) or 0
        for key in cold.tolist():
            x = key - l * n
            if cap and off + y.gsz + y.usz + y.dsz > cap:
                if not tab[3 * x]:   # not GPU-readable at all (NVMe tier): cannot be left out
                    raise RuntimeError("staging area too small for this layer's cold experts")
                continue             # stays a zero-copy read
            base = e.stage + off
            for src, sz, o in zip(e.cold_src(y, key), (y.gsz, y.usz, y.dsz), (0, y.gsz, y.gsz + y.usz)):
                cu.htod(base + o, src, sz, stream=e.d.stream)
            tab[3 * x:3 * x + 3] = (base, base + y.gsz, base + y.gsz + y.usz)
            off += y.gsz + y.usz + y.dsz
        cu.htod(e.d_eptr + 24 * l * n, tab.ctypes.data, tab.nbytes, stream=e.d.stream)
        e.staged = getattr(e, "staged", 0) + len(cold)
        return True

    def _prefetch(self, i):
        """Copy layer seq[i]'s cold experts into staging half i&1 on the copy stream (after that half's last user)."""
        if i >= len(self.pre_seq):
            return
        e = self.E
        y, l = self.pre_seq[i]
        if y.dense or not y.ge:
            return
        n, half, cs = e.n_exp, i & 1, e.d.copy_stream
        cu.ck(cu.drv.cuStreamWaitEvent(cs, self.ev_done[half], 0), "wait")
        tab = np.frombuffer((ctypes.c_uint64 * (3 * n)).from_address(self.TABH + 24 * n * l), np.uint64)
        tab[:] = e.eptr[3 * l * n:3 * (l + 1) * n]
        res = e.res[l * n:(l + 1) * n]
        cold = np.nonzero(res != 1)[0]
        if len(cold) > 1:
            cold = cold[np.argsort(-e.counts[l * n + cold], kind="stable")]
        sz = y.gsz + y.usz + y.dsz
        base0, off = e.stage + half * e.stage_half, 0
        for x in cold.tolist():
            if off + sz > e.stage_half:
                break                       # the rest stay zero-copy reads
            base = base0 + off
            for src, s, o in zip(e.cold_src(y, l * n + x), (y.gsz, y.usz, y.dsz), (0, y.gsz, y.gsz + y.usz)):
                cu.htod(base + o, src, s, stream=cs)
            tab[3 * x:3 * x + 3] = (base, base + y.gsz, base + y.gsz + y.usz)
            off += sz
        cu.htod(self.TABD + 24 * n * half, self.TABH + 24 * n * l, 24 * n, stream=cs)
        cu.ck(cu.drv.cuEventRecord(self.ev_ready[half], cs), "record")
        self.pre_pos[l] = i
        e.staged = getattr(e, "staged", 0) + min(len(cold), off // sz)

    def moe(self, y, l, X, B, XN=None):
        from dcore import lanes
        e = self.E
        ne, k, L_ = e.n_embd, e.k_exp, e.L_
        if XN is None:
            e.rms(X, y.post_norm, self.XN, ne, B)
        else:
            cu.dtod(self.XN, XN, 4 * B * ne, stream=e.d.stream)   # the caller's normed rows (Qwen4: the stream mixer's output)
        if y.dense:
            ff = y.fg.ne[1]
            self.q8(self.XN, ne, B)
            self.mmt(y.fg, self.FG, ff, B); self.mmt(y.fu, self.FU, ff, B)
            L_("k_silu_mul", (B * ff + 255) // 256, 256, [U(self.FG), U(self.FU), U(self.FA), B * ff])
            self.q8(self.FA, ff, B)
            self.mmt(y.fd, X, ne, B, acc=True)
            return
        self.mvf(y.router, self.XN, ne, self.RB, e.n_exp, B)
        L_("k_router_rows", B, 32, [U(self.RB), e.n_exp, k, U(self.EID), U(self.EW)])
        staged = False
        EP = e.d_eptr
        pi = self.pre_pos.get(l) if self.pre_on else None
        if pi is not None:   # prefetched: this layer's table points into its staging half
            half = pi & 1
            cu.ck(cu.drv.cuStreamWaitEvent(e.d.stream, self.ev_ready[half], 0), "wait")
            EP = (self.TABD + 24 * e.n_exp * half - 24 * e.n_exp * l) & 0xFFFFFFFFFFFFFFFF
        elif getattr(e, "nvme", False) or (getattr(e, "stage", 0) and B >= self.stage_min):
            staged = self._stage(y, l, B)
        ff, tq, td = y.ge.ne[1], y.ge.type, y.de.type
        npair = B * k
        # tensor cores pay off once each expert gets enough tokens: long chunks only (short prompts keep dp4a)
        mma = self.mma and B >= self.mmq_min and tq in (8, 12, 13, 14) and y.ue.type == tq and td in (8, 12, 13, 14) and ne % 256 == 0 and ff % 256 == 0
        ts = 64 if mma else 8
        L_("k_group", 1, 1024, [U(self.EID), B, k, e.n_exp, U(self.ORD), U(self.TIL), U(self.NT), ts])
        self.q8(self.XN, ne, B)
        mt = min(self.maxtiles, npair // ts + min(npair, e.n_exp) + 1)
        if mma:
            # tensor cores: gate -> O (free until the down pass), up -> EU, silu(g)*u -> EA, down -> O
            L_(f"k_mmq_g<{tq}>", ((ff + 63) // 64, mt), 128, [U(EP), l, e.n_exp, U(self.TIL), U(self.NT), U(self.ORD), k, 0, U(self.Q), U(self.Dq), U(self.O), ne, ff])
            L_(f"k_mmq_g<{tq}>", ((ff + 63) // 64, mt), 128, [U(EP), l, e.n_exp, U(self.TIL), U(self.NT), U(self.ORD), k, 1, U(self.Q), U(self.Dq), U(self.EU), ne, ff])
            L_("k_silu_mul", (npair * ff + 255) // 256, 256, [U(self.O), U(self.EU), U(self.EA), npair * ff])
            e.quant(self.EA, ff, npair, ff, self.EQ, self.ED)
            L_(f"k_mmq_g<{td}>", ((ne + 63) // 64, mt), 128, [U(EP), l, e.n_exp, U(self.TIL), U(self.NT), U(self.ORD), 1, 2, U(self.EQ), U(self.ED), U(self.O), ff, ne])
        else:
            G = lanes(tq, ne); R = 32 // G
            L_(f"k_grp_gu<{tq}>", ((ff + 8 * R - 1) // (8 * R), mt), 256, [U(EP), l, e.n_exp, U(self.TIL), U(self.NT), U(self.ORD), k, U(self.Q), U(self.Dq), U(self.EA), ne, ff, G])
            e.quant(self.EA, ff, npair, ff, self.EQ, self.ED)
            G = lanes(td, ff); R = 32 // G
            L_(f"k_grp_down<{td}>", ((ne + 8 * R - 1) // (8 * R), mt), 256, [U(EP), l, e.n_exp, U(self.TIL), U(self.NT), U(self.ORD), U(self.EQ), U(self.ED), U(self.O), ff, ne, G])
        if pi is not None:  # the half is free again once these kernels finish
            cu.ck(cu.drv.cuEventRecord(self.ev_done[pi & 1], e.d.stream), "record")
        if staged:  # put the layer's table back (no pointer into the staging area may outlive this layer)
            n = e.n_exp
            cu.htod(e.d_eptr + 24 * l * n, e.eptr[3 * l * n:].ctypes.data, 24 * n, stream=e.d.stream)
        # routing counts for the adaptive placement (same as decode)
        if y.gs:
            fs = y.gs.ne[1]
            sg = 0
            if y.sgate:
                self.mvf(y.sgate, self.XN, ne, self.SGT, 1, B); sg = self.SGT
            self.mmt(y.gs, self.SG, fs, B); self.mmt(y.us, self.SU, fs, B)
            L_("k_silu_mul", (B * fs + 255) // 256, 256, [U(self.SG), U(self.SU), U(self.SA), B * fs])
            self.q8(self.SA, fs, B)
            self.mmt(y.ds, self.SO, ne, B)
        L_("k_combine_rows", ((ne + 255) // 256, B), 256, [U(self.O), U(self.EW), k, U(X), ne])
        if y.gs:
            L_("k_add_sig", ((ne + 255) // 256, B), 256, [U(X), U(self.SO), U(sg), ne])

    # ---------------------------------------------------------------------------------------- a chunk
    def chunk(self, toks, want_logits):
        e = self.E
        B = len(toks)
        ne = e.n_embd
        p0 = e.pos
        arr = np.array(toks, np.int32)
        cu.htod(self.TOK, arr.ctypes.data, 4 * B)
        cu.htod(e.d_hist + 4 * p0, arr.ctypes.data, 4 * B)
        e.L_(f"k_embed_rows<{e.tok_embd.type}>", B, 32, [U(e.embed_src), U(e.tok_embd.rb), U(self.TOK), U(self.X), ne])
        self.pre_on = B >= self.pre_min and os.environ.get("DUET_PREFETCH", "1") != "0" and self._pre_ready()
        if self.pre_on:
            self.pre_seq = [(y, y.idx) for y in e.L] + ([(e.Mh, e.n_layer)] if e.has_mtp and e.spec_on and e.Mh and not e.Mh.full else [])
            self.pre_idx = {l: i for i, (_, l) in enumerate(self.pre_seq)}
            self.pre_pos = {}
            self._prefetch(0)
        try:
            for y in e.L:
                self.layer(y, y.idx, self.X, B, p0)
                if e.cap_on and e.cap:
                    cu.dtod(e.cap + 4 * y.idx * ne, self.X + 4 * (B - 1) * ne, 4 * ne, stream=e.d.stream)
            cu.dtod(e.x, self.X + 4 * (B - 1) * ne, 4 * ne, stream=e.d.stream)
            if e.has_mtp and e.spec_on:
                self.mtp(toks, p0)
        finally:
            if self.pre_on:
                self.pre_on, self.pre_pos = False, {}
                e.d.sync(e.d.copy_stream)
        e.pos += B
        e.hist.extend(toks)
        if want_logits:
            e.rms(e.x, e.out_norm, e.xn, ne)
            e.mm(e.output, e.xn, e.logits)
        e.d.sync()
        e.logits_ok = bool(want_logits)
        e.sampled_key = None
        e.cur = ("logits",)

    def mtp(self, toks, p0):
        """MTP head cache for this chunk: rows (hidden at p, token at p+1), plus the pair(s) left from before."""
        e = self.E
        ne = e.n_embd
        srcs, nx = [], []
        start = p0
        if e.hprev_ok:
            if e.pending is not None:
                srcs += [e.MH2, e.MH2 + 4 * ne]; nx += [e.pending, toks[0]]; start = p0 - 2
            else:
                srcs += [e.MH2]; nx += [toks[0]]; start = p0 - 1
        elif p0 > 0:
            e.mtp_blank(p0 - 1)
        pre = len(srcs)
        R = pre + len(toks) - 1
        if R > 0:
            for i, sp in enumerate(srcs):
                cu.dtod(self.GX + 4 * i * ne, sp, 4 * ne, stream=e.d.stream)
            if len(toks) > 1:
                cu.dtod(self.GX + 4 * pre * ne, self.X, 4 * (len(toks) - 1) * ne, stream=e.d.stream)
            nx += list(toks[1:])
            arr = np.array(nx, np.int32)
            cu.htod(self.TOK, arr.ctypes.data, 4 * R)
            e.L_(f"k_embed_rows<{e.tok_embd.type}>", R, 32, [U(e.embed_src), U(e.tok_embd.rb), U(self.TOK), U(self.ME), ne])
            e.rms(self.ME, e.enorm, self.ME, ne, R)
            e.rms(self.GX, e.hnorm, self.MH, ne, R)
            e.L_("k_cat2", (ne + 255) // 256, 256, [U(self.ME), U(self.MH), U(self.MX), ne, R])
            self.q8(self.MX, 2 * ne, R)
            self.mmt(e.eh, self.XN, ne, R)
            cu.dtod(self.ME, self.XN, 4 * R * ne, stream=e.d.stream)
            self.layer(e.Mh, e.n_layer, self.ME, R, start, kv_only=True)
        B = len(toks)
        cu.dtod(e.MH2, self.X + 4 * (B - 1) * ne, 4 * ne, stream=e.d.stream)
        e.pending = None
        e.hprev_ok = True
