"""GGUF reader for Duet Core 2: metadata + tensor table, tensors read in place from a memory map."""
from __future__ import annotations

import mmap
import struct

import numpy as np

BLOCK = {0: (1, 4), 1: (1, 2), 30: (1, 2), 8: (32, 34), 12: (256, 144), 13: (256, 176), 14: (256, 210), 20: (32, 18), 23: (256, 136),
         2: (32, 18), 3: (32, 20), 6: (32, 22), 7: (32, 24), 10: (256, 84), 11: (256, 110), 16: (256, 66), 17: (256, 74),
         18: (256, 98), 19: (256, 50), 21: (256, 110), 22: (256, 82), 29: (256, 56)}   # sizes known; kernels exist for a subset


def row_bytes(t: int, n: int) -> int:
    be, bb = BLOCK[t]
    return n // be * bb


class Tensor:
    __slots__ = ("name", "type", "ne", "file", "off", "bytes", "dev", "host_addr")

    def __init__(self, name, t, ne, f, off):
        self.name, self.type, self.ne, self.file, self.off = name, t, list(ne) + [1] * (4 - len(ne)), f, off
        n = 1
        for v in self.ne[1:]:
            n *= v
        self.bytes = row_bytes(t, self.ne[0]) * n if t in BLOCK else 0
        self.dev = 0
        self.host_addr = 0

    @property
    def rb(self):
        return row_bytes(self.type, self.ne[0])

    @property
    def rows(self):
        return self.ne[1] * self.ne[2] * self.ne[3]

    def raw(self) -> np.ndarray:
        """The tensor's bytes (a view into the mapped file; no copy)."""
        return self.file.arr[self.off:self.off + self.bytes]


class File:
    def __init__(self, path: str):
        self.path = path
        self.fh = open(path, "rb")
        self.mm = mmap.mmap(self.fh.fileno(), 0, access=mmap.ACCESS_READ)
        self.arr = np.frombuffer(self.mm, dtype=np.uint8)
        self.addr = _addr(self.arr)  # address of the mapping (for pinning / zero-copy)

    def close(self):
        self.arr = None
        try: self.mm.close()
        except Exception: pass
        self.fh.close()


def _addr(a: np.ndarray) -> int:
    return a.__array_interface__["data"][0]


def read(paths: list[str]):
    """Returns (meta: dict, tensors: dict name -> Tensor, files)."""
    meta, tensors, files = {}, {}, []
    for p in paths:
        f = File(p)
        files.append(f)
        b = f.mm
        pos = 0

        def rd(fmt):
            nonlocal pos
            v = struct.unpack_from("<" + fmt, b, pos)
            pos += struct.calcsize("<" + fmt)
            return v

        def rs():
            (n,) = rd("Q")
            nonlocal pos
            s = b[pos:pos + n].decode("utf-8", "replace")
            pos += n
            return s

        scal = {0: "B", 1: "b", 2: "H", 3: "h", 4: "I", 5: "i", 6: "f", 7: "?", 10: "Q", 11: "q", 12: "d"}

        def val(t):
            nonlocal pos
            if t == 8:
                return rs()
            if t == 9:
                et, n = rd("IQ")
                if et == 8:
                    return [rs() for _ in range(n)]
                fmt = scal[et]
                sz = struct.calcsize("<" + fmt)
                if n > 4096:  # big arrays (tokenizer tables): skip, core.py reads them itself
                    pos += n * sz
                    return None
                return list(rd("%d%s" % (n, fmt)))
            return rd(scal[t])[0]

        if rd("I")[0] != 0x46554747:
            raise ValueError(f"{p}: not a GGUF file")
        _ver, nt, nk = rd("IQQ")
        for _ in range(nk):
            k = rs()
            (t,) = rd("I")
            v = val(t)
            if v is not None and k not in meta:
                meta[k] = v
        infos = []
        for _ in range(nt):
            name = rs()
            (nd,) = rd("I")
            ne = rd("%dQ" % nd)
            (t,) = rd("I")
            (off,) = rd("Q")
            infos.append((name, t, ne, off))
        align = int(meta.get("general.alignment", 32))
        data = (pos + align - 1) // align * align
        for name, t, ne, off in infos:
            tensors[name] = Tensor(name, t, ne, f, data + off)
    return meta, tensors, files
