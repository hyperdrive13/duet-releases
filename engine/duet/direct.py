"""Direct NVMe loading for Duet Core 2: model weights are read straight from the drive with unbuffered, parallel reads
(Windows: FILE_FLAG_NO_BUFFERING, Linux: O_DIRECT) into pinned host memory and copied to the GPU from there.

Why: faster than page-faulting a memory map one 4 KB page at a time, it leaves no 20 GB copy in the OS file
cache, and the bytes come from the drive itself, not from a cached copy in RAM (on a PC whose RAM flips bits, the
cached copy can be wrong while the file is right). DUET_DIRECT_LOAD=0 turns it off (then the memory map is used).

Every block is read twice, into two different places in RAM, and compared before it is used; where they differ a third
read decides. A bit that flips in RAM on the way therefore never reaches the GPU. DUET_LOAD_VERIFY=0 reads once.

Linux filesystems without O_DIRECT (tmpfs, some FUSE and network mounts) are read through the page cache; the cached
pages are dropped before every read, so the second read still comes from the drive."""
from __future__ import annotations

import ctypes as C
import errno
import mmap
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

SECTOR = 4096
CHUNK = 8 << 20

_k32 = C.WinDLL("kernel32", use_last_error=True) if os.name == "nt" else None
if _k32:
    _k32.CreateFileW.restype = C.c_void_p
    _k32.CreateFileW.argtypes = [C.c_wchar_p, C.c_uint32, C.c_uint32, C.c_void_p, C.c_uint32, C.c_uint32, C.c_void_p]
    _k32.ReadFile.argtypes = [C.c_void_p, C.c_void_p, C.c_uint32, C.POINTER(C.c_uint32), C.c_void_p]
    _k32.CloseHandle.argtypes = [C.c_void_p]


class _OV(C.Structure):
    _fields_ = [("Internal", C.c_size_t), ("InternalHigh", C.c_size_t), ("Offset", C.c_uint32), ("OffsetHigh", C.c_uint32), ("hEvent", C.c_void_p)]


_same = C.cdll.msvcrt.memcmp if os.name == "nt" else C.CDLL(None).memcmp
_same.argtypes = [C.c_void_p, C.c_void_p, C.c_size_t]


class _WinIO:
    """The drive on Windows: handles, positioned unbuffered reads, page-aligned memory."""

    def open(self, path, random=False, share=1):
        h = _k32.CreateFileW(path, 0x80000000, share, None, 3, 0x20000000 | (0x10000000 if random else 0), None)   # read, NO_BUFFERING (| RANDOM)
        if not h or h == C.c_void_p(-1).value:
            raise OSError(f"cannot open {path} unbuffered ({C.get_last_error()})")
        return h

    def read(self, h, dst, n, pos, size):
        """Bytes read into address dst; 0 at the end of the file."""
        ov = _OV(0, 0, pos & 0xFFFFFFFF, pos >> 32, None)
        got = C.c_uint32(0)
        if not _k32.ReadFile(h, C.c_void_p(dst), n, C.byref(got), C.byref(ov)):
            err = C.get_last_error()
            if err in (38, 87) and pos >= size():     # at the end of the file: the part is in
                return 0
            raise OSError(f"unbuffered read failed at {pos} ({err})")
        return got.value

    def close(self, h):
        _k32.CloseHandle(h)

    def alloc(self, n):
        v = C.windll.kernel32.VirtualAlloc
        v.restype, v.argtypes = C.c_void_p, [C.c_void_p, C.c_size_t, C.c_uint32, C.c_uint32]
        p = v(None, n, 0x3000, 4)
        if not p:
            raise MemoryError("no memory for the load check")
        return p

    def free(self, p):
        C.windll.kernel32.VirtualFree(C.c_void_p(p), C.c_size_t(0), C.c_uint32(0x8000))


class _PosixIO:
    """The drive on Linux: O_DIRECT file descriptors and preadv (which lets other threads run while it waits)."""

    def __init__(self, osm=os, drop_direct=None):
        self.os, self.maps, self.buffered, self.told = osm, {}, set(), False     # osm: tests on Windows pass a stand-in
        self.drop_direct = drop_direct or self._drop_direct

    @staticmethod
    def _drop_direct(fd):
        import fcntl
        fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) & ~os.O_DIRECT)

    def _tell(self):
        if not self.told:
            self.told = True
            print("direct load: O_DIRECT is not usable here, reading through the page cache", file=sys.stderr)

    def open(self, path, random=False, share=1):
        flags = self.os.O_RDONLY | self.os.O_CLOEXEC
        try:
            return self.os.open(path, flags | self.os.O_DIRECT)
        except OSError as e:
            if e.errno != errno.EINVAL:
                raise
        fd = self.os.open(path, flags)
        self.buffered.add(fd)
        self._tell()
        return fd

    def read(self, fd, dst, n, pos, size):
        if pos >= size():
            return 0
        buf = (C.c_char * n).from_address(dst)
        while True:
            if fd in self.buffered:
                self.os.posix_fadvise(fd, pos, n, self.os.POSIX_FADV_DONTNEED)
            try:
                return self.os.preadv(fd, [buf], pos)
            except OSError as e:
                # an alignment or a kind of memory (driver-pinned) that O_DIRECT cannot use here
                if fd in self.buffered or e.errno not in (errno.EINVAL, errno.EFAULT, errno.EOPNOTSUPP):
                    raise OSError(e.errno, f"direct read failed at {pos}: {e.strerror}") from e
                self.drop_direct(fd)
                self.buffered.add(fd)
                self._tell()

    def close(self, fd):
        self.buffered.discard(fd)
        self.os.close(fd)

    def alloc(self, n):
        m = mmap.mmap(-1, n)
        p = C.addressof(C.c_char.from_buffer(m))
        self.maps[p] = m
        return p

    def free(self, p):
        self.maps.pop(p, None)        # unmapped with its last reference


_io = _WinIO() if os.name == "nt" else _PosixIO() if hasattr(os, "O_DIRECT") else None


def available() -> bool:
    return _io is not None and os.environ.get("DUET_DIRECT_LOAD", "1") != "0"

class DriveReader:
    """Reads parts of a file from the drive itself (no OS file cache). read() returns a view that is valid until
    the next read. For checking files; model loading uses Direct."""

    def __init__(self, path, block):
        import numpy as np
        self.np, self.path, self.size = np, str(path), os.path.getsize(path)
        self.h = _io.open(self.path, share=3)     # share read + write
        self.block = (block + SECTOR - 1) // SECTOR * SECTOR
        self.buf = _io.alloc(self.block)

    def read(self, pos):
        """The block that starts at pos (a multiple of 4096)."""
        need, done = min(self.block, self.size - pos), 0
        while done < need:
            got = _io.read(self.h, self.buf + done, self.block - done, pos + done, lambda: self.size)
            if not got:
                raise OSError(f"read failed at {pos + done}")
            done += got
        return self.np.frombuffer((C.c_uint8 * need).from_address(self.buf), self.np.uint8)

    def close(self):
        _io.close(self.h)
        _io.free(self.buf)


class Direct:
    def __init__(self, cu, threads: int = 6):
        self.cu = cu
        self.pool = ThreadPoolExecutor(max_workers=threads, thread_name_prefix="duet-load")
        self.local = threading.local()
        self.bufs = {}            # region name -> (ptr, capacity)
        self.sizes = {}
        self.bytes_read = 0
        self.verify = os.environ.get("DUET_LOAD_VERIFY", "1") != "0"
        self.repaired = 0         # blocks where RAM and drive disagreed
        self.shadow = {}          # reader thread -> two spare blocks to compare with
        self.lock = threading.Lock()

    def _handle(self, path: str):
        hs = getattr(self.local, "h", None)
        if hs is None:
            hs = self.local.h = {}
        h = hs.get(path)
        if h is None:
            h = hs[path] = _io.open(path, random=True)
        return h

    def _region(self, name: str, n: int) -> int:
        p, cap = self.bufs.get(name, (0, 0))
        if cap < n:
            if p: self.cu.drv.cuMemFreeHost(C.c_void_p(p))
            cap = (n + (64 << 20) - 1) // (64 << 20) * (64 << 20)
            p = self.cu.host_alloc(cap)
            self.bufs[name] = (p, cap)
        return p

    def reserve(self, name: str, n: int):
        """Makes a region big enough up front (on the thread that has the CUDA context)."""
        self._region(name, n)

    def _read_chunk(self, path, pos, dst, n):
        h = self._handle(path)
        done = 0
        while done < n:
            got = _io.read(h, dst + done, n - done, pos + done, lambda: self.sizes.get(path) or os.path.getsize(path))
            if got == 0:              # the end of the file: the part is in
                return
            done += got

    def _spare(self):
        """Two spare blocks for this reader thread (plain memory: the thread has no CUDA context)."""
        sp = getattr(self.local, "spare", None)
        if sp is None:
            sp = self.local.spare = (_io.alloc(CHUNK), _io.alloc(CHUNK))
        return sp

    def _read_checked(self, path, pos, dst, n):
        one, two = self._spare()
        size = self.sizes[path]
        need = min(n, size - pos)
        self._read_chunk(path, pos, dst, n)
        self._read_chunk(path, pos, one, n)
        if _same(dst, one, need) == 0:
            return
        self._read_chunk(path, pos, two, n)
        import numpy as np
        a, x, y = (np.frombuffer((C.c_uint8 * need).from_address(q), np.uint8) for q in (dst, one, two))
        a[:] = (a & x) | (a & y) | (x & y)          # each bit: what two of the three reads say
        with self.lock:
            self.repaired += 1

    def read(self, path: str, off: int, n: int, region: str = "main") -> int:
        """Reads bytes [off, off+n) of the file into pinned memory; returns their address (valid until the region is
        read again)."""
        start = off & ~(SECTOR - 1)
        end = (off + n + SECTOR - 1) & ~(SECTOR - 1)
        span = end - start
        base = self._region(region, span)
        size = self.sizes.get(path) or self.sizes.setdefault(path, os.path.getsize(path))
        # no read may start at or past the end of the file (the aligned span of the last tensor reaches beyond it)
        jobs = [self.pool.submit(self._read_checked if self.verify else self._read_chunk, path, start + i, base + i, min(CHUNK, span - i)) for i in range(0, span, CHUNK) if start + i < size]
        for j in jobs:
            j.result()
        with self.lock:
            self.bytes_read += span
        return base + (off - start)

    def close(self):
        for p, _ in self.bufs.values():
            try: self.cu.drv.cuMemFreeHost(C.c_void_p(p))
            except Exception: pass
        self.bufs.clear()
        for h in getattr(self.local, "h", {}).values():
            _io.close(h)
        self.pool.shutdown(wait=False)
