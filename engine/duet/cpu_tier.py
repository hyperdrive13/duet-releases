"""CPU expert tier for Duet Core 2.

Experts that do not fit in VRAM stay in system RAM (pinned, or plain mapped file pages that the OS may keep on
NVMe). Without this tier the GPU reads them over PCIe (~12 GB/s on PCIe 3.0 x16, half that in an x8 slot). With it,
every CPU core computes them straight from RAM (~25-40 GB/s, cpumoe.c) at the same time as the GPU computes the
experts it holds:

    stream A (GPU): route -> copy hidden rows to pinned RAM -> [fork] -> GPU experts ------------> [join] += CPU out
    stream B (CPU):                                             host node: cpumoe.cm_run(job) --^

Both branches are captured in the decode graphs, so the CPU work costs no Python per token.
Settings: DUET_CPU_EXPERTS = auto (default: on when experts spill out of VRAM) | 1 (always) | 0 (off),
DUET_CPU_THREADS = worker count (default: 3/4 of the logical CPUs).
"""
from __future__ import annotations

import ctypes as C
import os
import shutil
import subprocess
from pathlib import Path

import cu

HERE = Path(__file__).resolve().parent
U = cu.U64
MAXR, MAXK = 8, 16


class Job(C.Structure):
    _fields_ = [("g", C.c_void_p), ("u", C.c_void_p), ("dn", C.c_void_p), ("gsz", C.c_uint64), ("usz", C.c_uint64), ("dsz", C.c_uint64),
                ("rbg", C.c_uint64), ("rbu", C.c_uint64), ("rbd", C.c_uint64), ("tg", C.c_int), ("tu", C.c_int), ("td", C.c_int),
                ("ne", C.c_int), ("ff", C.c_int), ("k", C.c_int), ("R", C.c_int), ("pad", C.c_int),
                ("x", C.c_void_p), ("cid", C.c_void_p), ("cw", C.c_void_p), ("out", C.c_void_p)]


def _lib_name():
    return "cpumoe.dll" if os.name == "nt" else "libcpumoe.so"


def _gcc():
    env = os.environ.get("DUET_GCC")
    if env and Path(env).exists():
        return env
    for up in HERE.parents:  # the grid's own toolchain: <grid>/tools/mingw64/bin/gcc.exe
        c = up / "tools" / "mingw64" / "bin" / ("gcc.exe" if os.name == "nt" else "gcc")
        if c.exists():
            return str(c)
    return shutil.which("gcc") or shutil.which("cc")


def build(out: Path | None = None) -> Path:
    """Compile cpumoe.c with GCC (Windows: static, no runtime DLLs; Linux: -fPIC + pthreads)."""
    src = HERE / "cpumoe.c"
    out = out or HERE / _lib_name()
    gcc = _gcc()
    if not gcc:
        raise RuntimeError("gcc not found (set DUET_GCC)")
    cmd = [gcc, "-O3", "-shared", "-s", str(src), "-o", str(out)]
    cmd += ["-static"] if os.name == "nt" else ["-fPIC", "-lpthread", "-lm"]
    env = dict(os.environ)
    env["PATH"] = str(Path(gcc).parent) + os.pathsep + env.get("PATH", "")
    r = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if r.returncode:
        raise RuntimeError("cpumoe build failed: " + (r.stderr or r.stdout)[-1500:])
    return out


def load():
    """The tier library: the shipped build, rebuilt when cpumoe.c is newer and GCC is around."""
    p = HERE / _lib_name()
    src = HERE / "cpumoe.c"
    stale = not p.exists() or (src.exists() and src.stat().st_mtime > p.stat().st_mtime + 2)
    if stale:
        try:
            build(p)
        except Exception:
            alt = Path(os.environ.get("DUET_PROFILE_DIR") or (Path.home() / ".duet")) / _lib_name()
            if not p.exists():
                alt.parent.mkdir(parents=True, exist_ok=True)
                p = build(alt)  # read-only install: build next to the profiles
    lib = C.CDLL(str(p))
    lib.cm_init.argtypes = [C.c_int]
    lib.cm_run.argtypes = [C.c_void_p]
    lib.cm_stats.argtypes = [C.POINTER(C.c_longlong)]
    lib.cm_type_ok.argtypes = [C.c_int]
    if not lib.cm_has_avx2():
        raise RuntimeError("this CPU has no AVX2/FMA")
    return lib


def default_threads():
    env = os.environ.get("DUET_CPU_THREADS", "").strip()
    if env.isdigit() and int(env) > 0:
        return int(env)
    n = os.cpu_count() or 4
    if os.environ.get("DUET_DAILY", "0") == "1":   # daily-use mode: leave half the CPU to the owner
        return max(2, n // 2 - 1)
    return max(2, n * 3 // 4)


class CpuTier:
    def __init__(self, eng, lib):
        self.e, self.lib = eng, lib
        lib.cm_set_lowpri(1 if os.environ.get("DUET_DAILY", "0") == "1" else 0)
        self.nt = lib.cm_init(default_threads())
        ne = eng.n_embd
        self.hx, self.hout = cu.host_alloc(4 * MAXR * ne), cu.host_alloc(4 * MAXR * ne)
        self.hcid, self.hcw = cu.host_alloc(4 * MAXR * MAXK), cu.host_alloc(4 * MAXR * MAXK)
        self.dx, self.dout, self.dcid, self.dcw = (cu.host_dev(p) for p in (self.hx, self.hout, self.hcid, self.hcw))
        self.sB = cu.new_stream()
        self.ev1, self.ev2 = cu.new_event(), cu.new_event()
        self.fn = C.cast(lib.cm_hostfn, C.c_void_p).value
        self.jobs = {}

    def cold_state(self, key):
        """For an expert outside VRAM: 0 = the CPU computes it, 2 = the GPU reads it over PCIe. A stable hash deals
        out about (1 - share) of them to PCIe so both links pull from RAM at once (DUET_CPU_SHARE, default 1.0: measured fastest on PCIe 3.0 + DDR4)."""
        return 2 if ((key * 2654435761) & 0xFFFF) < self.gpu_cut else 0

    def assign(self):
        import numpy as np
        e = self.e
        try:
            share = float(os.environ.get("DUET_CPU_SHARE", "1.0"))
        except ValueError:
            share = 1.0
        self.share = 1.0 if getattr(e, "nvme", False) else min(1.0, max(0.0, share))  # unpinned: the GPU cannot read them
        self.gpu_cut = int((1.0 - self.share) * 0x10000)
        keys = np.nonzero(e.res != 1)[0]
        for k in keys.tolist():
            e.res[k] = self.cold_state(k)
        cu.htod(e.d_res, e.res.ctypes.data, e.TE)

    def job(self, y, l, R):
        j = self.jobs.get((l, R))
        if j is None:
            e = self.e
            g, u, d = y.ge, y.ue, y.de
            n = e.n_exp
            j = Job(g.file.addr + g.off, u.file.addr + u.off, d.file.addr + d.off, g.bytes // n, u.bytes // n, d.bytes // n,
                    g.rb, u.rb, d.rb, g.type, u.type, d.type, e.n_embd, g.ne[1], e.k_exp, R, (1 if (getattr(e, "nvme", False) and os.environ.get("DUET_PREFETCH", "0") == "1") else 0) | (n << 8),
                    self.hx, self.hcid, self.hcw, self.hout)
            self.jobs[(l, R)] = j
        return j

    def route_args(self):
        return [U(self.dcid), U(self.dcw)]

    def fork(self, y, l, Xn, R):
        """Hidden rows to pinned RAM, then the CPU computes its experts on stream B while stream A goes on."""
        e = self.e
        n = R * e.n_embd
        e.L_("k_copy_f", (n + 255) // 256, 256, [U(Xn), U(self.dx), n])
        A = e.d.stream
        cu.ck(cu.drv.cuEventRecord(self.ev1, A), "event")
        cu.ck(cu.drv.cuStreamWaitEvent(self.sB, self.ev1, 0), "wait")
        cu.ck(cu.drv.cuLaunchHostFunc(self.sB, C.c_void_p(self.fn), C.cast(C.byref(self.job(y, l, R)), C.c_void_p)), "host fn")
        cu.ck(cu.drv.cuEventRecord(self.ev2, self.sB), "event")

    def join(self, X, R):
        e = self.e
        n = R * e.n_embd
        cu.ck(cu.drv.cuStreamWaitEvent(e.d.stream, self.ev2, 0), "wait")
        e.L_("k_add", (n + 255) // 256, 256, [U(X), U(self.dout), n])

    def stats(self):
        s = (C.c_longlong * 4)()
        self.lib.cm_stats(s)
        calls, pairs, ns, nt = s[0], s[1], s[2], s[3]
        return {"threads": nt, "share": self.share, "calls": calls, "experts": pairs, "us_per_call": round(ns / calls / 1e3, 1) if calls else 0}


def make(eng):
    """A tier for this model, or (None, reason)."""
    mode = os.environ.get("DUET_CPU_EXPERTS", "auto").strip().lower()
    if mode in ("0", "off", "false", "no"):
        return None, "off"
    if eng.n_exp == 0:
        return None, "dense model"
    forced = mode in ("1", "on", "true", "yes") or getattr(eng, "nvme", False)  # NVMe tier: the CPU is the only reader
    if getattr(eng, "cold_pool", False):   # the few cold experts live in their own pinned pool; the GPU reads them
        return None, "cold experts in the pinned pool"
    if eng.all_in_vram and not forced:
        return None, "all experts in VRAM"
    spill = float((eng.res != 1).mean())
    try:
        min_spill = float(os.environ.get("DUET_CPU_MIN_SPILL", "0.10"))
    except ValueError:
        min_spill = 0.10
    if not forced and spill < min_spill:  # a few cold experts: the GPU's PCIe reads cost less than a CPU hop per layer
        return None, f"only {spill:.0%} of experts outside VRAM"
    if eng.k_exp > MAXK:
        return None, "too many experts per token"
    lib = load()
    for y in eng.layers_all:
        if getattr(y, "dense", False) or y.ge is None:
            continue
        if not all(lib.cm_type_ok(t.type) for t in (y.ge, y.ue, y.de)):
            return None, f"expert type {y.ge.type}/{y.de.type} has no CPU kernel"
        if eng.n_embd % 256 or y.ge.ne[1] % 256:
            return None, "expert width not a multiple of 256"
    return CpuTier(eng, lib), "on"
