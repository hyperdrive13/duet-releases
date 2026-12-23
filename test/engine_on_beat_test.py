"""CPU-only unit tests verifying per-job on_beat isolation under concurrent multi-slot requests."""
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
sys.path.insert(0, str(ROOT / "engine" / "duet"))

from duet import core  # noqa: E402


class TestPerJobOnBeat(unittest.TestCase):
    def test_start_forwards_each_jobs_own_on_beat_without_mutating_core(self):
        seen = []
        s = object.__new__(core.SlotScheduler)
        s.lib = types.SimpleNamespace(dc_seed=lambda _x: None)
        s.cur = 0
        s.free = [0, 1]
        s.live = {0: [], 1: []}
        s.ckpt = {0: [], 1: []}

        def fake_prime(ids, on_beat=None):
            seen.append((tuple(ids), on_beat))
            if on_beat:
                on_beat(len(ids), len(ids))

        s.core = types.SimpleNamespace(
            think_default=False,
            add_bos=False,
            bos=None,
            rep_window=64,
            think_budget=0,
            live=[],
            ckpt=[],
            on_beat=None,
            tok=types.SimpleNamespace(encode=lambda txt: [ord(ch) for ch in txt]),
            render=lambda turns, _th: turns[0]["say"],
            think_preopen=lambda _ids: False,
            _prime=fake_prime,
        )
        s._use = lambda _slot: None

        beats_a, beats_b = [], []
        ja = core._Job()
        ja.turns, ja.tune, ja.on_piece, ja.on_beat = [{"say": "hi"}], {}, lambda _p: None, lambda d, t: beats_a.append((d, t))
        jb = core._Job()
        jb.turns, jb.tune, jb.on_piece, jb.on_beat = [{"say": "yo!"}], {}, lambda _p: None, lambda d, t: beats_b.append((d, t))

        s._start(ja)
        s._start(jb)
        self.assertEqual(beats_a, [(2, 2)])
        self.assertEqual(beats_b, [(3, 3)])
        self.assertIsNone(s.core.on_beat)


if __name__ == "__main__":
    unittest.main()
