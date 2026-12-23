"""Replies side by side on the GPU (needs a CUDA GPU and a local qwen35 GGUF):
  python test/slots_test.py [model.gguf]      (or DUET_TEST_MODEL=...)
With 4 slots, one request alone and four together must all give a real reply, without a fault.
Skips (exit 0) when no model is given."""
import os
import sys
import threading
import types

model = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DUET_TEST_MODEL", "")
if not model or not os.path.exists(model):
    print("skip: no model (pass a qwen35 GGUF or set DUET_TEST_MODEL)")
    sys.exit(0)
os.environ["DUET_SLOTS"] = "4"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engine", "duet"))
import core  # noqa: E402

c = core.DuetCore(types.SimpleNamespace(model=model, ctx=16384, vram_reserve=2.5, slots=4))
ASK = [("What is the capital of France? One word.", "paris"), ("What is 6 times 7? Only the number.", "42"),
       ("What colour is a ripe banana? One word.", "yellow"), ("What is the opposite of hot? One word.", "cold")]
failed = 0


def ask(i, out):
    text = []
    try:
        c.generate([{"who": "user", "say": ASK[i][0]}], {"heat": 0, "span": 60, "think": False}, text.append)
        out[i] = "".join(text)
    except Exception as ex:  # noqa: BLE001
        out[i] = f"FAULT {ex}"


for name, which in (("alone", [0]), ("alone again", [1]), ("four together", [0, 1, 2, 3]), ("alone after that", [2])):
    out = {}
    jobs = [threading.Thread(target=ask, args=(i, out)) for i in which]
    [j.start() for j in jobs]
    [j.join(60) for j in jobs]
    for i in which:
        good = ASK[i][1] in out.get(i, "").lower()
        failed += not good
        print("ok" if good else "FAIL", f"{name}: {out.get(i, 'no answer in 60 s')[:120]!r}", flush=True)
print("failed" if failed else "passed", flush=True)
os._exit(1 if failed else 0)
