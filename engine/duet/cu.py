"""Duet's own CUDA layer: no Visual Studio, no nvcc, no CUDA runtime.

Kernels are compiled by NVRTC (Windows: engine/duet/nvrtc/*.dll, Linux: see nvrtc_candidates) to a cubin for the card
that runs them, cached in engine/duet/cache/ (DUET_CACHE_DIR), and run through the driver API (nvcuda.dll or
libcuda.so.1, installed with the NVIDIA driver).
Everything here is a thin ctypes binding; the engine logic lives in engine/duet/dcore.py.
"""
from __future__ import annotations

import ctypes as C
import hashlib
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
CUDA_INC = os.environ.get("DUET_CUDA_INCLUDE") or next(
    (str(p / "include") for p in sorted(Path("D:/CUDA").glob("v*"), reverse=True) if (p / "include" / "cuda_fp16.h").exists()), "")

u64 = C.c_uint64
vp = C.c_void_p


class CudaError(RuntimeError):
    pass


def _load_driver():
    if os.name == "nt":
        return C.WinDLL("nvcuda.dll")
    for c in ("libcuda.so.1", "/usr/lib/wsl/lib/libcuda.so.1", "libcuda.so"):   # the loader's path, WSL2, a dev link
        try:
            return C.CDLL(c)
        except OSError:
            continue
    raise CudaError("libcuda.so.1 not found: install the NVIDIA driver (the CUDA toolkit alone does not include it)")


def nvrtc_candidates(env=os.environ, bundled=None, root="/"):
    """Where Linux may keep NVRTC, best first: DUET_NVRTC, a bundled copy (engine/duet/nvrtc), CUDA_HOME, the toolkit,
    the pip wheel (nvidia-cuda-nvrtc-cu12), then whatever the loader finds by name."""
    import glob, site
    pats = [str(bundled or HERE / "nvrtc")]
    pats += [os.path.join(env[k], "lib64") for k in ("CUDA_HOME", "CUDA_PATH") if env.get(k)]
    pats += [os.path.join(root, p) for p in ("usr/local/cuda*/lib64", "opt/cuda/lib64")]
    sites = (site.getsitepackages() if hasattr(site, "getsitepackages") else []) + [site.getusersitepackages()]
    pats += [os.path.join(sp, "nvidia", d, "lib") for sp in sites for d in ("cuda_nvrtc", "cu1*")]
    out = [env["DUET_NVRTC"]] if env.get("DUET_NVRTC") else []
    for p in pats:
        out += sorted(glob.glob(os.path.join(p, "libnvrtc.so*")), reverse=True)
    return out + ["libnvrtc.so", "libnvrtc.so.12", "libnvrtc.so.13", "libnvrtc.so.11.2"]


def _load_nvrtc():
    d = HERE / "nvrtc"
    if os.name == "nt":
        os.add_dll_directory(str(d))
        os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")  # NVRTC loads its builtins DLL by name
        dlls = sorted(d.glob("nvrtc64_*.dll"))
        if not dlls:
            raise CudaError(f"NVRTC not found in {d}")
        return C.WinDLL(str(dlls[-1]))
    for c in nvrtc_candidates():
        if os.path.isabs(c):       # NVRTC opens its builtins library by name: load the one next to it first
            for b in Path(c).parent.glob("libnvrtc-builtins.so.*"):
                try:
                    C.CDLL(str(b), mode=C.RTLD_GLOBAL)
                except OSError:
                    pass
        try:
            return C.CDLL(c)
        except OSError:
            continue
    raise CudaError("NVRTC not found: install the CUDA toolkit or `pip install nvidia-cuda-nvrtc-cu12`, or set DUET_NVRTC")

drv = _load_driver()
nvrtc = _load_nvrtc()

# ---------------------------------------------------------------------------------------- driver signatures
_SIG = {
    "cuInit": [C.c_uint],
    "cuDeviceGet": [C.POINTER(C.c_int), C.c_int],
    "cuDeviceGetAttribute": [C.POINTER(C.c_int), C.c_int, C.c_int],
    "cuDeviceGetCount": [C.POINTER(C.c_int)],
    "cuDeviceTotalMem_v2": [C.POINTER(C.c_size_t), C.c_int],
    "cuDeviceGetName": [C.c_char_p, C.c_int, C.c_int],
    "cuDevicePrimaryCtxRetain": [C.POINTER(vp), C.c_int],
    "cuCtxSetCurrent": [vp],
    "cuCtxSetFlags": [C.c_uint],
    "cuCtxSynchronize": [],
    "cuMemGetInfo_v2": [C.POINTER(C.c_size_t), C.POINTER(C.c_size_t)],
    "cuMemAlloc_v2": [C.POINTER(u64), C.c_size_t],
    "cuMemFree_v2": [u64],
    "cuMemAllocHost_v2": [C.POINTER(vp), C.c_size_t],
    "cuMemFreeHost": [vp],
    "cuMemHostRegister_v2": [vp, C.c_size_t, C.c_uint],
    "cuMemHostUnregister": [vp],
    "cuMemHostGetDevicePointer_v2": [C.POINTER(u64), vp, C.c_uint],
    "cuMemcpyHtoD_v2": [u64, vp, C.c_size_t],
    "cuMemcpyDtoH_v2": [vp, u64, C.c_size_t],
    "cuMemcpyDtoD_v2": [u64, u64, C.c_size_t],
    "cuMemcpyHtoDAsync_v2": [u64, vp, C.c_size_t, vp],
    "cuMemcpyDtoHAsync_v2": [vp, u64, C.c_size_t, vp],
    "cuMemcpyDtoDAsync_v2": [u64, u64, C.c_size_t, vp],
    "cuMemsetD8_v2": [u64, C.c_ubyte, C.c_size_t],
    "cuMemsetD32Async": [u64, C.c_uint, C.c_size_t, vp],
    "cuModuleLoadData": [C.POINTER(vp), C.c_void_p],
    "cuModuleGetFunction": [C.POINTER(vp), vp, C.c_char_p],
    "cuModuleUnload": [vp],
    "cuFuncSetAttribute": [vp, C.c_int, C.c_int],
    "cuLaunchKernel": [vp, C.c_uint, C.c_uint, C.c_uint, C.c_uint, C.c_uint, C.c_uint, C.c_uint, vp, C.POINTER(vp), C.POINTER(vp)],
    "cuStreamCreate": [C.POINTER(vp), C.c_uint],
    "cuStreamSynchronize": [vp],
    "cuStreamBeginCapture_v2": [vp, C.c_int],
    "cuStreamEndCapture": [vp, C.POINTER(vp)],
    "cuGraphInstantiateWithFlags": [C.POINTER(vp), vp, C.c_ulonglong],
    "cuGraphLaunch": [vp, vp],
    "cuGraphDestroy": [vp],
    "cuGraphExecDestroy": [vp],
    "cuStreamWaitEvent": [vp, vp, C.c_uint],
    "cuLaunchHostFunc": [vp, vp, vp],
    "cuEventCreate": [C.POINTER(vp), C.c_uint],
    "cuEventRecord": [vp, vp],
    "cuEventSynchronize": [vp],
    "cuEventElapsedTime": [C.POINTER(C.c_float), vp, vp],
    "cuGetErrorString": [C.c_int, C.POINTER(C.c_char_p)],
}
for _n, _a in _SIG.items():
    f = getattr(drv, _n)
    f.argtypes = _a
    f.restype = C.c_int


def ck(r, what=""):
    if r != 0:
        s = C.c_char_p()
        drv.cuGetErrorString(r, C.byref(s))
        raise CudaError(f"cuda {what}: {s.value.decode() if s.value else r}")


nvrtc.nvrtcGetErrorString.restype = C.c_char_p
for _n, _a in {
    "nvrtcCreateProgram": [C.POINTER(vp), C.c_char_p, C.c_char_p, C.c_int, C.POINTER(C.c_char_p), C.POINTER(C.c_char_p)],
    "nvrtcCompileProgram": [vp, C.c_int, C.POINTER(C.c_char_p)],
    "nvrtcGetProgramLogSize": [vp, C.POINTER(C.c_size_t)],
    "nvrtcGetProgramLog": [vp, C.c_char_p],
    "nvrtcGetCUBINSize": [vp, C.POINTER(C.c_size_t)],
    "nvrtcGetCUBIN": [vp, C.c_char_p],
    "nvrtcAddNameExpression": [vp, C.c_char_p],
    "nvrtcGetLoweredName": [vp, C.c_char_p, C.POINTER(C.c_char_p)],
    "nvrtcDestroyProgram": [C.POINTER(vp)],
}.items():
    f = getattr(nvrtc, _n)
    f.argtypes = _a
    f.restype = C.c_int


# ---------------------------------------------------------------------------------------- device / context
def gpus():
    """Every CUDA card: [(ordinal, name, total_bytes, (major, minor))]."""
    ck(drv.cuInit(0), "init")
    n = C.c_int()
    ck(drv.cuDeviceGetCount(C.byref(n)), "device count")
    out = []
    for i in range(n.value):
        d = C.c_int(); ck(drv.cuDeviceGet(C.byref(d), i), "device")
        name = C.create_string_buffer(256); drv.cuDeviceGetName(name, 256, d)
        mem = C.c_size_t(); drv.cuDeviceTotalMem_v2(C.byref(mem), d)
        a, b = C.c_int(), C.c_int()
        drv.cuDeviceGetAttribute(C.byref(a), 75, d); drv.cuDeviceGetAttribute(C.byref(b), 76, d)
        out.append((i, name.value.decode(), mem.value, (a.value, b.value)))
    return out


def main_gpu() -> int:
    """The card the engine runs on: DUET_GPU if set, else the one with the most memory (a 3090 over a 1080
    whatever order the driver lists them in)."""
    env = os.environ.get("DUET_GPU", "").strip()
    if env.isdigit():
        return int(env)
    g = gpus()
    return max(g, key=lambda x: (x[2], x[3]))[0] if g else 0


class Device:
    def __init__(self, ordinal: int | None = None):
        ck(drv.cuInit(0), "init")
        if ordinal is None:
            ordinal = main_gpu()
        self.ordinal = ordinal
        self.dev = C.c_int()
        ck(drv.cuDeviceGet(C.byref(self.dev), ordinal), "device")
        self.ctx = vp()
        ck(drv.cuDevicePrimaryCtxRetain(C.byref(self.ctx), self.dev), "context")
        ck(drv.cuCtxSetCurrent(self.ctx), "context")
        drv.cuCtxSetFlags(1)  # CU_CTX_SCHED_SPIN: spin on waits (WDDM wake-ups are slow)
        name = C.create_string_buffer(256)
        drv.cuDeviceGetName(name, 256, self.dev)
        self.name = name.value.decode()
        self.cc = (self.attr(75), self.attr(76))
        self.sms = self.attr(16)
        # largest dynamic shared memory one block may use (opt-in): 48 KiB on Pascal (GTX 10xx), more on newer cards
        self.smem_max = self.attr(97) or self.attr(8)
        self.stream = vp()
        ck(drv.cuStreamCreate(C.byref(self.stream), 1), "stream")  # non-blocking
        self.copy_stream = vp()
        ck(drv.cuStreamCreate(C.byref(self.copy_stream), 1), "stream")

    def attr(self, a):
        v = C.c_int()
        ck(drv.cuDeviceGetAttribute(C.byref(v), a, self.dev))
        return v.value

    def mem(self):
        fr, tot = C.c_size_t(), C.c_size_t()
        ck(drv.cuMemGetInfo_v2(C.byref(fr), C.byref(tot)), "meminfo")
        return fr.value, tot.value

    def sync(self, stream=None):
        ck(drv.cuStreamSynchronize(stream or self.stream), "sync")


def malloc(n: int) -> int:
    p = u64()
    ck(drv.cuMemAlloc_v2(C.byref(p), max(1, int(n))), f"alloc {n >> 20} MiB")
    return p.value


def free(p: int):
    if p:
        drv.cuMemFree_v2(u64(p))


# ---------------------------------------------------------------------------------------- movable VRAM pages
# Addresses reserved once, memory attached a page at a time (CUDA virtual memory management). A page can move from one
# range to another; pointers into both ranges (and graphs built from them) stay valid. A page must be unmapped exactly as
# it was mapped, and needs its access set again after every map.
class _Loc(C.Structure):
    _fields_ = [("type", C.c_int), ("id", C.c_int)]


class _Prop(C.Structure):
    _fields_ = [("type", C.c_int), ("handles", C.c_int), ("loc", _Loc), ("win32", vp), ("rest", C.c_ubyte * 40)]


class _Acc(C.Structure):
    _fields_ = [("loc", _Loc), ("flags", C.c_int)]


_VMM = {
    "cuMemGetAllocationGranularity": [C.POINTER(C.c_size_t), C.POINTER(_Prop), C.c_int],
    "cuMemAddressReserve": [C.POINTER(u64), C.c_size_t, C.c_size_t, u64, C.c_ulonglong],
    "cuMemAddressFree": [u64, C.c_size_t],
    "cuMemCreate": [C.POINTER(C.c_ulonglong), C.c_size_t, C.POINTER(_Prop), C.c_ulonglong],
    "cuMemMap": [u64, C.c_size_t, C.c_size_t, C.c_ulonglong, C.c_ulonglong],
    "cuMemSetAccess": [u64, C.c_size_t, C.POINTER(_Acc), C.c_size_t],
    "cuMemUnmap": [u64, C.c_size_t],
    "cuMemRelease": [C.c_ulonglong],
}
try:
    for _n, _a in _VMM.items():
        f = getattr(drv, _n)
        f.argtypes = _a
        f.restype = C.c_int
    HAS_PAGES = True
except AttributeError:      # a driver without the calls: fixed allocations
    HAS_PAGES = False


class Pages:
    """A reserved address range with memory attached page by page: base, page (bytes), have {page index: handle}."""

    def __init__(self, dev: "Device", size: int):
        self.dev = dev.dev.value
        self.prop = _Prop(type=1, handles=0, loc=_Loc(1, self.dev))   # pinned, not exported, on this card
        self.acc = _Acc(_Loc(1, self.dev), 3)                         # read + write
        g = C.c_size_t()
        ck(drv.cuMemGetAllocationGranularity(C.byref(g), C.byref(self.prop), 0), "page size")
        self.page = g.value
        self.n = max(1, (int(size) + self.page - 1) // self.page)
        p = u64()
        ck(drv.cuMemAddressReserve(C.byref(p), self.n * self.page, 0, u64(0), 0), "address range")
        self.base, self.have, self.big = p.value, {}, None

    def create(self, pages=1):
        h = C.c_ulonglong()
        ck(drv.cuMemCreate(C.byref(h), pages * self.page, C.byref(self.prop), 0), "page alloc")
        return h.value

    def put(self, i, h):
        a = u64(self.base + i * self.page)
        ck(drv.cuMemMap(a, self.page, 0, h, 0), "page map")
        ck(drv.cuMemSetAccess(a, self.page, C.byref(self.acc), 1), "page access")
        self.have[i] = h

    def take(self, i):
        ck(drv.cuMemUnmap(u64(self.base + i * self.page), self.page), "page unmap")
        return self.have.pop(i)

    def head(self, pages):
        """The first pages as one allocation that never moves."""
        if pages > 0:
            h = self.create(pages)
            try:
                ck(drv.cuMemMap(u64(self.base), pages * self.page, 0, h, 0), "map")
            except CudaError:
                drv.cuMemRelease(h)
                raise
            ck(drv.cuMemSetAccess(u64(self.base), pages * self.page, C.byref(self.acc), 1), "access")
            self.big = (pages, h)

    def free(self):
        for i in list(self.have):
            drv.cuMemRelease(self.take(i))
        if self.big:
            drv.cuMemUnmap(u64(self.base), self.big[0] * self.page)
            drv.cuMemRelease(self.big[1])
            self.big = None
        if self.base:
            drv.cuMemAddressFree(u64(self.base), self.n * self.page)
            self.base = 0


def host_alloc(n: int):
    p = vp()
    ck(drv.cuMemAllocHost_v2(C.byref(p), int(n)), "pinned alloc")
    return p.value


def host_dev(ptr: int) -> int:
    """Device address of pinned host memory from host_alloc (the GPU reads/writes it over PCIe)."""
    d = u64()
    ck(drv.cuMemHostGetDevicePointer_v2(C.byref(d), vp(ptr), 0), "host device pointer")
    return d.value


def new_stream():
    s = vp()
    ck(drv.cuStreamCreate(C.byref(s), 1), "stream")
    return s


def new_event():
    e = vp()
    ck(drv.cuEventCreate(C.byref(e), 2), "event")  # DISABLE_TIMING
    return e


def htod(dst: int, src_ptr: int, n: int, stream=None):
    if n <= 0:
        return
    if stream is None:
        # from pageable memory the call can return before the data lands; our streams are non-blocking, so wait
        ck(drv.cuMemcpyHtoD_v2(u64(dst), vp(src_ptr), n), "htod")
        ck(drv.cuCtxSynchronize(), "htod sync")
    else:
        ck(drv.cuMemcpyHtoDAsync_v2(u64(dst), vp(src_ptr), n, stream), "htod async")


def dtoh(dst_ptr: int, src: int, n: int, stream=None):
    if stream is None:
        ck(drv.cuMemcpyDtoH_v2(vp(dst_ptr), u64(src), n), "dtoh")
    else:
        ck(drv.cuMemcpyDtoHAsync_v2(vp(dst_ptr), u64(src), n, stream), "dtoh async")


def dtod(dst: int, src: int, n: int, stream=None):
    if stream is None:
        ck(drv.cuMemcpyDtoD_v2(u64(dst), u64(src), n), "dtod")
    else:
        ck(drv.cuMemcpyDtoDAsync_v2(u64(dst), u64(src), n, stream), "dtod async")


_recording = False       # a graph is being captured: nothing may wait for the GPU until it ends
_unwaited = False        # memory was cleared meanwhile: Graph.end() waits for it


def memset0(p: int, n: int):
    global _unwaited
    if n <= 0:
        return
    # the call returns before the GPU is done; our streams are non-blocking and would write into it meanwhile, so wait
    ck(drv.cuMemsetD8_v2(u64(p), 0, n), "memset")
    if _recording:
        _unwaited = True
    else:
        ck(drv.cuCtxSynchronize(), "memset sync")


def host_register(ptr: int, n: int) -> int:
    """Pin host pages (read-only, mapped) and return the device address the GPU reads them at."""
    ck(drv.cuMemHostRegister_v2(vp(ptr), n, 0x02 | 0x08), "host register")  # DEVICEMAP | READ_ONLY
    d = u64()
    ck(drv.cuMemHostGetDevicePointer_v2(C.byref(d), vp(ptr), 0), "host device pointer")
    return d.value


# ---------------------------------------------------------------------------------------- NVRTC compiler
class Module:
    """Compiles CUDA source with NVRTC for this card (cached), loads it, and exposes kernels by name."""

    def __init__(self, dev: Device, src: str, names: list[str], opts: list[str] | None = None, tag="duet"):
        src = src.lstrip("\ufeff")
        arch = f"sm_{dev.cc[0]}{dev.cc[1]}"
        opts = ["--std=c++17", f"--gpu-architecture={arch}", "--use_fast_math", "-default-device", "-DDUET_NVRTC=1"] + (opts or [])
        if CUDA_INC:
            opts.append(f"-I{CUDA_INC}")
        key = hashlib.sha256((src + "\0".join(opts) + "\0".join(names)).encode()).hexdigest()[:20]
        cache = Path(os.environ.get("DUET_CACHE_DIR") or HERE / "cache")
        cache.mkdir(parents=True, exist_ok=True)
        cub_p, map_p = cache / f"{tag}-{arch}-{key}.cubin", cache / f"{tag}-{arch}-{key}.names"
        if cub_p.exists() and map_p.exists():
            cubin = cub_p.read_bytes()
            lowered = dict(l.split("\t", 1) for l in map_p.read_text(encoding="utf-8").splitlines() if "\t" in l)
        else:
            cubin, lowered = self._compile(src, names, opts)
            cub_p.write_bytes(cubin)
            map_p.write_text("\n".join(f"{k}\t{v}" for k, v in lowered.items()), encoding="utf-8")
            for old in cache.glob(f"{tag}-{arch}-*"):
                if key not in old.name:
                    try: old.unlink()
                    except OSError: pass
        self.mod = vp()
        self._buf = C.create_string_buffer(cubin, len(cubin))
        ck(drv.cuModuleLoadData(C.byref(self.mod), self._buf), "module load")
        self.fn = {}
        for n in names:
            f = vp()
            ck(drv.cuModuleGetFunction(C.byref(f), self.mod, lowered[n].encode()), f"function {n}")
            drv.cuFuncSetAttribute(f, 8, 64 * 1024)  # MAX_DYNAMIC_SHARED_SIZE_BYTES: allow up to 64 KiB
            self.fn[n] = f.value

    @staticmethod
    def _compile(src, names, opts):
        prog = vp()
        ck_n = lambda r, w: (_ for _ in ()).throw(CudaError(f"nvrtc {w}: {nvrtc.nvrtcGetErrorString(r).decode()}")) if r else None
        ck_n(nvrtc.nvrtcCreateProgram(C.byref(prog), src.encode(), b"duet_kernels.cu", 0, None, None), "create")
        for n in names:
            ck_n(nvrtc.nvrtcAddNameExpression(prog, n.encode()), "name " + n)
        ob = [o.encode() for o in opts]
        arr = (C.c_char_p * len(ob))(*ob)
        r = nvrtc.nvrtcCompileProgram(prog, len(ob), arr)
        sz = C.c_size_t()
        nvrtc.nvrtcGetProgramLogSize(prog, C.byref(sz))
        log = C.create_string_buffer(sz.value)
        nvrtc.nvrtcGetProgramLog(prog, log)
        if r:
            raise CudaError("Duet kernel build failed:\n" + log.value.decode("utf-8", "replace")[-6000:])
        nvrtc.nvrtcGetCUBINSize(prog, C.byref(sz))
        cub = C.create_string_buffer(sz.value)
        ck_n(nvrtc.nvrtcGetCUBIN(prog, cub), "cubin")
        lowered = {}
        for n in names:
            p = C.c_char_p()
            ck_n(nvrtc.nvrtcGetLoweredName(prog, n.encode(), C.byref(p)), "lowered " + n)
            lowered[n] = p.value.decode()
        nvrtc.nvrtcDestroyProgram(C.byref(prog))
        return cub.raw, lowered


# ---------------------------------------------------------------------------------------- launches
_I, _F, _P = C.c_int, C.c_float, u64


class Arg:
    """Kernel argument markers: I(int), F(float), P(device pointer as int), raw ctypes otherwise."""


def launch(fn: int, grid, block, args, shmem=0, stream=None):
    if isinstance(grid, int): grid = (grid, 1, 1)
    elif len(grid) == 2: grid = (grid[0], grid[1], 1)
    if isinstance(block, int): block = (block, 1, 1)
    cargs = []
    for a in args:
        if isinstance(a, (C._SimpleCData, C.Structure)):
            cargs.append(a)
        elif isinstance(a, float):
            cargs.append(_F(a))
        elif isinstance(a, bool):
            cargs.append(_I(int(a)))
        elif isinstance(a, int):
            cargs.append(_I(a))
        else:
            raise TypeError(f"kernel arg {a!r}")
    ptrs = (vp * len(cargs))(*[C.cast(C.pointer(a), vp) for a in cargs])
    ck(drv.cuLaunchKernel(vp(fn), grid[0], grid[1], grid[2], block[0], block[1], block[2], shmem, stream, ptrs, None), "launch")


def P(x: int):
    """A device pointer argument."""
    return _P(x)


def I64(x: int):
    return C.c_int64(x)


def U64(x: int):
    return C.c_uint64(x)


class Graph:
    """Capture everything launched on a stream between begin() and end(); replay with run()."""

    def __init__(self, stream):
        self.stream, self.exe = stream, None

    def begin(self):
        global _recording
        ck(drv.cuStreamBeginCapture_v2(self.stream, 2), "capture")  # relaxed mode: memory may be made while capturing
        _recording = True

    def end(self):
        g = vp()
        global _recording, _unwaited
        _recording = False
        ck(drv.cuStreamEndCapture(self.stream, C.byref(g)), "end capture")
        if _unwaited:
            _unwaited = False
            ck(drv.cuCtxSynchronize(), "memset sync")
        e = vp()
        ck(drv.cuGraphInstantiateWithFlags(C.byref(e), g, 0), "instantiate")
        drv.cuGraphDestroy(g)
        self.exe = e

    def run(self):
        ck(drv.cuGraphLaunch(self.exe, self.stream), "graph launch")

    def drop(self):
        if self.exe:
            drv.cuGraphExecDestroy(self.exe)
            self.exe = None
