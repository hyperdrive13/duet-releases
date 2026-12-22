"""Finds the fastest graphics card clocks that are still exact, for the model that is loaded right now.

  python tools/gpu-tune.py            measure, step up, keep the best (needs administrator rights)
  python tools/gpu-tune.py --dry      measure only, change nothing
  python tools/gpu-tune.py --apply    set the values found last time again (after a restart of the PC)
  python tools/gpu-tune.py --reset    back to the clocks of the card's maker

Memory first, then the core, a small step at a time. After every step: 200 GB copied inside the card's memory and compared
byte for byte, the same text written twice by the model and compared with the text at normal clocks, and the speed. A step
that is wrong, slower or too hot ends the climb; what is kept is one step below the last good one. The clocks are never
stored in the card: a restart of the PC brings back the normal ones."""
import argparse, ctypes as C, json, os, subprocess, sys, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("DUET_DATA") or HERE.parent / "data") / "gpu-tune.json"
URL = "http://127.0.0.1:8091"
MEM_STEPS, CORE_STEPS, HOT = (0, 400, 800, 1200, 1600), (0, 30, 60, 90, 120), 78
CORE, MEM = 0, 2


class Off(C.Structure):
    _fields_ = [("version", C.c_uint), ("type", C.c_uint), ("pstate", C.c_uint), ("off", C.c_int), ("lo", C.c_int), ("hi", C.c_int)]


class Card:
    def __init__(self):
        self.n = C.CDLL("libnvidia-ml.so.1") if os.name != "nt" else C.WinDLL(r"C:\Windows\System32\nvml.dll")
        self.n.nvmlErrorString.restype = C.c_char_p
        self.ck(self.n.nvmlInit_v2())
        self.h = C.c_void_p(); self.ck(self.n.nvmlDeviceGetHandleByIndex_v2(int(os.environ.get("DUET_GPU") or 0), C.byref(self.h)))

    def ck(self, r):
        if r: raise RuntimeError(self.n.nvmlErrorString(r).decode())

    def get(self, kind):
        o = Off(C.sizeof(Off) | (1 << 24), kind, 0, 0, 0, 0); self.ck(self.n.nvmlDeviceGetClockOffsets(self.h, C.byref(o))); return o.off, o.lo, o.hi

    def set(self, kind, off):
        self.ck(self.n.nvmlDeviceSetClockOffsets(self.h, C.byref(Off(C.sizeof(Off) | (1 << 24), kind, 0, int(off), 0, 0))))


def smi():
    r = subprocess.run(["nvidia-smi", "--query-gpu=clocks.sm,clocks.mem,power.draw,temperature.gpu", "--format=csv,noheader,nounits"], capture_output=True, text=True)
    return [float(x) for x in r.stdout.strip().splitlines()[0].split(",")]


def write(prompt, n):
    """The loaded model writes n tokens without chance; returns the text, the speed and the card's state meanwhile."""
    body = json.dumps({"turns": [{"who": "owner", "say": prompt}], "tune": {"heat": 0, "span": n, "think": False}, "flow": True}).encode()
    t, hot = [], [0, 0, 0, 0]
    with urllib.request.urlopen(urllib.request.Request(URL + "/dmx/1/exchange", body, {"content-type": "application/json"}), timeout=240) as r:
        for i, line in enumerate(r):
            f = json.loads(line)
            if f.get("k") == "say": t.append(f["t"])
            if f.get("k") == "fault": raise RuntimeError(f.get("why"))
            if i % 60 == 30: hot = [max(a, b) for a, b in zip(hot, smi())]
    last = json.load(urllib.request.urlopen(URL + "/health", timeout=10))["core"]["last"]
    return "".join(t), last["decode_tps"], hot


def exact(gb=200):
    """Copies a random block to and fro inside the card's memory; the bytes must come back as they were."""
    sys.path.insert(0, str(HERE.parent / "engine" / "duet"))
    import numpy as np, cu
    if not hasattr(exact, "d"):
        exact.d = cu.Device(); exact.n = 512 << 20; exact.a, exact.b = cu.malloc(exact.n), cu.malloc(exact.n)
        exact.x = np.random.default_rng(1).integers(0, 2**32, exact.n // 4, np.uint32)
    cu.htod(exact.a, exact.x.ctypes.data, exact.n); t0 = time.perf_counter()
    for _ in range(max(1, (gb << 30) // (4 * exact.n))):
        cu.dtod(exact.b, exact.a, exact.n); cu.dtod(exact.a, exact.b, exact.n)
    cu.ck(cu.drv.cuCtxSynchronize(), "sync"); s = time.perf_counter() - t0
    y = np.empty_like(exact.x); cu.dtoh(y.ctypes.data, exact.a, exact.n)
    return bool((y == exact.x).all()), gb / s


ASK = ("Write a complete, well commented Python module with a binary search tree (insert, delete, balance, iterate) and tests.", "Tell the story of a lighthouse keeper in a storm, in detail.")


def measure(ref=None):
    right, bw = exact(); texts, speeds, state = [], [], [0, 0, 0, 0]
    for q in ASK:
        for _ in range(2):
            t, v, s = write(q, 400); texts.append(t); speeds.append(v); state = [max(a, b) for a, b in zip(state, s)]
    return {"copies_right": right, "memory_gb_s": round(bw), "same_text": ref is None or texts == ref, "tok_s": round(sum(speeds) / len(speeds), 1), "core_mhz": state[0], "mem_mhz": state[1], "watt": state[2], "celsius": state[3]}, texts


def show(tag, m): print(f"{tag:22s} {m['tok_s']:6.1f} tok/s   memory {m['memory_gb_s']} GB/s   core {m['core_mhz']:.0f} MHz, memory {m['mem_mhz']:.0f} MHz, {m['watt']:.0f} W, {m['celsius']:.0f} C   {'exact' if m['copies_right'] and m['same_text'] else 'NOT EXACT'}", flush=True)


def main():
    p = argparse.ArgumentParser(); p.add_argument("--dry", action="store_true"); p.add_argument("--apply", action="store_true"); p.add_argument("--reset", action="store_true"); a = p.parse_args()
    c = Card()
    if a.reset: c.set(CORE, 0); c.set(MEM, 0); print("back to normal clocks"); return 0
    if a.apply:
        s = json.loads(STATE.read_text()); c.set(MEM, s["memory"]); c.set(CORE, s["core"]); print(f"set: memory +{s['memory']}, core +{s['core']}"); return 0
    write(ASK[0], 200)                                                    # warm: the experts this text needs are on the card
    base, ref = measure(); again, t2 = measure(ref); same = t2 == ref     # some texts may differ by themselves (ties)
    if not same: ref = None; print("note: the text varies at normal clocks too; the byte check and the speed decide")
    show("normal clocks", base); show("normal clocks again", again)
    if a.dry: return 0
    was = {CORE: c.get(CORE)[0], MEM: c.get(MEM)[0]}; keep = {CORE: 0, MEM: 0}; best = max(base["tok_s"], again["tok_s"]); log = [["normal", base]]
    try:
        for kind, steps, name in ((MEM, MEM_STEPS, "memory"), (CORE, CORE_STEPS, "core")):
            good = [0]
            for s in steps[1:]:
                c.set(kind, s); time.sleep(1.5)
                m, _ = measure(ref); show(f"{name} +{s}", m); log.append([f"{name} +{s}", m])
                if not (m["copies_right"] and m["same_text"]) or m["celsius"] > HOT or m["tok_s"] < best * 0.985:
                    good = good[:-1] or [0]                                # the edge is near: one step of distance
                    break
                good.append(s); best = max(best, m["tok_s"])
            keep[kind] = good[-1]; c.set(kind, keep[kind]); time.sleep(1.5)
        end, _ = measure(ref); show("kept", end)
        if not (end["copies_right"] and end["same_text"]): raise RuntimeError("the kept clocks are not exact")
    except Exception as e:  # noqa: BLE001
        for k in (CORE, MEM):
            try: c.set(k, was[k])
            except RuntimeError: pass
        print("stopped, clocks as before:", e); return 1
    STATE.write_text(json.dumps({"memory": keep[MEM], "core": keep[CORE], "before": base, "after": end, "steps": log, "at": time.strftime("%Y-%m-%d %H:%M")}, indent=1))
    print(f"\nkept: memory +{keep[MEM]}, core +{keep[CORE]}: {base['tok_s']} -> {end['tok_s']} tok/s ({100 * (end['tok_s'] / base['tok_s'] - 1):+.1f} %). They last until the PC restarts.")
    return 0


if __name__ == "__main__":
    try: code = main()
    except Exception as e:  # noqa: BLE001
        print("not possible:", e); code = 1
    if sys.stdin and sys.stdin.isatty() and "--dry" not in sys.argv: input("\nPress Enter to close.")
    sys.exit(code)
