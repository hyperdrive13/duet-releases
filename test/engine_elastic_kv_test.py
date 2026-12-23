"""CPU-only unit tests for multi-slot elastic KV and lazy checkpoint pools in engine/duet/dcore.py."""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine" / "duet"))

import dcore  # noqa: E402


class _FakePages:
    PAGE = 2 * 1024 * 1024

    def __init__(self, d, size):
        self.d = d
        self.page = self.PAGE
        self.size = ((size + self.page - 1) // self.page) * self.page
        self.base = 0x100000000
        self.have = {}
        self.freed = False

    def create(self):
        return object()

    def put(self, i, handle):
        self.have[i] = handle

    def take(self, i):
        return self.have.pop(i)

    def free(self):
        self.freed = True
        self.have.clear()


def _make_engine(S=4, ctx=32768, n_full=10, kvpb=1024, start=8192, step=8192):
    e = object.__new__(dcore.Engine)
    e.d = object()
    e.ctx = ctx
    e.n_full = n_full
    e.n_exp = 256
    e.kvpb = kvpb
    e.nslots = S
    e.slot = 0
    e.pos = 0
    e.slot_state = [None] * S
    e.kv_stride = n_full * ctx * kvpb
    e._pool_give = lambda miss: [pg.put(i, pg.create()) for pg, i in miss]
    e._pool_back = lambda back: [pg.take(i) for pg, i in back]
    e._pool_done = lambda: setattr(e, "_kv_calm", [0] * e.nslots)
    with mock.patch.object(dcore.cu, "HAS_PAGES", True), \
         mock.patch.object(dcore.cu, "Pages", _FakePages), \
         mock.patch.object(dcore.cu, "memset0"), \
         mock.patch.dict(os.environ, {"DUET_KV_ELASTIC": "1", "DUET_KV_ELASTIC_MULTI": "1",
                                      "DUET_KV_START": str(start), "DUET_KV_STEP": str(step)}):
        e._kv_alloc(S)
    e.xpg = _FakePages(e.d, 100 * _FakePages.PAGE)
    for i in range(100):
        e.xpg.put(i, object())
    return e


class TestMultiSlotElasticKV(unittest.TestCase):
    def test_alloc_aligns_stride_and_only_maps_slot0(self):
        # Unaligned kv_stride: 10 * 32768 * 768 = 251,658,240 (120 * 2 MiB exact, try kvpb=700 for unaligned)
        e = _make_engine(S=4, ctx=32768, n_full=10, kvpb=700, start=8192, step=8192)
        self.assertTrue(e.kv_elastic)
        self.assertEqual(e.kv_stride % _FakePages.PAGE, 0)
        self.assertEqual(e.kv_rooms, [8192, 0, 0, 0])
        self.assertGreater(len(e.kpg.have), 0)
        # Slot 1 pages must be disjoint from slot 0 pages
        s0 = {(id(pg), i) for pg, i in e._kv_pages(32768, 0)}
        s1 = {(id(pg), i) for pg, i in e._kv_pages(32768, 1)}
        self.assertTrue(s0.isdisjoint(s1))

    def test_kv_need_grows_only_target_slot(self):
        e = _make_engine(S=4)
        before = len(e.kpg.have)
        e.kv_need(2048, slot=2)
        self.assertEqual(e.kv_rooms, [8192, 0, 8192, 0])
        self.assertEqual(len(e.kpg.have), before * 2)
        # Growing slot 2 past 8192 leaves slots 1 and 3 at 0
        e.kv_need(9000, slot=2)
        self.assertEqual(e.kv_rooms, [8192, 0, 16384, 0])

    def test_shrink_preserves_other_slots_pages(self):
        e = _make_engine(S=4)
        e.kv_need(8192, slot=1)
        e.kv_need(8192, slot=2)
        s0_pages = set(e.kpg.have) & {i for pg, i in e._kv_pages(8192, 0) if pg is e.kpg}
        s2_pages = set(e.kpg.have) & {i for pg, i in e._kv_pages(8192, 2) if pg is e.kpg}
        e._kv_shrink(0, slot=1)
        self.assertEqual(e.kv_rooms, [8192, 0, 8192, 0])
        self.assertTrue(s0_pages.issubset(e.kpg.have))
        self.assertTrue(s2_pages.issubset(e.kpg.have))

    def test_reclaim_idle_before_evicting_experts(self):
        e = _make_engine(S=4)
        e.kv_need(8192, slot=1)
        e.slot_state[1] = {"pos": 0}
        e.xpg.have.clear()  # force shortage so _kv_reclaim_idle runs
        e.kv_need(8192, slot=2)
        self.assertEqual(e.kv_rooms[1], 0)
        self.assertEqual(e.kv_rooms[2], 8192)

    def test_kv_rest_shrinks_calm_slots_independently(self):
        e = _make_engine(S=4)
        e.kv_need(16384, slot=0)
        e.kv_need(8192, slot=1)
        e.pos = 100
        e.slot_state[1] = {"pos": 0}
        for _ in range(4):
            e._kv_rest()
        self.assertEqual(e.kv_rooms[0], 8192)
        self.assertEqual(e.kv_rooms[1], 0)


if __name__ == "__main__":
    unittest.main()
