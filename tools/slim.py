"""Makes a slimmer copy of a GGUF model: tensors stored in Q8_0, Q6_K or Q5_K become Q5_K or Q4_K, so that every expert fits on the card.

  python tools/slim.py <model.gguf> <new.gguf> [--to q5_k|q4_k] [--tensors ffn_down_exps]
  python tools/slim.py <model.gguf> <new.gguf> --check        makes everything again and compares it with the file

The original is only read. Everything else in the file stays byte for byte as it is. The numbers are made on the graphics
card (32 values at a time: the scale and offset with the smallest weighted error out of 16 tries, as K-quants are meant to be
made), then read back from the drive and compared with what the card gave. Whether the copy is as good as the original is for the
exam and the text-prediction test to say, not for this program."""
import argparse, hashlib, os, re, struct, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "engine" / "duet"))
import numpy as np  # noqa: E402
import cu, gguf  # noqa: E402

SRC = r'''
typedef unsigned char u8; struct dh16 { unsigned short x; };
__device__ float dh2f(dh16 h) { float f; asm("cvt.f32.f16 %0, %1;" : "=f"(f) : "h"(h.x)); return f; }
__device__ dh16 df2h(float f) { dh16 h; asm("cvt.rn.f16.f32 %0, %1;" : "=h"(h.x) : "f"(f)); return h; }
__device__ float wsum(float v) { for (int o = 16; o; o >>= 1) v += __shfl_xor_sync(0xffffffff, v, o); return v; }
__device__ float wmax(float v) { for (int o = 16; o; o >>= 1) v = fmaxf(v, __shfl_xor_sync(0xffffffff, v, o)); return v; }
// value i of a Q6_K block: 4 low bits, 2 high bits, a signed scale for 16 values
__device__ float q6(const u8* B, int i) {
  int il = i >> 7, j = i & 127, s = j >> 5, l = j & 31;
  int lo = B[il * 64 + (s & 1) * 32 + l]; lo = s < 2 ? lo & 15 : lo >> 4;
  int q = (lo | (((B[128 + il * 32 + l] >> (2 * s)) & 3) << 4)) - 32;
  return dh2f(*(const dh16*)(B + 208)) * (float)((const signed char*)B)[192 + (i >> 4)] * (float)q;
}
// value i of a Q5_K block: 4 low bits, the fifth bit apart, a scale and an offset (6 bits each) for 32 values
__device__ float q5(const u8* B, int i) {
  int g = i >> 5, n = i >> 6, j = i & 31, h = g & 1; const u8* s = B + 4;
  int lo = B[48 + n * 32 + j]; lo = h ? lo >> 4 : lo & 15;
  int q = lo | (((B[16 + j] >> (2 * n + h)) & 1) << 4);
  int a = g < 4 ? s[g] & 63 : (s[g + 4] & 15) | ((s[g - 4] >> 6) << 4), m = g < 4 ? s[g + 4] & 63 : (s[g + 4] >> 4) | ((s[g] >> 6) << 4);
  return dh2f(*(const dh16*)B) * a * q - dh2f(*(const dh16*)(B + 2)) * m;
}
// value i of eight Q8_0 blocks: a scale and 32 signed bytes each
__device__ float q8(const u8* B, int i) { const u8* b = B + 34 * (i >> 5); return dh2f(*(const dh16*)b) * (float)((const signed char*)b)[2 + (i & 31)]; }
// one block of 256 values, one thread a value, one warp a group of 32. BITS 4 or 5. err: [sum of squared errors, sum of squares]
template <int BITS, int T> __global__ void slim(const u8* in, u8* out, double* err) {
  __shared__ float sc[8], mn[8], ds[8], dm[8]; __shared__ int L[256]; __shared__ float e[256], p[256];
  const int NM = (1 << BITS) - 1, OB = BITS == 5 ? 176 : 144;
  int i = threadIdx.x, w = i >> 5, lane = i & 31;
  const u8* B = in + (size_t)blockIdx.x * (T == 14 ? 210 : T == 13 ? 176 : 272); u8* O = out + (size_t)blockIdx.x * OB;
  float x = T == 14 ? q6(B, i) : T == 13 ? q5(B, i) : q8(B, i), av = sqrtf(wsum(x * x) / 32.f), wt = av + fabsf(x);
  float lo = -wmax(-x), hi = wmax(x);
  if (lo > 0.f) lo = 0.f;
  float SW = wsum(wt), SX = wsum(wt * x), bs = 0.f, bm = lo, be = 1e30f;
  if (hi > lo) {
    for (int t = -1; t < 16; t++) {                       // t = -1: the plain range
      float is = t < 0 ? NM / (hi - lo) : ((BITS == 5 ? -0.5f : -1.f) + 0.1f * t + NM) / (hi - lo);
      float l = fminf(fmaxf(rintf(is * (x - lo)), 0.f), (float)NM);
      float sl = wsum(wt * l), sl2 = wsum(wt * l * l), sxl = wsum(wt * x * l), D = SW * sl2 - sl * sl;
      float s, m;
      if (t < 0) { s = 1.f / is; m = lo; }
      else if (D > 0.f) { s = (SW * sxl - SX * sl) / D; m = (sl2 * SX - sl * sxl) / D; if (m > 0.f) { m = 0.f; s = sl2 > 0.f ? sxl / sl2 : 0.f; } }
      else continue;
      float d = s * l + m - x, er = wsum(wt * d * d);
      if (er < be) { be = er; bs = s; bm = m; }
    }
  }
  if (!lane) { sc[w] = bs; mn[w] = -bm; }
  __syncthreads();
  float ms = 0.f, mm = 0.f; for (int j = 0; j < 8; j++) { ms = fmaxf(ms, sc[j]); mm = fmaxf(mm, mn[j]); }
  int ls = ms > 0.f ? min(63, (int)rintf(63.f * sc[w] / ms)) : 0, lm = mm > 0.f ? min(63, (int)rintf(63.f * mn[w] / mm)) : 0;
  dh16 hs = df2h(ms / 63.f), hm = df2h(mm / 63.f);
  float a = dh2f(hs) * ls, b = dh2f(hm) * lm;
  int l = a > 0.f ? (int)fminf(fmaxf(rintf((x + b) / a), 0.f), (float)NM) : 0;
  L[i] = l; float d = a * l - b - x; e[i] = d * d; p[i] = x * x;
  if (!lane) { ds[w] = (float)ls; dm[w] = (float)lm; }
  __syncthreads();
  if (i < OB) O[i] = 0;
  __syncthreads();
  if (!i) {
    *(dh16*)O = hs; *(dh16*)(O + 2) = hm;
    u8* s = O + 4;
    for (int j = 0; j < 8; j++) { int q = (int)ds[j], m = (int)dm[j]; if (j < 4) { s[j] |= q; s[j + 4] |= m; } else { s[j + 4] = (q & 15) | ((m & 15) << 4); s[j - 4] |= (q >> 4) << 6; s[j] |= (m >> 4) << 6; } }
    double A = 0, Q = 0; for (int j = 0; j < 256; j++) { A += e[j]; Q += p[j]; }
    atomicAdd(err, A); atomicAdd(err + 1, Q);
  }
  u8* qs = O + (BITS == 5 ? 48 : 16);
  if (i < 128) { int n = i >> 5, j = i & 31; qs[i] = (L[64 * n + j] & 15) | ((L[64 * n + j + 32] & 15) << 4); }
  if (BITS == 5 && i < 32) { int h = 0; for (int n = 0; n < 4; n++) h |= ((L[64 * n + i] >> 4) << (2 * n)) | ((L[64 * n + i + 32] >> 4) << (2 * n + 1)); O[16 + i] = (u8)h; }
}
'''
NEW = {"q5_k": (13, 176, 5), "q4_k": (12, 144, 4)}
OLD = {14: 210, 13: 176, 8: 272}      # what is read: bytes of 256 values


def main():
    p = argparse.ArgumentParser(); p.add_argument("src"); p.add_argument("dst"); p.add_argument("--to", default="q5_k", choices=NEW); p.add_argument("--tensors", default="ffn_down_exps"); p.add_argument("--check", action="store_true"); a = p.parse_args()
    typ, bb, bits = NEW[a.to]
    if os.path.exists(a.dst) != a.check: sys.exit("the new file exists already (--check compares it)" if not a.check else "there is no such file to check")
    meta, T, files = gguf.read([a.src])
    order = sorted(T.values(), key=lambda t: t.off); first = order[0].off; align = int(meta.get("general.alignment", 32))
    pick = [t for t in order if OLD.get(t.type, 0) > bb and re.search(a.tensors, t.name)]
    if not pick: sys.exit("nothing in Q8_0, Q6_K or Q5_K matches")
    head = bytearray(files[0].mm[:first])
    # the header keeps its length: only type and place of the tensors change
    off, place = 0, {}
    for t in order:
        n = t.bytes // OLD[t.type] * bb if t in pick else t.bytes
        place[t.name] = (off, n); off += (n + align - 1) // align * align
    for t in order:
        nm = t.name.encode(); nd = max(i + 1 for i in range(4) if t.ne[i] > 1) if any(v > 1 for v in t.ne) else 1
        for d in range(nd, 5):
            key = struct.pack("<Q", len(nm)) + nm + struct.pack("<I", d) + struct.pack(f"<{d}Q", *t.ne[:d]) + struct.pack("<IQ", t.type, t.off - first)
            at = head.find(key)
            if at >= 0: break
        else: sys.exit(f"{t.name}: not found in the header")
        struct.pack_into("<IQ", head, at + len(key) - 12, typ if t in pick else t.type, place[t.name][0])
    dev = cu.Device(); mod = cu.Module(dev, SRC, [f"slim<{bits}, {t}>" for t in OLD], tag="slim"); big = max(t.bytes for t in pick); I, O, E = cu.malloc(big), cu.malloc(big), cu.malloc(16)
    import direct
    rd = direct.Direct(cu); t0 = time.time(); saved = 0; worst = (0, "")
    Path(a.dst).parent.mkdir(parents=True, exist_ok=True)
    out, sums = a.dst if a.check else a.dst + ".part", {"": hashlib.sha256(head).digest()}
    with open(os.devnull if a.check else out, "wb", buffering=0) as f:
        f.write(head)
        for t in order:
            ptr = rd.read(t.file.path, t.off, t.bytes, region="slim")       # read twice and compared (bad RAM)
            if t in pick:
                sb = OLD[t.type]; n = t.bytes // sb; cu.memset0(E, 16); cu.htod(I, ptr, t.bytes)
                for c in range(0, n, 1 << 20):
                    m = min(n - c, 1 << 20); cu.launch(mod.fn[f"slim<{bits}, {t.type}>"], m, 256, [cu.U64(I + sb * c), cu.U64(O + bb * c), cu.U64(E)], stream=dev.stream)
                dev.sync(); buf = np.empty(n * bb, np.uint8); cu.dtoh(buf.ctypes.data, O, buf.nbytes); e = np.empty(2, np.float64); cu.dtoh(e.ctypes.data, E, 16)
                chk = np.empty_like(buf); cu.dtoh(chk.ctypes.data, O, chk.nbytes)
                if not np.array_equal(buf, chk): sys.exit(f"{t.name}: two readings of the card differ (bad RAM), run again")
                r = float(np.sqrt(e[0] / e[1])); worst = max(worst, (r, t.name)); saved += t.bytes - buf.nbytes
            else: buf = np.ctypeslib.as_array((cu.C.c_uint8 * t.bytes).from_address(ptr))
            sums[t.name] = hashlib.sha256(memoryview(buf)).digest()        # before it goes anywhere
            if not a.check:
                assert f.tell() == first + place[t.name][0], t.name
                f.write(memoryview(buf)); f.write(b"\0" * ((-buf.nbytes) % align))
        if not a.check: f.flush(); os.fsync(f.fileno())
    # every tensor as it is on the drive (read past Windows' copy in RAM, twice), against what it has to be
    bad = [n for n, at, size in [("", 0, first)] + [(t.name, first + place[t.name][0], place[t.name][1]) for t in order]
           if hashlib.sha256((cu.C.c_uint8 * size).from_address(rd.read(out, at, size, region="slim"))).digest() != sums[n]]
    for x in files: x.close()
    if bad: sys.exit(f"{'different' if a.check else 'written wrong'}: {len(bad)} parts, first {bad[:3]}")
    if a.check: print(f"the file is right: {len(order)} tensors compared in {time.time() - t0:.0f} s"); return
    os.replace(out, a.dst)
    print(f"{len(pick)} tensors to {a.to}: {saved / 2**20:.0f} MB smaller, largest relative error {worst[0]:.4f} ({worst[1]}), {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
