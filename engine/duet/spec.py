"""Guess and check in one graph: the draft layer guesses 1 to 3 tokens, the model checks them all in one pass of 2 to 4
rows, and the longest run it agrees with is kept. Same text as without guessing.

What makes extra rows cheap here:
- every launch handles all rows (dcore.py _layer_rows)
- the tokens kept last time enter the draft layer's cache at the start of the next pass, inside the same graph; of these
  rows only keys and values are computed
- a wrong guess copies nothing: the checked rows leave the recurrent state after every row in a buffer of its own, and the
  next pass reads the right one (`src`)
- the draft head scores a short list of tokens: the ones this owner's texts really use (counted, kept per model), not
  the first ones of the vocabulary. A token outside it can never be guessed, only written.

Between passes: E.pos tokens are in; `pend` holds the kept tokens whose draft-cache rows are still to be written (their
hidden states are in MH2), `src` says which buffer holds the recurrent state (0 = its own place). `settle` puts both in
order for everything else that uses the engine."""
from __future__ import annotations

import ctypes as C
import os
import time

import numpy as np

import cu
from dcore import QQ, U, lanes

TOK, POS, OUT, MT, MP, CP, SRC = 0, 8, 16, 24, 32, 40, 48     # ints in the meta block, eight places each
META, BACK = 4 * 49, 4 * 24                                   # bytes that go to the card, and that come back


class NoSpec:
    """Stands in where this way of guessing does not apply."""
    ok = False

    def __getattr__(self, name):
        return lambda *a, **k: None


class Spec:
    def __init__(self, E):
        self.E, self.ok, self.pend, self.src, self.kmax, self.crew = E, False, [], 0, 3, None
        e = E
        if not (e.has_mtp and e.family == "q35" and os.environ.get("DUET_SPEC2", "1") != "0" and getattr(e, "hc", 0) == 0):
            return
        t = e.output
        if t.type not in QQ or e.eh.type not in QQ or not e.Mh.full or not all(e._rows_ok(y, 1) for y in e.L + [e.Mh]) or e.tok_embd.type not in (0, 1, 30, 8, 12, 13, 14):
            return
        f = e._f
        self.H, self.M = cu.host_alloc(256), cu.malloc(256)
        cu.memset0(self.M, 256)
        self.mt = (C.c_int * 64).from_address(self.H)
        self.CV, self.CI = f(4 * 128 * e.KMAXC), cu.malloc(4 * 4 * 128 * e.KMAXC)
        self.HV, self.HI = cu.host_alloc(4 * 4 * 128 * e.KMAXC), cu.host_alloc(4 * 4 * 128 * e.KMAXC)
        # the short list and its rows of the output matrix, next to each other
        n = int(os.environ.get("DUET_DRAFT_LIST", "16384") or 0)
        self.n = min(e.n_vocab, n if n > 0 else e.n_vocab)
        self.rb = t.rb
        self.used, self.new, self.unsaved = np.zeros(e.n_vocab, np.int64), 0, 0
        p = e._profile_path(); self.file = p.with_name(p.name.replace(".experts.npy", ".tokens.npy"))
        try:
            c = np.load(self.file)
            if c.shape == self.used.shape: self.used = c.astype(np.int64)
        except Exception:  # noqa: BLE001
            pass
        if self.n < e.n_vocab:
            self.head, self.ids = cu.malloc(self.n * self.rb), cu.malloc(4 * self.n)
            self._list()
        else:
            self.head, self.ids, self.inlist = t.dev, 0, np.ones(e.n_vocab, bool)
        self.stat = {}                     # "copy" -> [seconds, tokens], forgetting slowly
        # how often guess 1, 2, 3 is right on this text (guess 2 only counts when 1 was right), and what a pass costs
        self.right, self.sec = [0.75, 0.65, 0.6], {1: None, 2: None, 3: None}
        self.step = 0
        self.ok = True
        e.notes.append(f"up to {self.kmax} drafts a pass, {self.n} tokens in the draft list")

    # ------------------------------------------------------------------------------------------------ the short list
    def _list(self):
        """The most used tokens; places left go to the lowest numbers (the most common pieces of the vocabulary)."""
        e = self.E
        order = np.argpartition(-(self.used * e.n_vocab + np.arange(e.n_vocab)[::-1]), self.n - 1)[: self.n]
        ids = np.sort(order).astype(np.int32)
        self.inlist = np.zeros(e.n_vocab, bool); self.inlist[ids] = True
        cu.htod(self.ids, ids.ctypes.data, ids.nbytes)
        e.L_("k_gather_rows", self.n, 256, [U(e.output.dev), U(self.rb), U(self.ids), U(self.head)])
        e.d.sync()
        self.new = 0

    def seen(self, toks):
        """Counts tokens read or written; the list follows when enough of them are missing from it."""
        a = np.asarray(toks, np.int64)
        np.add.at(self.used, a, 1)
        self.unsaved += len(a)
        self.new += int((~self.inlist[a]).sum())

    def refresh(self):
        """At the start of a reply (nothing is running)."""
        if self.ok and self.unsaved > 4000: self.save()
        if self.ok and self.n < self.E.n_vocab and self.new:
            self._list()

    def save(self):
        if self.ok:
            self.unsaved = 0
            try: self.file.parent.mkdir(parents=True, exist_ok=True); np.save(self.file, self.used)
            except OSError: pass

    # ------------------------------------------------------------------------------------------------ leaving the fast lane
    def forget(self):
        self.pend, self.src = [], 0
        if self.crew: self.crew.forget(self.E.slot)

    def settle(self, crew=True):
        """Everything where the rest of the engine expects it: recurrent state home, draft cache complete."""
        e = self.E
        if crew and self.crew: self.crew.leave()
        if self.src:
            a, b = e.sp_list[self.src - 1]
            cu.dtod(e.ssm, a, 4 * e.ssm_n, stream=e.d.stream); cu.dtod(e.convst, b, 4 * e.conv_n, stream=e.d.stream)
            self.src = 0
        if self.pend:
            n = len(self.pend); m = self.mt
            for i, t in enumerate(self.pend): m[MT + i], m[MP + i] = t, e.pos - n - 1 + i
            cu.htod(self.M, self.H, META, stream=e.d.stream)
            self._draft_rows(n, keys_only=True)
            cu.dtod(e.MH2, e.MH2 + 4 * n * e.n_embd, 4 * e.n_embd, stream=e.d.stream)
            self.pend = []
        e.d.sync()

    # ------------------------------------------------------------------------------------------------ what goes into a graph
    def _embed(self, at, out, rows):
        e = self.E
        e.L_(f"k_embed_rows<{e.tok_embd.type}>", rows, 32, [U(e.embed_src), U(e.tok_embd.rb), U(self.M + 4 * at), U(out), e.n_embd])

    def _draft_rows(self, R, keys_only=False, chain=0):
        """The draft layer over R pairs (hidden state, next token): keys and values of all, the last one's output.
        chain > 0: one more guess, the layer's own output stands in for the model's hidden state."""
        e, ne, y = self.E, self.E.n_embd, self.E.Mh
        if chain:
            self._embed(TOK + chain, e.MEB, 1); h, w1, dpos = self.tail, e.shnorm or e.out_norm, self.M + 4 * (CP + chain - 1)
        else:
            self._embed(MT, e.MEB, R); h, w1, dpos = e.MH2, e.out_norm, self.M + 4 * MP
        e.L_("k_draft_in", R, 1024, [U(e.MEB), U(h), U(e.enorm.dev), U(w1.dev), U(e.hnorm.dev), U(e.WQ), U(e.WD), ne, e.eps])
        e.mmn(e.eh, e.WQ, e.WD, e.MYB, ne, R)
        H, hd, nkv, big, BB = e.n_head, e.hd, e.n_kv, e.big, e.BB
        gq, off, j = H // nkv, y.fi * e.ctx * e.kvpb, R - 1
        e.L_("k_rms_q8_rows", R, 1024, [U(e.MYB), U(y.attn_norm.dev), U(e.XNB), U(e.WQ), U(e.WD), ne, e.eps])
        kv = [(y.k, BB[1]), (y.v, BB[2])]                   # one launch when the shapes allow it: q of every row, only the last is used
        if not e._fw_set(kv if keys_only else [(y.q, BB[0])] + kv, e.WQ, e.WD, big, R):
            e.mmn(y.k, e.WQ, e.WD, BB[1], big, R); e.mmn(y.v, e.WQ, e.WD, BB[2], big, R)
            if not keys_only:
                e.mmn(y.q, e.WQ + j * ne, e.WD + 4 * j * (ne // 32), BB[0] + 4 * j * big, big, 1)
        e.L_("k_win_qkv", (H + nkv, R), 256, [U(BB[0]), U(BB[1]), U(BB[2]), big, U(y.qn.dev), U(y.kn.dev), U(e.RQ), U(e.RG), U(e.kc + off), U(e.vc + off), H, nkv, hd, e.rot, e.theta, U(dpos), e.eps, U(0), U(0)])
        if keys_only:
            return
        x = e.MYB + 4 * j * ne
        ch, ns = e.attn_shape()
        e.L_(e.attn_kernel(gq, ch, 1), (nkv, ns), 256, [U(e.RQ + 4 * j * H * hd), U(e.kc + off), U(e.vc + off), U(e.rows_po), U(e.rows_ml), nkv, ns, 1.0 / hd ** 0.5, U(dpos + 4 * j)] + e.attn_own())
        e.L_(e.attn_kernel(), (H, 1), hd, [U(e.rows_po), U(e.rows_ml), U(e.RG + 4 * j * H * hd), ns, gq, H, hd, U(dpos + 4 * j), ch, 1, U(e.WQ), U(e.WD)])
        e.mmn(y.o, e.WQ, e.WD, x, ne, 1, acc=True)
        e._ablate(e.n_layer, 1, x, 1)
        if y.dense:
            e.rms(x, y.post_norm, e.XNB, ne, 1)
            e._ffn(y, e.XNB, x, 1)
        else:
            e.L_("k_rms_q8_rows", 1, 1024, [U(x), U(y.post_norm.dev), U(e.XNB), U(e.WQ), U(e.WD), ne, e.eps])
            e._preq = True
            try: e._moe(y, e.n_layer, e.XNB, x, 1)
            finally: e._preq = False
        self.tail = x
        # its guess: the best token of the short list
        t = e.output; G = lanes(t.type, ne); Rr = 32 // G
        e.L_("k_rms_q8_rows", 1, 1024, [U(x), U((e.shnorm or e.out_norm).dev), U(e.xn), U(e.XQ), U(e.XD), ne, e.eps])
        e.L_(f"k_mmvq<{t.type}>", (self.n + 8 * Rr - 1) // (8 * Rr), 256, [U(0), U(self.head), U(self.rb), U(e.XQ), U(e.XD), 0, U(e.mlog), 0, ne, self.n, G])
        e.L_("k_argmax1", 128, 256, [U(e.mlog), self.n, U(e.am_v), U(e.am_i)])
        e.L_("k_argmax2m", 1, 32, [U(e.am_v), U(e.am_i), 128, U(self.ids), U(self.M + 4 * (TOK + chain + 1))])

    def _check(self, R, key):
        """The model over R rows; every row's best candidates go to the host."""
        e, ne, V, M = self.E, self.E.n_embd, self.E.n_vocab, self.M
        e.L_("k_hist_win", 1, 32, [U(e.d_hist), U(M), U(M + 4 * POS), R])
        self._embed(TOK, e.XB, R)
        for y in e.L:
            e._layer_rows(y, y.idx, e.XB, R, M + 4 * POS, True, src=M + 4 * SRC)
        cu.dtod(e.MH2, e.XB, 4 * R * ne, stream=e.d.stream)
        e.L_("k_rms_q8_rows", R, 1024, [U(e.XB), U(e.out_norm.dev), U(e.XNB), U(e.WQ), U(e.WD), ne, e.eps])
        e.mmn(e.output, e.WQ, e.WD, e.LB, V, R)
        greedy, K, rep, win = key
        if rep > 1.0 and win > 0:
            for j in range(R): e.L_("k_rep", 1, 1, [U(e.LB + 4 * j * V), U(e.d_hist), U(M + 4 * (POS + j)), win, float(rep)])
        if greedy:
            for j in range(R):
                e.L_("k_argmax1", 128, 256, [U(e.LB + 4 * j * V), V, U(e.am_v), U(e.am_i)])
                e.L_("k_argmax2", 1, 32, [U(e.am_v), U(e.am_i), 128, U(M + 4 * (OUT + j))])
        else:
            e.L_("k_topk_rows", (128, R), 256, [U(e.LB), V, K, U(self.CV), U(self.CI)], shmem=4 * ((V + 127) // 128))
            cu.dtoh(self.HV, self.CV, 4 * R * 128 * K, stream=e.d.stream); cu.dtoh(self.HI, self.CI, 4 * R * 128 * K, stream=e.d.stream)
        cu.dtoh(self.H, M, BACK, stream=e.d.stream)

    # ------------------------------------------------------------------------------------------------ one pass
    def _key(self, given, n, k, key):
        return ("spec2", given, n, k, key, max(1, int(self.E.attn_long)), len(self.E.sp_list))

    def prepare(self, key):
        """Captures the graphs of short and middling chats for these sampler settings: 25 ms each, not in a reply."""
        e = self.E
        if not self.ok: return
        ks = [e.mtp_k_fixed] if e.mtp_k_fixed else [1, 2, 3]
        if not e._sp_rows(max(ks)): return
        for mode in (1, 2):
            for k in ks:
                for n in range(1, max(ks) + 2):
                    e.attn_long, e._nsnap = mode, max(1, k)
                    self._graph(self._key(False, n, k, key), lambda: self._pass(n, k, key))

    def _pass(self, n, k, key, given=False):
        """All of one pass, launched on the stream (captured into a graph)."""
        cu.htod(self.M, self.H, META, stream=self.E.d.stream)
        self._draft_rows(n, keys_only=given)
        if not given:
            for s in range(1, k): self._draft_rows(1, chain=s)
        self._check(k + 1, key)

    def _graph(self, gk, body):
        e = self.E
        g = e.graphs.get(gk)
        if g is not None:
            return g, False
        e.d.sync()
        g = cu.Graph(e.d.stream); g.begin()
        try:
            body(); g.end()
        except Exception:
            try: g.end()
            except Exception: pass  # noqa: BLE001
            raise
        e.graphs[gk] = g
        return g, True

    def _run(self, a, k, key, temp, top_p, min_p, out, given=None, trial=False):
        e, m = self.E, self.mt
        t0 = time.perf_counter()
        p, R, n = e.pos, k + 1, len(self.pend) + 1
        m[TOK] = a
        for j in range(R): m[POS + j] = p + j
        for i, t in enumerate(self.pend + [a]): m[MT + i], m[MP + i] = t, p - n + i
        for s in range(1, k): m[CP + s - 1] = p + s - 1
        for j, t in enumerate(given or []): m[TOK + 1 + j] = t
        m[SRC] = self.src
        e.win_key, e._nsnap, e.attn_long = key, max(1, k), e.attn_mode(p + k)
        body = lambda: self._pass(n, k, key, bool(given))
        g, fresh = self._graph(self._key(bool(given), n, k, key), body)
        g.run()
        e.d.sync()
        toks = [int(m[TOK + j]) for j in range(R)]
        greedy, K = key[0], key[1]
        i = 0
        while True:
            b = int(m[OUT + i]) if greedy else e._finish(self.HV + 4 * i * 128 * K, self.HI + 4 * i * 128 * K, K, temp, top_p, min_p)
            if not 0 <= b < e.n_vocab:
                raise RuntimeError("the model's output is not a number any more (damaged state)")
            if i < k and b == toks[i + 1]:
                i += 1
                continue
            break
        if given: e.lk_tries, e.lk_hits, e.lk_tok = e.lk_tries + k, e.lk_hits + i, e.lk_tok + i + 1
        else: e.spec_tries, e.spec_hits = e.spec_tries + k, e.spec_hits + i
        kept = toks[: i + 1]
        self.pend, self.src = kept[1:], 0 if i == k else i + 1        # the state after row i: snapshot i, or home after the last
        e.hist += kept
        e.pos = p + i + 1
        e.pending, e.hprev_ok, e.forced, e.cur, e.logits_ok = None, True, b, ("row", i), False
        self.seen(kept)
        if not fresh:                                  # a pass with a graph capture says nothing about its cost
            t = time.perf_counter() - t0
            if given: s = self.stat.setdefault("copy", [0.0, 0.0]); s[0] = s[0] * 0.97 + t; s[1] = s[1] * 0.97 + i + 1
            elif self.sec[k] is None: self.sec[k] = t
            elif trial: self.sec[k] += 0.3 * (min(t, 3 * self.sec[k]) - self.sec[k])
            else:                                      # what makes this pass slower (a longer chat) does it to the others too
                was = self.sec[k]; self.sec[k] += 0.05 * (min(t, 3 * was) - was)
                for q in self.sec:
                    if q != k and self.sec[q]: self.sec[q] *= self.sec[k] / was
        if not given:
            for j in range(min(i + 1, k)): self.right[j] += 0.06 * ((1.0 if j < i else 0.0) - self.right[j])
        e.ntok = getattr(e, "ntok", 0) + i + 1
        if e.ntok % e.adapt_every < i + 1:
            e.adapt()
        for j, t in enumerate(kept): out[j] = t
        return i + 1

    def report(self):
        """For the health page: milliseconds a pass with 1, 2, 3 guesses, and how often each guess is right after the one before."""
        return {"pass_ms": {k: round(1e3 * v, 2) for k, v in self.sec.items() if v}, "right": [round(r, 2) for r in self.right], "passes": self.step}

    def _cost(self, k):
        """Seconds a token: copying as measured; guessing from the cost of a pass and how often each guess is right."""
        if k == "copy":
            s = self.stat.get(k)
            return s[0] / s[1] if s and s[1] >= 12 else None
        if self.sec[k] is None: return None
        n, p = 1.0, 1.0
        for r in self.right[:k]: p *= r; n += p
        return self.sec[k] / n

    def run(self, a, key, temp, top_p, min_p, out):
        """Picks how to guess (the way that has been cheapest a token on this text) and does one pass."""
        e = self.E
        self.step += 1
        if self.crew: self.crew.leave()
        ks = [k for k in ([e.mtp_k_fixed] if e.mtp_k_fixed else [1, 2, 3]) if k <= self.kmax] or [1]
        known = {k: self._cost(k) for k in ks}
        k = next((k for k in ks if known[k] is None), None)
        trial = False
        if k is None:
            k = min(ks, key=lambda q: known[q])
            if len(ks) > 1 and self.step % 24 == 0:      # every choice is tried again now and then
                q = ks[(self.step // 24) % len(ks)]; trial, k = q != k, q
        if e.lk_on and e.pos + 4 < e.ctx:                 # text copied from earlier: guess it from there
            lc, mc = self._cost("copy"), self._cost(k)
            if lc is None or mc is None or lc < mc or self.step % 64 == 0:
                d = e.lookup_drafts(a)
                if d and e._sp_rows(len(d)):
                    return self._run(a, len(d), key, temp, top_p, min_p, out, given=d)
        if not e._sp_rows(k):                             # no VRAM for that many copies of the state: not asked again
            self.kmax = k = max(1, len(e.sp_list))
        return self._run(a, k, key, temp, top_p, min_p, out, trial=trial)
