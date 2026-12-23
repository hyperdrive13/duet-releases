"""Finds the fastest graphics card clocks that are still exact, for the model that is loaded right now.

  python tools/gpu-tune.py            measure, step up, keep the best (needs administrator rights)
  python tools/gpu-tune.py --dry      measure only, change nothing
  python tools/gpu-tune.py --apply    set the values found last time again (after a restart of the PC)
  python tools/gpu-tune.py --reset    back to the clocks of the card's maker

Only the memory, up to +300 in small steps; the core clock and the power limit stay as they are. After every step: 200 GB copied inside the card's memory and compared
byte for byte, the same text written twice by the model and compared with the text at normal clocks, and the speed: the step
and the normal clocks take turns, so whatever else runs on the PC slows both. A step that is wrong, slower or too hot ends the
climb; what is kept is one step below the last good one, and only when it is faster than the normal clocks in the end. Duet's
own background work waits meanwhile (data/bench.lock). The clocks are never
stored in the card: a restart of the PC brings back the normal ones.

Linux: the clocks are set by a small helper that asks for your password once (polkit). It takes no other values than the steps
below, and puts the clocks back when this program ends early.
  python tools/gpu-tune.py --keep     let LACT (the GPU control program) set the values found last time at every start"""
import argparse, atexit, ctypes as C, json, os, statistics, subprocess, sys, threading, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("DUET_DATA") or HERE.parent / "data") / "gpu-tune.json"
URL = "http://127.0.0.1:8091"
MEM_STEPS, CORE_STEPS, HOT = (0, 100, 200, 300), (0,), 78      # the owner's limits: memory up to +300, the core and the power limit stay
CORE, MEM = 0, 2


class Off(C.Structure):
    _fields_ = [("version", C.c_uint), ("type", C.c_uint), ("pstate", C.c_uint), ("off", C.c_int), ("lo", C.c_int), ("hi", C.c_int)]


# Linux, as root: "kind offset" lines come in, anything but the known steps is refused; without a "keep" the old clocks return
HELPER = '''
import ctypes as C, sys
index, limits = int(sys.argv[1]), {0: 0, 2: 300}
n = C.CDLL("libnvidia-ml.so.1"); n.nvmlErrorString.restype = C.c_char_p
class Off(C.Structure): _fields_ = [("version", C.c_uint), ("type", C.c_uint), ("pstate", C.c_uint), ("off", C.c_int), ("lo", C.c_int), ("hi", C.c_int)]
def ck(r):
    if r: raise RuntimeError(n.nvmlErrorString(r).decode())
def off(kind, v=0): return Off(C.sizeof(Off) | (1 << 24), kind, 0, v, 0, 0)
h = C.c_void_p(); ck(n.nvmlInit_v2()); ck(n.nvmlDeviceGetHandleByIndex_v2(index, C.byref(h)))
was = {}
for k in limits:
    o = off(k); ck(n.nvmlDeviceGetClockOffsets(h, C.byref(o))); was[k] = o.off
keep = False
print("ready", flush=True)
try:
    for line in sys.stdin:
        if line.strip() == "keep": keep = True; break
        try:
            k, v = map(int, line.split())
            if v != was.get(k) and not 0 <= v <= limits[k]: raise ValueError("offset not allowed")
            ck(n.nvmlDeviceSetClockOffsets(h, C.byref(off(k, v)))); print("ok", flush=True)
        except Exception as e: print("failed:", e, flush=True)
finally:
    if not keep:
        for k, v in was.items(): n.nvmlDeviceSetClockOffsets(h, C.byref(off(k, v)))
'''


class Card:
    root = None

    def ask(self, line):
        if not self.root:
            self.root = subprocess.Popen(["pkexec", "/usr/bin/python3", "-I", "-c", HELPER, str(int(os.environ.get("DUET_GPU") or 0))], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            if self.root.stdout.readline().strip() != "ready": raise RuntimeError("no admin rights")
        self.root.stdin.write(line + "\n"); self.root.stdin.flush()
        if line == "keep": self.root.wait(10); self.root = None; return
        r = self.root.stdout.readline().strip()
        if r != "ok": raise RuntimeError(r or "the helper ended")

    def keep(self):
        if self.root: self.ask("keep")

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
        if os.name != "nt" and os.geteuid() != 0: return self.ask(f"{kind} {int(off)}")
        self.ck(self.n.nvmlDeviceSetClockOffsets(self.h, C.byref(Off(C.sizeof(Off) | (1 << 24), kind, 0, int(off), 0, 0))))


def lact(command, /, **args):
    import socket
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(10); s.connect("/run/lactd.sock"); s.sendall(json.dumps({"command": command, **({"args": args} if args else {})}).encode() + b"\n")
        r = json.loads(s.makefile().readline())
    if r.get("status") != "ok": raise RuntimeError(f"LACT: {r.get('data')}")
    return r.get("data")


def keep_in_lact(c):
    """LACT sets the found clocks at every start of the PC. It takes a change back by itself unless it is confirmed."""
    s = json.loads(STATE.read_text()); cards = lact("list_devices"); i = int(os.environ.get("DUET_GPU") or 0)
    if len(cards) != 1 and "DUET_GPU" not in os.environ: raise RuntimeError("more than one graphics card: set DUET_GPU")
    gpu = cards[i]["id"]
    curve = (lact("get_gpu_config", id=gpu) or {}).get("nvidia_gpu_vf_curve") or {}
    if any(p.get("clockspeed_offset") for p in curve.values()): raise RuntimeError("LACT already has a voltage curve of your own: set the clocks there")
    want = [{"type": {"mem_clock_offset": 0}, "value": s["memory"]}, {"type": {"gpu_clock_offset": 0}, "value": s["core"]}]
    lact("batch_set_clocks_value", id=gpu, commands=want); time.sleep(1)
    got = {MEM: c.get(MEM)[0], CORE: c.get(CORE)[0]}
    if got != {MEM: s["memory"], CORE: s["core"]}: lact("confirm_pending_config", command="revert"); raise RuntimeError(f"LACT did not take the clocks (memory {got[MEM]}, core {got[CORE]}); nothing kept")
    lact("confirm_pending_config", command="confirm"); print(f"LACT keeps it: memory +{s['memory']}, core +{s['core']}, at every start")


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


def gain(c, a, b, pairs=6):
    """How much faster the clocks b are than a, in %: the middle of `pairs` comparisons made right after each other."""
    out = []
    for i in range(pairs):
        v = {}
        for name in ("ab", "ba")[i % 2]:
            for k, off in (a if name == "a" else b).items(): c.set(k, off)
            time.sleep(0.8); v[name] = write(ASK[i // 2 % 2], 400)[1]
        out.append(100 * (v["b"] / v["a"] - 1))
    return statistics.median(out), min(out), max(out)


def reserve():
    """The models are ours for a while: training and self-tuning look at this file (server/core.js, holdModels)."""
    f = STATE.parent / "bench.lock"
    if f.exists() and time.time() - f.stat().st_mtime < 180: raise RuntimeError(f"Duet is busy with the model ({f.read_text()[:40]}): try again when that is done")
    stop = threading.Event(); f.write_text("clocks")
    def fresh():
        while not stop.wait(60): f.write_text("clocks")
    threading.Thread(target=fresh, daemon=True).start()
    atexit.register(lambda: (stop.set(), f.unlink(missing_ok=True)))


def show(tag, m): print(f"{tag:22s} {m['tok_s']:6.1f} tok/s   memory {m['memory_gb_s']} GB/s   core {m['core_mhz']:.0f} MHz, memory {m['mem_mhz']:.0f} MHz, {m['watt']:.0f} W, {m['celsius']:.0f} C   {'exact' if m['copies_right'] and m['same_text'] else 'NOT EXACT'}", flush=True)


def main():
    p = argparse.ArgumentParser(); p.add_argument("--dry", action="store_true"); p.add_argument("--apply", action="store_true"); p.add_argument("--reset", action="store_true"); p.add_argument("--keep", action="store_true"); a = p.parse_args()
    c = Card()
    if a.reset: c.set(CORE, 0); c.set(MEM, 0); c.keep(); print("back to normal clocks"); return 0
    if a.apply:
        s = json.loads(STATE.read_text()); c.set(MEM, s["memory"]); c.set(CORE, s["core"]); c.keep(); print(f"set: memory +{s['memory']}, core +{s['core']}"); return 0
    if a.keep: keep_in_lact(c); return 0
    reserve()
    write(ASK[0], 200)                                                    # warm: the experts this text needs are on the card
    base, ref = measure(); again, t2 = measure(ref); same = t2 == ref     # some texts may differ by themselves (ties)
    if not same: ref = None; print("note: the text varies at normal clocks too; the byte check and the speed decide")
    show("normal clocks", base); show("normal clocks again", again)
    if a.dry: return 0
    was, normal, keep = {CORE: c.get(CORE)[0], MEM: c.get(MEM)[0]}, {CORE: 0, MEM: 0}, {CORE: 0, MEM: 0}; log = [["normal", base]]
    try:
        for kind, steps, name in ((MEM, MEM_STEPS, "memory"), (CORE, CORE_STEPS, "core")):
            good, last = [0], 0.0
            for s in steps[1:]:
                step = {**keep, kind: s}
                for k, off in step.items(): c.set(k, off)
                time.sleep(1.5); m, _ = measure(ref); right = m["copies_right"] and m["same_text"]
                g = gain(c, normal, step) if right and m["celsius"] <= HOT else (0, 0, 0)
                show(f"{name} +{s}", m); print(f"{'':22s} {g[0]:+.1f} % against normal clocks ({g[1]:+.1f} to {g[2]:+.1f})", flush=True); log.append([f"{name} +{s}", {**m, "gain": g}])
                if not right or m["celsius"] > HOT:
                    good = good[:-1] or [0]                                # the edge is near: one step of distance
                    break
                if g[0] < last - 1.5: break                                # exact, but no longer faster: the step before it stays
                good.append(s); last = max(last, g[0])
            keep[kind] = good[-1]
        for k, off in keep.items(): c.set(k, off)
        time.sleep(1.5); end, _ = measure(ref)
        if not (end["copies_right"] and end["same_text"]): raise RuntimeError("the kept clocks are not exact")
        won = gain(c, normal, keep, 10) if any(keep.values()) else (0.0, 0.0, 0.0)
        if won[0] < 0.5: keep = dict(normal)
        for k, off in keep.items(): c.set(k, off)
    except Exception as e:  # noqa: BLE001
        for k in (CORE, MEM):
            try: c.set(k, was[k])
            except RuntimeError: pass
        print("stopped, clocks as before:", e); return 1
    c.keep()
    STATE.write_text(json.dumps({"memory": keep[MEM], "core": keep[CORE], "gain_percent": won, "before": base, "after": end, "steps": log, "at": time.strftime("%Y-%m-%d %H:%M")}, indent=1))
    if any(keep.values()): print(f"\nkept: memory +{keep[MEM]}, core +{keep[CORE]}: {won[0]:+.1f} % ({won[1]:+.1f} to {won[2]:+.1f}, 10 comparisons). They last until the PC restarts.")
    else: print(f"\nno clocks were clearly faster than the normal ones ({won[0]:+.1f} %): the normal clocks stay")
    return 0


if __name__ == "__main__":
    try: code = main()
    except Exception as e:  # noqa: BLE001
        print("not possible:", e); code = 1
    if sys.stdin and sys.stdin.isatty() and "--dry" not in sys.argv: input("\nPress Enter to close.")
    sys.exit(code)
