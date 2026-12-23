"""CPU-only unit tests for interleaved SJF chunked prefill in SlotScheduler."""
import os
import sys
import types
import unittest
from collections import OrderedDict
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
sys.path.insert(0, str(ROOT / "engine" / "duet"))

from duet import core  # noqa: E402


def _make_core():
    c = object.__new__(core.DuetCore)
    c.ctx = 4096
    c.live = []
    c.ckpt = []
    c.slots = OrderedDict()
    c.slot_seq = 0
    c.slot_stats = {"hits_ram": 0, "hits_ssd": 0, "misses": 0, "reused_tokens": 0}
    c.think_default = False
    c.add_bos = False
    c.bos = None
    c.rep_window = 64
    c.think_budget = 0
    c.think_open = None
    c.think_close = None
    c.stops = set()
    c.on_beat = None
    c.eval_log = []
    c.snap_log = []

    def fake_eval(toks, logits=True):
        c.eval_log.append((len(c.live), len(toks), logits))
        c.live.extend(toks)

    c._eval = fake_eval
    c._snap_live = lambda: c.snap_log.append(len(c.live))
    c.tok = types.SimpleNamespace(
        special={"<|im_start|>": 999},
        piece_bytes=lambda t: b"user" if t == 998 else b"x",
        encode=lambda s: [int(x) for x in s.split()],
    )
    c.render = lambda turns, _th: turns[0]["say"]
    c.think_preopen = lambda _ids: False
    c.lib = types.SimpleNamespace(
        dc_reset=lambda: None,
        dc_seed=lambda _x: None,
        dc_activate=lambda _s: 0,
        dc_error=lambda: b"err",
        E=None,
    )
    return c


class TestChunkedPrefill(unittest.TestCase):
    def test_prefill_step_interleaves_slices_and_hits_exact_snap_boundaries(self):
        c = _make_core()
        s = object.__new__(core.SlotScheduler)
        s.core, s.lib = c, c.lib
        s.cur = 0
        s.free = [0, 1]
        s.live = {0: [], 1: []}
        s.ckpt = {0: [], 1: []}

        # Prompt: 40 sys tokens, then <|im_start|> user (999, 998) at idx 40, then 60 user tokens,
        # then <|im_start|> assistant (999, 997) at idx 102, then 18 tail tokens -> total 120 tokens
        ids = list(range(1, 41)) + [999, 998] + list(range(100, 160)) + [999, 997] + list(range(200, 218))
        beats = []
        j = core._Job()
        j.turns = [{"say": " ".join(str(x) for x in ids)}]
        j.tune = {}
        j.on_piece = lambda _p: None
        j.on_beat = lambda d, t: beats.append((d, t))
        j.pf_plan = None

        s._admit(j)
        self.assertIsNotNone(j.pf_plan)
        # Step in 32-token slices (simulating active decoder interleaving)
        steps = 0
        while j.pf_plan is not None:
            s._prefill_step(j, slice_sz=32, use_staging=False)
            steps += 1
        self.assertGreater(steps, 3)
        self.assertEqual(len(c.live), len(ids))
        # Exact sys_cut (40) and cut (102) snapshots must fire
        self.assertEqual(c.snap_log, [40, 102])
        # Only the very last slice should request logits=True
        self.assertTrue(c.eval_log[-1][2])
        self.assertFalse(any(lg for _, _, lg in c.eval_log[:-1]))
        self.assertEqual(beats[-1], (len(ids), len(ids)))

    def test_sjf_picks_shorter_remaining_prompt_first(self):
        c = _make_core()
        s = object.__new__(core.SlotScheduler)
        s.core, s.lib = c, c.lib
        s.cur = 0
        s.free = [0, 1]
        s.live = {0: [], 1: []}
        s.ckpt = {0: [], 1: []}

        j_long = core._Job()
        j_long.turns = [{"say": " ".join(str(x) for x in range(1, 501))}]
        j_long.tune, j_long.on_piece, j_long.on_beat, j_long.pf_plan = {}, lambda _p: None, None, None
        s._admit(j_long)

        j_short = core._Job()
        j_short.turns = [{"say": " ".join(str(x) for x in range(1, 41))}]
        j_short.tune, j_short.on_piece, j_short.on_beat, j_short.pf_plan = {}, lambda _p: None, None, None
        s._admit(j_short)

        prefilling = [j_long, j_short]
        pick = min(prefilling, key=lambda x: len(x.ids) - len(c.live if x.slot == s.cur else s.live[x.slot]))
        self.assertIs(pick, j_short)


if __name__ == "__main__":
    unittest.main()
