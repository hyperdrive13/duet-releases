"""Two or three conversations side by side: the places left in the four-row pass are filled with guesses.

Four rows cost little more than two (the shared weights are read once), so with two conversations each gets a guess for
its next token, with three the first one does. The pass checks them like spec.py does, and a right guess is a token for
nothing. Same text as without. Rows: a guessing conversation has two that follow each other, the others one each.

Between passes: `kept` holds, for every conversation of the last pass, where the hidden states of its newest tokens are
(rows of HID), `src` which buffer holds its recurrent state after a wrong guess (0: its own place). settle() brings the
states home; spec.py calls leave() before anything else uses the engine.

The draft layer guesses from its own cache, which needs a row for every token of the chat, also those written without
guessing. `run` keeps the hidden states of such tokens (RING) and fill() writes their rows 128 at a time, or when the
chat goes on another way; without it a chat that comes out of a shared pass guesses badly from then on."""
from __future__ import annotations

import ctypes as C
import os

import numpy as np

import cu
from dcore import U, lanes

TOK, OUT, POS, SL, MT, MP, DS, SRC = 0, 4, 8, 12, 16, 20, 24, 28      # ints in the meta block, four places each (SRC two)
META, BACK = 4 * 30, 4 * 8


class CrewGuess:
    def __init__(self, sp):
        e = self.E = sp.E
        self.sp, self.src, self.kept, self.tries, self.hits = sp, {}, {}, 0, 0
        self.HID = e._f(4 * e.n_embd)              # the last pass's rows
        self.h = e._f(4 * e.n_embd)                # those the draft layer needs, in its order
        self.H, self.M = cu.host_alloc(256), cu.malloc(256)
        cu.memset0(self.M, 256)
        self.mt = (C.c_int * 64).from_address(self.H)
        self.N = 128
        self.RING, self.run = e._f(e.nslots * (self.N + 1) * e.n_embd), {}      # slot: (position of its first row here, tokens that follow each row but the last)

    def settle(self):
        e = self.E
        for s, i in self.src.items():
            a, b = e.sp_list[i - 1]
            cu.dtod(e.ssm_pool + 4 * s * e.ssm_n, a, 4 * e.ssm_n, stream=e.d.stream); cu.dtod(e.conv_pool + 4 * s * e.conv_n, b, 4 * e.conv_n, stream=e.d.stream)
        if self.src:
            self.src = {}
            e.d.sync()

    def forget(self, s):
        """Conversation s is thrown away or replaced: nothing of it is brought home."""
        self.src.pop(s, None); self.kept.pop(s, None); self.run.pop(s, None)

    def _row(self, s, i):
        return self.RING + 4 * (s * (self.N + 1) + i) * self.E.n_embd

    def before(self, slots):
        """Before a pass (nothing is running): the hidden state of the newest token, where only the slot itself has it."""
        e = self.E
        for s in slots:
            r, p = self.run.get(s), e._slot_pos(s)
            if r and r[0] + len(r[1]) + 1 == p: continue
            self.run.pop(s, None)
            st = e.__dict__ if s == e.slot else e.slot_state[s] or {}
            if st.get("hprev_ok") and st.get("pending") is None and p > 0:
                cu.dtod(self._row(s, 0), e.mh2_pool + 16 * s * e.n_embd, 4 * e.n_embd, stream=e.d.stream)
                self.run[s] = (p - 1, [])

    def note(self, slots, toks):
        """After a pass without guesses: row j of HID is toks[j], read by slots[j]."""
        e = self.E; self.kept = {}
        for j, (s, t) in enumerate(zip(slots, toks)):
            p, r = e._slot_pos(s), self.run.get(s)
            if r and len(r[1]) >= self.N: self.fill(s); r = self.run[s]
            r = (r[0], r[1] + [int(t)]) if r else (p - 1, [])
            cu.dtod(self._row(s, len(r[1])), self.HID + 4 * j * e.n_embd, 4 * e.n_embd, stream=e.d.stream)
            self.run[s] = r; self.kept[s] = (p, [(j, int(t))])

    def fill(self, s):
        """The draft layer's keys and values for the tokens of s noted so far."""
        p0, toks = self.run[s]
        e, pf, ne, R = self.E, self.E.pf, self.E.n_embd, len(toks)
        if not R: return
        e.d.sync()
        arr = np.array(toks, np.int32); cu.htod(pf.TOK, arr.ctypes.data, 4 * R)
        e.L_(f"k_embed_rows<{e.tok_embd.type}>", R, 32, [U(e.embed_src), U(e.tok_embd.rb), U(pf.TOK), U(pf.ME), ne])
        e.L_("k_draft_in", R, 1024, [U(pf.ME), U(self._row(s, 0)), U(e.enorm.dev), U(e.out_norm.dev), U(e.hnorm.dev), U(pf.Q), U(pf.Dq), ne, e.eps])
        pf.mmt(e.eh, pf.ME, ne, R)
        was, pf.pre_on = (e.kc, e.vc), False
        e.kc, e.vc = e.kc_pool + s * e.kv_stride, e.vc_pool + s * e.kv_stride
        try: pf.layer(e.Mh, e.n_layer, pf.ME, R, p0, kv_only=True)
        finally: e.kc, e.vc = was
        cu.dtod(self._row(s, 0), self._row(s, R), 4 * ne, stream=e.d.stream)
        e.d.sync()
        self.run[s] = (p0 + R, [])

    def leave(self):
        """Everything where the rest of the engine expects it."""
        e = self.E
        self.settle()
        for s, (p0, toks) in list(self.run.items()):
            if p0 + len(toks) + 1 == e._slot_pos(s):
                self.fill(s)
                cu.dtod(e.mh2_pool + 16 * s * e.n_embd, self._row(s, 0), 4 * e.n_embd, stream=e.d.stream)
                now = dict(hprev_ok=True, pending=None)
                if s == e.slot: e.__dict__.update(now)
                else: e.slot_state[s].update(now)
        if self.run: e.d.sync()
        self.run, self.kept = {}, {}

    def able(self, slots):
        """How many of these conversations (in order) can guess in the next pass."""
        n, e = len(slots), self.E
        g = {2: 2, 3: 1}.get(n, 0)
        if not g or len(e.sp_list) < g or any(self.kept.get(s, (-1,))[0] != e._slot_pos(s) or e._slot_pos(s) + 3 >= e.ctx for s in slots[:g]):
            return 0
        return g

    # ------------------------------------------------------------------------------------------------ what goes into a graph
    def _draft(self, take, g):
        """The draft layer: rows 0 .. g-1 end in a guess, the ones after them only complete its cache."""
        e, ne, y, M, R = self.E, self.E.n_embd, self.E.Mh, self.M, len(take)
        for i, r in enumerate(take):
            cu.dtod(self.h + 4 * i * ne, self.HID + 4 * r * ne, 4 * ne, stream=e.d.stream)
        e.L_(f"k_embed_rows<{e.tok_embd.type}>", R, 32, [U(e.embed_src), U(e.tok_embd.rb), U(M + 4 * MT), U(e.MEB), ne])
        e.L_("k_draft_in", R, 1024, [U(e.MEB), U(self.h), U(e.enorm.dev), U(e.out_norm.dev), U(e.hnorm.dev), U(e.WQ), U(e.WD), ne, e.eps])
        e.mmn(e.eh, e.WQ, e.WD, e.MYB, ne, R)
        H, hd, nkv, big, BB = e.n_head, e.hd, e.n_kv, e.big, e.BB
        gq, off, dpos, sl = H // nkv, y.fi * e.ctx * e.kvpb, M + 4 * MP, M + 4 * DS
        e.L_("k_rms_q8_rows", R, 1024, [U(e.MYB), U(y.attn_norm.dev), U(e.XNB), U(e.WQ), U(e.WD), ne, e.eps])
        if not e._fw_set([(y.q, BB[0]), (y.k, BB[1]), (y.v, BB[2])], e.WQ, e.WD, big, R):
            for t, b in ((y.q, BB[0]), (y.k, BB[1]), (y.v, BB[2])): e.mmn(t, e.WQ, e.WD, b, big, R)
        e.L_("k_win_qkv", (H + nkv, R), 256, [U(BB[0]), U(BB[1]), U(BB[2]), big, U(y.qn.dev), U(y.kn.dev), U(e.RQ), U(e.RG), U(e.kc_pool + off), U(e.vc_pool + off),
                                              H, nkv, hd, e.rot, e.theta, U(dpos), e.eps, U(sl), U(e.kv_stride)])
        e._attn_crew(off, dpos, sl, 0, g, 1)
        X = e.MYB
        e.mmn(y.o, e.WQ, e.WD, X, ne, g, acc=True)
        e._ablate(e.n_layer, 1, X, g)
        if y.dense:
            e.rms(X, y.post_norm, e.XNB, ne, g); e._ffn(y, e.XNB, X, g)
        else:
            e.L_("k_rms_q8_rows", g, 1024, [U(X), U(y.post_norm.dev), U(e.XNB), U(e.WQ), U(e.WD), ne, e.eps])
            e._preq = True
            try: e._moe(y, e.n_layer, e.XNB, X, g)
            finally: e._preq = False
        sp, t = self.sp, e.output; G = lanes(t.type, ne); Rr = 32 // G
        for j in range(g):
            e.L_("k_rms_q8_rows", 1, 1024, [U(X + 4 * j * ne), U((e.shnorm or e.out_norm).dev), U(e.xn), U(e.XQ), U(e.XD), ne, e.eps])
            e.L_(f"k_mmvq<{t.type}>", (sp.n + 8 * Rr - 1) // (8 * Rr), 256, [U(0), U(sp.head), U(sp.rb), U(e.XQ), U(e.XD), 0, U(e.mlog), 0, ne, sp.n, G])
            e.L_("k_argmax1", 128, 256, [U(e.mlog), sp.n, U(e.am_v), U(e.am_i)])
            e.L_("k_argmax2m", 1, 32, [U(e.am_v), U(e.am_i), 128, U(sp.ids), U(M + 4 * (TOK + 2 * j + 1))])

    def _pass(self, slots, keys, g, take, K):
        """slots, keys: one for every row."""
        e, M, R = self.E, self.M, len(slots)
        cu.htod(M, self.H, META, stream=e.d.stream)
        self._draft(take, g)
        e._crew_body(slots, keys, R, K, M + 4 * TOK, M + 4 * POS, M + 4 * OUT, M + 4 * SL, [(0, g, 2)] + ([(2 * g, R - 2 * g, 1)] if R > 2 * g else []), M + 4 * SRC)
        cu.dtod(self.HID, e.XB, 4 * R * e.n_embd, stream=e.d.stream)
        cu.dtoh(self.H, M, BACK, stream=e.d.stream)

    # ------------------------------------------------------------------------------------------------ one pass
    def step(self, slots, toks, keys, tune, g):
        """The next tokens of each conversation, a list each (two where the guess was right). slots in rising order."""
        e, mt, n = self.E, self.mt, len(slots)
        if any(s not in slots[:g] for s in self.src): self.settle()
        poss = [e._slot_pos(s) for s in slots]
        for s, p in zip(slots, poss):
            if e.kv_elastic and p + 16 > e.kv_rooms[s]: e.kv_need(min(e.ctx, p + 16), s)
        # Before the pass: fill() works in the prompt buffers, and after a wrong guess those hold a conversation's only good state
        for j, s in enumerate(slots):
            r = self.run.get(s)
            if r and (len(r[1]) >= len(self.kept[s][1]) if j < g else len(r[1]) >= self.N):      # a guessing one: tokens from passes without a guess
                self.settle(); self.fill(s)
        at, rows = [], []                                # first row of each conversation; conversation of each row
        for j in range(n):
            at.append(len(rows)); rows += [j] * (2 if j < g else 1)
        for r, j in enumerate(rows):
            mt[TOK + r], mt[POS + r], mt[SL + r] = int(toks[j]), poss[j] + r - at[j], slots[j]
        take, more = [], []
        for j in range(g):
            have = self.kept[slots[j]][1]                # (row, token read in that row), oldest first
            take.append(have[-1][0]); mt[MT + j], mt[MP + j], mt[DS + j] = int(toks[j]), poss[j] - 1, slots[j]
            if len(have) > 1: more.append((have[0][0], have[1][1], poss[j] - 2, slots[j]))
            # never two graphs' worth of snapshots mixed up: conversation j writes snapshot j, so it must also read from there
            if self.src.get(slots[j], j + 1) != j + 1: self.settle()
        for i, (r, t, p, s) in enumerate(more):
            take.append(r); mt[MT + g + i], mt[MP + g + i], mt[DS + g + i] = t, p, s
        for j in range(2): mt[SRC + j] = 1 if j < g and self.src.get(slots[j]) else 0
        K = e._crew_k(keys)
        e.attn_long = e.attn_mode(max(poss) + 1)
        rk = [keys[j] for j in rows]
        graph = e._crew_graph(("guess", tuple(slots), tuple(keys), tuple(take), max(1, int(e.attn_long))), lambda: self._pass([slots[j] for j in rows], rk, g, take, K))
        graph.run()
        e.d.sync()

        def pick(r):
            k = keys[rows[r]]; t = 4 * r * 128 * K
            return int(mt[OUT + r]) if k[0] else e._finish(e.h_cv + t, e.h_ci + t, k[1], *tune[rows[r]], stride_k=K)
        out, kept, src = [], {}, {}
        for j, s in enumerate(slots):
            r = at[j]; b = [pick(r)]; read = [int(toks[j])]; have = [(r, read[0])]
            if j < g:
                self.tries += 1; e.spec_tries += 1
                if b[0] == int(mt[TOK + r + 1]):
                    self.hits += 1; e.spec_hits += 1
                    read.append(b[0]); have.append((r + 1, b[0])); b.append(pick(r + 1))
                else: src[s] = j + 1
            e._crew_read(s, read)
            kept[s] = (poss[j] + len(read), have)
            out.append(b)
            self.sp.seen(read)
        for s in slots[:g]:                              # their rows were written in the pass, the newest ones are in the next
            p, have = kept[s]
            for i, (r, _) in enumerate(have): cu.dtod(self._row(s, i), self.HID + 4 * r * e.n_embd, 4 * e.n_embd, stream=e.d.stream)
            self.run[s] = (p - len(have), [t for _, t in have[1:]])
        if g < n:
            rest = {s: kept[s] for s in slots[g:]}
            for s, (p, have) in rest.items():
                r = self.run.get(s)
                r = (r[0], r[1] + [have[0][1]]) if r else (p - 1, [])
                cu.dtod(self._row(s, len(r[1])), self.HID + 4 * have[0][0] * e.n_embd, 4 * e.n_embd, stream=e.d.stream)
                self.run[s] = r
        self.kept, self.src = kept, src
        e._crew_count(sum(len(h) for _, h in kept.values()))
        return out


def make(sp):
    e = sp.E
    if not sp.ok or not e.crew_ok() or not e.spec_on or os.environ.get("DUET_CREW_GUESS", "1") == "0" or not e._sp_rows(2):
        return False
    return CrewGuess(sp)
