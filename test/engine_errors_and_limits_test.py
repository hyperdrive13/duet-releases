"""Without a graphics card: what happens at the context limit, when VRAM for the window runs out, after an engine error, and
when the prompt buffers hold a conversation's only good state. The real engine code with stand-ins for the GPU calls."""
import ctypes as C
import os
import sys
import threading
import time
import types
import unittest
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine" / "duet"))

cu = types.ModuleType("cu"); KEEP = []; TOP = [1 << 30]


class Any:
    def __getattr__(self, n): return Any()
    def __call__(self, *a, **k): return 0


def malloc(n):
    p = TOP[0]; TOP[0] += (int(n) + 255) & ~255
    return p


def host_alloc(n):
    b = (C.c_ubyte * int(n))(); KEEP.append(b)
    return C.addressof(b)


class Pages:
    page = 2 << 20
    def __init__(self, d, size): self.n = max(1, -(-int(size) // self.page)); self.base = malloc(self.n * self.page); self.have = {}
    def create(self): return 1
    def put(self, i, h): self.have[i] = h
    def take(self, i): return self.have.pop(i)
    def free(self): self.have = {}


class Dev:
    stream = ctx = 0
    def sync(self, *a): pass


cu.__dict__.update(CudaError=type("CudaError", (RuntimeError,), {}), U64=C.c_uint64, u64=C.c_uint64, HAS_PAGES=True, drv=Any(), malloc=malloc, host_alloc=host_alloc,
                   Pages=Pages, Graph=Any, Device=Any, Module=Any)
for _n in "memset0 dtod htod dtoh free ck launch host_register".split(): setattr(cu, _n, lambda *a, **k: 0)
sys.modules["cu"] = cu
import core, crewguess, dcore, q4  # noqa: E402,E401


class Core:
    think_default = add_bos = spec = busy = False
    bos = think_close = think_open = None
    rep_window, think_budget, stops = 64, 100, set()
    _eval, _prime_plan, _snap_live, think_preopen = (getattr(core.DuetCore, n) for n in ("_eval", "_prime_plan", "_snap_live", "think_preopen"))

    def __init__(self, lib, ctx):
        self.lib, self.ctx, self.live, self.ckpt, self.slots, self.dropped = lib, ctx, [], [], {}, 0
        self.slot_stats = dict(hits_ram=0, hits_ssd=0, misses=0, reused_tokens=0)
        self.tok = types.SimpleNamespace(special={}, encode=lambda t: [int(x) for x in t.split()], piece_bytes=lambda t: b"%d " % t)

    def render(self, turns, think): return turns
    def _drop_slots(self): self.dropped += 1


class Lib(dcore.Lib):
    """Slots and positions like the engine's; gpu[s]: the tokens the state of slot s has read."""
    def __init__(self, E): self.E, self.gpu = E, {s: [] for s in range(E.nslots)}

    def _dc_activate(self, k):
        E = self.E; E.slot_state[E.slot] = dict(pos=E.pos, hist=E.hist); E.slot = k; st = E.slot_state[k] or dict(pos=0, hist=[])
        E.pos, E.hist = st["pos"], st["hist"]
        return 0

    def _dc_eval(self, a, n, w):
        t = list(a)[:n]; self.E.pos += n; self.E.hist = self.E.hist + t; self.gpu[self.E.slot] += t
        return self.E.pos

    def _dc_reset(self): self.E.pos, self.E.hist = 0, []; self.gpu[self.E.slot].clear(); return 0
    def _dc_sample(self, *a): time.sleep(.002); return 1      # slow enough that the other request joins
    def _dc_sample_cur(self, *a): return 1
    def _dc_slot_save(self, i): return 1
    def _dc_multi_guess(self, *a): return dcore.Lib._dc_multi_guess(self, *a) if isinstance(self.E, q4.Q4) else None


def ask_all(S, prompts, span):
    got = {}
    def one(i, toks):
        try: got[i] = S.submit(" ".join(map(str, toks)), {"span": span[i], "heat": 0.7}, lambda p: None)
        except Exception as e: got[i] = str(e)  # noqa: BLE001
    ts = [threading.Thread(target=one, args=x) for x in enumerate(prompts)]
    [t.start() for t in ts]; [t.join(20) for t in ts]
    return got


class Limits(unittest.TestCase):
    def test_qwen4_chat_at_its_limit_leaves_the_others_alone(self):
        E = q4.Q4.__new__(q4.Q4)
        E.__dict__.update(d=Dev(), ctx=64, nslots=4, slot=0, pos=0, hist=[], slot_state=[dict(pos=0, hist=[]) for _ in range(4)], spec_on=True, has_mtp=True, kv_elastic=False)
        E.share_ok = lambda: True; E.skey = lambda *a: (True, 0, 1.0, 0); E._sp_rows = lambda n: True
        real, seen = E.share_step, []

        class Past(Exception): pass

        def share(slots, toks, keys, tune, guess=True):
            def stop(_p): raise Past
            E.attn_mode = stop                       # the real code up to the pass itself
            E.mG = (C.c_int * 64)()
            try: real(slots, toks, keys, tune, guess)
            except Past: seen.append((max(E._slot_pos(s) for s in slots), E.mG[8 + 1] - E.mG[8] == 1 and E.mG[48] == E.mG[49]))
            for s in slots: E._st(s)["pos"] += 1
            return [[1] for _ in slots]
        E.share_step = share
        S = core.SlotScheduler(Core(Lib(E), 64))
        got = ask_all(S, [[2] * 50, [3] * 5], [1000, 40])
        self.assertEqual([type(got[i]) for i in (0, 1)], [tuple, tuple], got)
        self.assertGreaterEqual(max(p for p, _ in seen), 61)
        self.assertTrue(all(not guessed for p, guessed in seen if p + 3 >= 64))
        self.assertTrue(any(guessed for p, guessed in seen))

    def test_qwen4_plain_pass_asks_for_room(self):
        E = q4.Q4.__new__(q4.Q4); asked = []
        E.__dict__.update(ctx=32768, nslots=2, slot=0, pos=4030, hist=[], slot_state=[None, dict(pos=10)], kv_elastic=True, kv_rooms=[4032, 4032], RW=8, n_embd=8, n_vocab=9, d_mmeta=0, hc=1,
                          ple_table=None, h_mmeta=host_alloc(256))
        E.kv_need = lambda end, s: asked.append((end, s))
        def stop(_p): raise StopIteration
        E.attn_mode = stop
        with self.assertRaises(StopIteration): E.step_multi([0, 1], [5, 6], (True, 0, 1.0, 0), 0, 1, 0)
        self.assertEqual(asked, [(4046, 0)])


class Window(unittest.TestCase):
    def engine(self, ctx, gb):
        E = dcore.Engine.__new__(dcore.Engine); S = 4
        E.__dict__.update(d=Dev(), ctx=ctx, nslots=S, slot=0, pos=0, hist=[], slot_state=[None] * S, n_full=11, n_kv=2, kvpb=520, n_exp=256, xpg=None, notes=[], spg=None, cold_pool=True, slot_off={},
                          sizes=[], counts=[], pool=0, cpu=None, sp=types.SimpleNamespace(crew=None))
        E.reset = lambda: E.__dict__.update(pos=0, hist=[])
        E._mv_end = lambda wait=False: None
        E.kv_stride = 11 * ctx * 520; E._kv_alloc(S)
        one, total = len(E._kv_missing(ctx, 0)), int(gb * 2**30)
        E.kv_tail = min(S * one, max(one, int(total * .35) // Pages.page))
        x = E.xpg = Pages(None, total); E.xpg_end = x.n
        for i in range(x.n - E.kv_tail, x.n): x.put(i, 1)
        E._pool_done = lambda: None
        E._pool_back = lambda back: [(x.put(E.xpg_end, pg.take(i)), setattr(E, "xpg_end", E.xpg_end + 1)) for pg, i in back]
        def give(miss):
            if len(miss) > len(x.have): raise RuntimeError("context window: not enough movable VRAM")
            for pg, i in miss: E.xpg_end -= 1; pg.put(i, x.take(E.xpg_end))
        E._pool_give = give
        return E

    def test_ended_chats_give_their_window_back(self):
        for ctx, gb, n in ((262144, 20, 220000), (131072, 6, 60000), (32768, 5, 32000)):
            E = self.engine(ctx, gb); lib = Lib(E)
            c = Core(lib, ctx); S = core.SlotScheduler(c)
            real = lib._dc_eval
            lib._dc_eval = lambda a, k, w, real=real, E=E: (E.kv_need(min(E.ctx, E.pos + k + 16)), real(a, k, w))[1]
            for i in range(7):
                got = ask_all(S, [[i + 2] * n], [1])
                self.assertIsInstance(got[0], tuple, f"ctx {ctx}, chat {i}: {got[0]}")
            for s in range(4):                      # what the scheduler believes is what the engine holds
                live = c.live if s == S.cur else S.live[s]
                self.assertEqual(len(live), E._slot_pos(s))
                if live: self.assertGreaterEqual(E.kv_rooms[s], len(live))

    def test_running_chats_keep_theirs(self):
        E = self.engine(262144, 20); S = core.SlotScheduler(Core(Lib(E), 262144))
        S.free = []
        E.kv_need(100000, 0); E.pos = 100000
        E.kv_need(100000, 1); E.slot_state[1] = dict(pos=100000)
        with self.assertRaises(RuntimeError):
            for s in (2, 3): E.kv_need(262144, s); E.slot_state[s] = dict(pos=262000)
        self.assertGreaterEqual(min(E.kv_rooms[:2]), 100000)


class Errors(unittest.TestCase):
    def run_with(self, text):
        E = dcore.Engine.__new__(dcore.Engine); E.__dict__.update(d=Dev(), nslots=2, slot=0, pos=0, hist=[], slot_state=[None, None])
        lib = Lib(E); c = Core(lib, 4096); S = core.SlotScheduler(c); n = [0]

        def multi(k, sl, tk, samps, out):
            n[0] += 1
            for i in range(k): lib.gpu[sl[i]].append(tk[i])      # the pass moves every state on ...
            if n[0] == 5: raise RuntimeError(text)                # ... then the answer of one row is bad: nobody's position moved
            for i in range(k):
                if sl[i] == E.slot: E.pos += 1
                else: E.slot_state[sl[i]]["pos"] += 1
                out[i] = 1
            return 0
        lib._dc_multi_mixed = multi
        got = ask_all(S, [[2] * 6, [3] * 6], [500, 500])
        self.assertEqual(got, {0: text, 1: text})
        for s in (0, 1):
            live = c.live if s == S.cur else S.live[s]
            self.assertEqual((len(live), E._slot_pos(s), len(lib.gpu[s])), (0, 0, 0))
        got = ask_all(S, [[2] * 6 + [1, 1, 9]], [1])             # the chat goes on: read from its start
        self.assertIsInstance(got[0], tuple)
        self.assertIn([2] * 6 + [1, 1, 9], [v[:9] for v in lib.gpu.values()])
        return c.dropped

    def test_states_start_afresh_after_an_error(self): self.assertEqual(self.run_with("some engine error"), 0)
    def test_a_damaged_state_is_not_kept(self): self.assertEqual(self.run_with("the model's output is not a number any more"), 1)


class Guess(unittest.TestCase):
    def go(self, slots, run, kept, g, src=None):
        ev, cg, pos = [], crewguess.CrewGuess.__new__(crewguess.CrewGuess), {s: kept[s][0] for s in slots}
        e = types.SimpleNamespace(slot=0, nslots=4, ctx=32768, kv_elastic=False, n_embd=8, d=Dev(), sp_list=[(1, 1)] * 3, spec_tries=0, spec_hits=0, ssm_n=1, conv_n=1, ssm_pool=0, conv_pool=0)
        e._slot_pos, e._crew_k, e.attn_mode, e._crew_count = (lambda s: pos[s]), (lambda k: 0), (lambda p: 1), (lambda n: 0)
        e._crew_read = lambda s, t: pos.__setitem__(s, pos[s] + len(t))
        cg.__dict__.update(E=e, mt=(C.c_int * 64)(), N=128, tries=0, hits=0, HID=0, RING=0, sp=types.SimpleNamespace(seen=lambda t: 0), kept=kept, src=src or {}, run=run)

        def ran(): cg.mt[4], cg.mt[1], cg.mt[6], cg.mt[7] = 11, 99, 22, 33; ev.append("pass")
        e._crew_graph = lambda k, b: types.SimpleNamespace(run=ran)

        def fill(s): ev.append(("fill", s, dict(cg.src))); p, t = cg.run[s]; cg.run[s] = (p + len(t), [])
        cg.fill = fill
        cg.step(slots, [7] * len(slots), [(True, 0, 1.0, 0)] * len(slots), [(0, 1, 0)] * len(slots), g)
        for s in slots: self.assertEqual(cg.run[s][0] + len(cg.run[s][1]) + 1, pos[s])
        return ev, cg

    def test_buffers_are_not_written_over_a_kept_state(self):
        ev, cg = self.go([0, 1, 2], {0: (499, []), 1: (599 - 128, [1] * 128), 2: (696, [1] * 3)}, {0: (500, [(0, 5)]), 1: (600, [(1, 5)]), 2: (700, [(2, 5)])}, 1, {0: 1})
        self.assertEqual(ev, [("fill", 1, {}), "pass"])
        self.assertEqual(cg.src, {0: 1})

    def test_a_chat_that_starts_to_guess_loses_no_draft_rows(self):
        ev, _ = self.go([0, 1], {0: (498, [5]), 1: (549, [1] * 50)}, {0: (500, [(0, 4), (1, 5)]), 1: (600, [(2, 5)])}, 2)
        self.assertEqual(ev, [("fill", 1, {}), "pass"])


if __name__ == "__main__":
    unittest.main()
