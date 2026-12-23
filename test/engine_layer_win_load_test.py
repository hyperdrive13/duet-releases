"""CPU-only unit tests for _layer_win rowoff snapshot offsets and parallel _xsum load path."""
import sys
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine" / "duet"))

import dcore  # noqa: E402


class TestLayerWinAndLoad(unittest.TestCase):
    def test_layer_win_snapshot_uses_slot_rowoff_offsets(self):
        e = object.__new__(dcore.Engine)
        e.n_embd = 64
        e.big = 128
        e.BB = [0x1000, 0x2000, 0x3000, 0x4000]
        e.b = [0x5000 + i * 0x100 for i in range(6)]
        e.ssm_dtrank = 4
        e.dv = 8
        e.C = 16
        e.ssm_state = 8
        e.ssm_conv = 4
        e.ssm_inner = 32
        e.XNB = 0x6000
        e.WQ = 0x7000
        e.WD = 0x8000
        e.ssm = 0x100000
        e.convst = 0x200000
        e.sp_list = [(0x300000, 0x400000), (0x500000, 0x600000)]
        e._nsnap = 2
        e.d = types.SimpleNamespace(stream=0)
        e.rms = lambda *a, **kw: None
        e.quant = lambda *a, **kw: None
        e.mmn = lambda *a, **kw: None
        e.L_ = lambda *a, **kw: None
        e._delta = lambda *a, **kw: None
        e._ffn = lambda *a, **kw: None
        e._moe_win = lambda *a, **kw: None
        e._dense_win = lambda *a, **kw: None
        e.abl_on = False
        e.n_exp = 0
        e.ff = 64

        y = types.SimpleNamespace(
            full=False, li=1, attn_norm=0, qkv=0, gate=0, beta=0, alpha=0,
            conv=types.SimpleNamespace(dev=0), sout=0, o=0, ffn_norm=0, post_norm=0, gate_ff=0, up_ff=0, down_ff=0, g=0, u=0, d=0, dense=True, moe=False,
        )
        rowoff = [(0, 0, 0), (0, 0x10000, 0x2000)]
        dtod_calls = []

        def fake_dtod(dst, src, nbytes, stream=None):
            dtod_calls.append((dst, src, nbytes))

        with mock.patch.object(dcore.cu, "dtod", side_effect=fake_dtod):
            e._layer_win(y, 0, 0x9000, 2, 0xA000, snap=True, rowoff=rowoff)

        so = 4 * y.li * e.ssm_dtrank * e.ssm_state * e.dv
        co = 4 * y.li * e.C * (e.ssm_conv - 1)
        # Row 0 copies from ssm + so + 0 and convst + co + 0; Row 1 copies from +sj and +cj
        self.assertEqual(dtod_calls[0][1], e.ssm + so)
        self.assertEqual(dtod_calls[1][1], e.convst + co)
        self.assertEqual(dtod_calls[2][1], e.ssm + so + 0x10000)
        self.assertEqual(dtod_calls[3][1], e.convst + co + 0x2000)

    def test_parallel_xsum_matches_serial_xsum(self):
        rng = np.random.default_rng(7)
        bufs = [np.ascontiguousarray(rng.integers(0, 256, size=16 * 64, dtype=np.uint8)) for _ in range(3)]
        serial = [dcore._xsum(b.ctypes.data, 64, 16) for b in bufs]
        with ThreadPoolExecutor(3) as pool:
            futs = [pool.submit(dcore._xsum, b.ctypes.data, 64, 16) for b in bufs]
            parallel = [f.result() for f in futs]
        for s, p in zip(serial, parallel):
            np.testing.assert_array_equal(s, p)


if __name__ == "__main__":
    unittest.main()
