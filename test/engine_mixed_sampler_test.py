"""CPU-only unit tests for mixed-sampler batching and stride_k top-K finishing."""
import ctypes
import os
import types
import sys
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
sys.path.insert(0, str(ROOT / "engine" / "duet"))

import dcore  # noqa: E402
from duet import core  # noqa: E402


class _FakeLib:
    def __init__(self, with_mixed=True):
        self.mixed_calls = []
        self.multi_calls = []
        self._with_mixed = with_mixed

    def dc_slots(self):
        return 4

    def dc_error(self):
        return b"err"

    def dc_multi(self, n, sl, tk, heat, keep, nucleus, floor, echo, win, out):
        self.multi_calls.append(([sl[i] for i in range(n)], (heat, keep, nucleus, floor, echo, win)))
        for i in range(n):
            out[i] = 100 + sl[i]
        return 0

    def __getattr__(self, name):
        if name == "dc_multi_mixed" and self._with_mixed:
            def _mixed(n, sl, tk, samps, out):
                self.mixed_calls.append(([sl[i] for i in range(n)], list(samps)))
                for i in range(n):
                    out[i] = 200 + sl[i]
                return 0
            return _mixed
        raise AttributeError(name)


def _make_job(slot, samp, nxt=7):
    j = core._Job()
    j.slot = slot
    j.samp = samp
    j.nxt = nxt
    j.hidden = False
    j.n_think = 0
    j.budget = 0
    j.finished = False
    return j


class TestMixedSamplerBatching(unittest.TestCase):
    def _make_sched(self, with_mixed=True):
        s = object.__new__(core.SlotScheduler)
        s.lib = _FakeLib(with_mixed=with_mixed)
        s.core = types.SimpleNamespace(live=[], ckpt=[], think_close=None)
        s.live = {i: [] for i in range(4)}
        s.cur = 0
        s.emitted = []
        s._emit = lambda j, toks: (s.emitted.append((j.slot, toks)), False)[1]
        s._finish = lambda j, err=None: None
        return s

    def test_three_distinct_samplers_collapse_into_one_mixed_pass(self):
        s = self._make_sched(with_mixed=True)
        jobs = [
            _make_job(0, (0.0, 1, 1.0, 0.0, 1.0, 64)),
            _make_job(1, (0.7, 40, 0.95, 0.0, 1.0, 64)),
            _make_job(2, (0.9, 64, 0.90, 0.05, 1.1, 64)),
        ]
        with mock.patch.dict(os.environ, {"DUET_MIXED_BATCH": "1"}):
            s._multi(jobs)
        self.assertEqual(len(s.lib.mixed_calls), 1)
        self.assertEqual(s.lib.mixed_calls[0][0], [0, 1, 2])
        self.assertEqual(len(s.lib.multi_calls), 0)
        self.assertEqual([j.nxt for j in jobs], [200, 201, 202])

    def test_kill_switch_falls_back_to_grouped_dc_multi(self):
        s = self._make_sched(with_mixed=True)
        jobs = [
            _make_job(0, (0.0, 1, 1.0, 0.0, 1.0, 64)),
            _make_job(1, (0.7, 40, 0.95, 0.0, 1.0, 64)),
        ]
        with mock.patch.dict(os.environ, {"DUET_MIXED_BATCH": "0"}):
            s._multi(jobs)
        self.assertEqual(len(s.lib.mixed_calls), 0)
        self.assertEqual(len(s.lib.multi_calls), 2)

    def test_finish_stride_k_matches_packed_topk(self):
        e = object.__new__(dcore.Engine)
        e.rng = np.random.default_rng(42)
        nb, k_small, k_max = 128, 4, 16
        vals = np.full((nb, k_max), -100.0, dtype=np.float32)
        idxs = np.full((nb, k_max), -1, dtype=np.int32)
        # Put clear top-4 tokens across 4 different blocks
        for b, (tok, score) in enumerate([(10, 9.0), (20, 8.0), (30, 7.0), (40, 6.0)]):
            vals[b, 0] = score
            idxs[b, 0] = tok
            # Also put lower-scoring entries at k=4..15 that must be ignored for K=4
            for k in range(k_small, k_max):
                vals[b, k] = 1.0 - k * 0.01
                idxs[b, k] = 1000 + b * 16 + k
        cv = np.ascontiguousarray(vals.ravel())
        ci = np.ascontiguousarray(idxs.ravel())
        e.rng = np.random.default_rng(123)
        t_mixed = e._finish(cv.ctypes.data, ci.ctypes.data, k_small, 0.7, 0.95, 0.0, stride_k=k_max)

        cv_exact = np.ascontiguousarray(vals[:, :k_small].ravel())
        ci_exact = np.ascontiguousarray(idxs[:, :k_small].ravel())
        e.rng = np.random.default_rng(123)
        t_exact = e._finish(cv_exact.ctypes.data, ci_exact.ctypes.data, k_small, 0.7, 0.95, 0.0)
        self.assertEqual(t_mixed, t_exact)


if __name__ == "__main__":
    unittest.main()
