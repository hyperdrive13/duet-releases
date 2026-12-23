"""CPU-only: a guess pass must not run a hidden thought past its think budget.

With two or three conversations, SlotScheduler._multi fills the pass with guesses (dc_multi_guess). A right guess is
emitted with the other tokens of the pass. When a conversation had just used up its budget with the token chosen
before the pass, that guess was emitted too (a thought of budget + 1 tokens, the solo and plain batched paths close it
after exactly budget). Fake library, no GPU."""
import codecs
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
sys.path.insert(0, str(ROOT / "engine" / "duet"))

from duet import core  # noqa: E402

OPEN, CLOSE = 1, 2
SAMP = (0.0, 1, 1.0, 0.0, 1.0, 64)


class _FakeLib:
    def __init__(self, guesses):
        self.guesses, self.guess_calls, self.plain_calls = guesses, 0, 0

    def dc_error(self):
        return b"err"

    def dc_multi_guess(self, slots, toks, samps):
        self.guess_calls += 1
        return self.guesses

    def dc_multi_mixed(self, n, sl, tk, samps, out):
        self.plain_calls += 1
        for i in range(n):
            out[i] = 50 + sl[i]
        return 0


def _job(slot, n_think, budget, nxt=7):
    j = core._Job()
    j.slot, j.samp, j.nxt, j.hidden = slot, SAMP, nxt, True
    j.n_think, j.budget, j.n_out, j.span, j.show, j.said, j.finished = n_think, budget, n_think + 1, 10_000, False, False, False
    j.dec, j.on_piece = codecs.getincrementaldecoder("utf-8")(), lambda s: None
    return j


class TestGuessThinkBudget(unittest.TestCase):
    def _sched(self, guesses):
        s = object.__new__(core.SlotScheduler)
        s.lib = _FakeLib(guesses)
        s.core = types.SimpleNamespace(live=[], ckpt=[], think_open=OPEN, think_close=CLOSE, stops=set(), ctx=10**9,
                                       tok=types.SimpleNamespace(piece_bytes=lambda t: b"x"))
        s.live = {i: [] for i in range(4)}
        s.cur, s.finished, s.emitted = 0, [], []
        real = s._emit
        s._emit = lambda j, toks: (s.emitted.append((j.slot, list(toks))), real(j, toks))[1]
        s._finish = lambda j, err=None: s.finished.append(j.slot)
        return s

    def test_guess_is_not_emitted_when_the_budget_is_already_spent(self):
        s = self._sched([[10, 11], [20]])
        a, b = _job(0, n_think=5, budget=5), _job(1, n_think=0, budget=100)
        s._multi([a, b])
        spent = [t for slot, toks in s.emitted if slot == 0 for t in toks if t != CLOSE]
        self.assertEqual(spent, [], "tokens emitted after the budget was spent: %r" % spent)
        self.assertEqual(a.n_think, 5)
        self.assertEqual(a.nxt, CLOSE)             # the thought is closed, the answer follows

    def test_budget_reached_inside_the_pass_still_closes_at_exactly_budget(self):
        s = self._sched([[10, 11], [20]])
        a, b = _job(0, n_think=4, budget=5), _job(1, n_think=0, budget=100)
        s._multi([a, b])
        self.assertEqual(a.n_think, 5)             # the right guess is the last thinking token
        self.assertEqual(a.nxt, CLOSE)
        self.assertEqual(s.lib.guess_calls, 1)     # guessing is still used

    def test_guessing_is_still_used_when_nobody_is_at_the_budget(self):
        s = self._sched([[10, 11], [20]])
        a, b = _job(0, n_think=1, budget=100), _job(1, n_think=1, budget=100)
        s._multi([a, b])
        self.assertEqual(s.lib.guess_calls, 1)
        self.assertEqual(s.lib.plain_calls, 0)
        self.assertEqual((a.nxt, b.nxt), (11, 20))


if __name__ == "__main__":
    unittest.main()
