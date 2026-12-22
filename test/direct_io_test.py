"""Direct drive reads on Windows and Linux (engine/duet/direct.py), and where Linux looks for NVRTC. No model, no GPU:
  python test/direct_io_test.py
Runs the reader this system uses, and the Linux reader on any system (on Windows against a stand-in for the os calls
that refuses unaligned reads the way O_DIRECT does)."""
import ast
import ctypes as C
import errno
import os
import sys
import tempfile
import types
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "engine" / "duet"
sys.path.insert(0, str(ENGINE))
import direct  # noqa: E402

passed = failed = 0


def ok(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1; print("ok  ", name)
    else:
        failed += 1; print("FAIL", name, extra)


class FakeOS:
    """os.open / preadv / posix_fadvise with O_DIRECT's rules, for a system that has none of them."""
    O_RDONLY, O_CLOEXEC, O_DIRECT, POSIX_FADV_DONTNEED = 0, 0o2000000, 0o40000, 4

    def __init__(self, open_direct=True, read_error=None):
        self.open_direct, self.read_error = open_direct, read_error
        self.direct, self.dropped = set(), []

    def open(self, path, flags):
        if flags & self.O_DIRECT and not self.open_direct:
            raise OSError(errno.EINVAL, "no O_DIRECT")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
        if flags & self.O_DIRECT:
            self.direct.add(fd)
        return fd

    def drop_direct(self, fd):
        self.direct.discard(fd)

    def preadv(self, fd, bufs, pos):
        n, addr = len(bufs[0]), C.addressof(bufs[0])
        if fd in self.direct:
            if self.read_error:
                raise OSError(self.read_error, "refused")
            if pos % 512 or n % 512 or addr % 512:
                raise OSError(errno.EINVAL, "unaligned")
        os.lseek(fd, pos, os.SEEK_SET)
        b = os.read(fd, n)
        C.memmove(addr, b, len(b))
        return len(b)

    def posix_fadvise(self, fd, pos, n, advice):
        self.dropped.append((pos, n))

    def close(self, fd):
        os.close(fd)


class FakeCu:
    """Pinned memory for Direct without CUDA."""
    def __init__(self, io):
        self.io = io
        self.drv = types.SimpleNamespace(cuMemFreeHost=lambda p: io.free(p.value))

    def host_alloc(self, n):
        return self.io.alloc(n)


def posix(fake):
    return direct._PosixIO(fake, fake.drop_direct)


def view(p, n):
    return np.frombuffer((C.c_uint8 * n).from_address(p), np.uint8).copy()


tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
path = os.path.join(tmp.name, "weights.bin")
size = 2 * direct.CHUNK + 12345
data = np.random.default_rng(1).integers(0, 256, size, dtype=np.uint8)
data.tofile(path)

cases = [("O_DIRECT rules", lambda: posix(FakeOS())), ("no O_DIRECT on this filesystem", lambda: posix(FakeOS(open_direct=False))),
         ("O_DIRECT refuses the memory", lambda: posix(FakeOS(read_error=errno.EFAULT)))]
if direct._io is not None:
    cases.insert(0, (f"this system ({type(direct._io).__name__})", lambda: type(direct._io)()))
if hasattr(os, "O_DIRECT") and os.path.isdir("/dev/shm"):      # tmpfs: O_DIRECT only since Linux 6.6
    shm = f"/dev/shm/duet-{os.getpid()}.bin"
    data.tofile(shm)
else:
    shm = None

real = direct._io
for name, make in cases:
    for p in [path] + ([shm] if shm and name.startswith("this system") else []):
        io = direct._io = make()
        label = name + (" on tmpfs" if p == shm else "")
        d = direct.Direct(FakeCu(io), threads=3)
        good = all(np.array_equal(view(d.read(p, off, n), n), data[off:off + n])
                   for off, n in ((0, size), (33, 5000), (4096, 4096), (direct.CHUNK - 7, 100), (size - 1, 1), (size - 70001, 70001)))
        ok(f"{label}: every span is right, up to the last byte", good)
        ok(f"{label}: nothing to repair", d.verify and d.repaired == 0)

        # a bit flips in RAM on the way in: the double read must catch it
        inner, hits = io.read, []

        def flip(h, dst, n, pos, size_, inner=inner, hits=hits):
            got = inner(h, dst, n, pos, size_)
            if pos == 0 and not hits:
                hits.append(1)
                C.c_uint8.from_address(dst + 77).value ^= 4
            return got
        io.read = flip
        ok(f"{label}: a flipped bit is repaired", np.array_equal(view(d.read(p, 0, 9000), 9000), data[:9000]) and d.repaired == 1)
        io.read = inner
        d.close()

        r = direct.DriveReader(p, 1 << 20)
        ok(f"{label}: DriveReader", all(np.array_equal(r.read(q), data[q:q + (1 << 20)]) for q in (0, 1 << 20, size // 4096 * 4096)))
        r.close()
        if isinstance(io, direct._PosixIO) and isinstance(io.os, FakeOS):
            ok(f"{label}: cached pages are dropped before buffered reads only", bool(io.os.dropped) == (name != "O_DIRECT rules"))

io = posix(FakeOS(read_error=errno.EIO))
h = io.open(path)
try:
    io.read(h, io.alloc(4096), 4096, 0, lambda: size); raised = False
except OSError as e:
    raised = e.errno == errno.EIO
ok("a real drive error is reported, not hidden by the fallback", raised)
io.close(h)
direct._io = real
if shm:
    os.unlink(shm)


# cu.py loads the NVIDIA driver when imported, so take single functions out of the source instead
def function(file, name, **env):
    tree = ast.parse((ENGINE / file).read_text(encoding="utf-8"))
    node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name)
    exec(compile(ast.Module([node], []), file, "exec"), env)  # noqa: S102 (our own source)
    return env[name]


root = Path(tmp.name)
for f in ("b/libnvrtc.so.12", "usr/local/cuda-12.4/lib64/libnvrtc.so.12", "home/lib64/libnvrtc.so.13", "b/libnvrtc-builtins.so.12.4"):
    (root / f).parent.mkdir(parents=True, exist_ok=True); (root / f).write_bytes(b"")
c = function("cu.py", "nvrtc_candidates", os=os, HERE=ENGINE)({"DUET_NVRTC": "/mine.so", "CUDA_HOME": str(root / "home")}, root / "b", str(root))
ours = [Path(x).relative_to(root).as_posix() if str(x).startswith(str(root)) else x for x in c]
ok("NVRTC: DUET_NVRTC, then bundled, CUDA_HOME, the toolkit, then by name",
   ours[:4] == ["/mine.so", "b/libnvrtc.so.12", "home/lib64/libnvrtc.so.13", "usr/local/cuda-12.4/lib64/libnvrtc.so.12"] and "libnvrtc.so.12" in ours, ours)
ram = function("cpu_engine.py", "_free_ram", os=os, C=C)()
ok("free RAM is known on this system", ram is not None and ram > 0.01, ram)

print(f"{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
