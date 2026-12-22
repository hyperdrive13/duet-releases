"""Duet bake: write an abliteration profile permanently into a model's weights (any GGUF or safetensors model).

Every matrix that writes into the residual stream (attention / SSM output, MLP or expert down projections)
gets W' = W - w * d (d^T W); the token embedding gets each row projected. Quantized tensors are re-quantized
to their own type, so the file layout and size stay identical. The original is never touched: the result is
a new copy.

  python bake.py --src MODEL(.gguf | folder with .safetensors) --profile ablation.json --out OUT [--scale 1]
  python bake.py --src M.gguf --profile p.json --check        quick in-memory check on a few tensors, writes nothing
"""
import argparse, ctypes, json, mmap, os, re, shutil, struct, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT_RX = re.compile(r"(attn_output|ssm_out|ffn_down|o_proj|out_proj|down_proj|dense_4h_to_h|c_proj|\.wo\.|\.w2\.)")
EMB_RX = re.compile(r"(token_embd|embed_tokens|\.wte\.|word_embeddings)")
LAYER_RX = re.compile(r"(?:blk|layers|h|layer)\.(\d+)\.")
SKIP_RX = re.compile(r"(norm|bias|scale|_b$|\.b$)")
ST_TYPES = {"F32": 0, "F16": 1, "BF16": 30}


def say(**ev):
    print(json.dumps(ev), flush=True)


def lib():
    so = HERE / ("duet_core.dll" if os.name == "nt" else "libduet_core.so")
    if os.name != "nt" and not so.exists():
        raise SystemExit("libduet_core.so is not built: run scripts/linux.sh cuda (needs the CUDA toolkit)")
    L = ctypes.CDLL(str(so))
    L.dc_bake.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_longlong, ctypes.c_longlong, ctypes.POINTER(ctypes.c_float), ctypes.c_int, ctypes.c_float, ctypes.c_int]
    L.dc_error.restype = ctypes.c_char_p
    return L


def gguf_tensors(path):
    """(name, type, dims, absolute data offset, byte size) for every tensor in one GGUF file."""
    SZ = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
    BLK = {0: (1, 4), 1: (1, 2), 30: (1, 2), 8: (32, 34), 12: (256, 144), 13: (256, 176), 14: (256, 210), 2: (32, 18), 3: (32, 20), 6: (32, 22), 7: (32, 24), 10: (256, 84), 11: (256, 110)}
    with open(path, "rb") as f:
        rd = f.read
        u32 = lambda: struct.unpack("<I", rd(4))[0]
        u64 = lambda: struct.unpack("<Q", rd(8))[0]
        rs = lambda: rd(u64()).decode("utf-8", "replace")

        def val(t):
            if t == 8:
                return rs()
            if t == 9:
                et, n = u32(), u64()
                if et in (8, 9):
                    return [val(et) for _ in range(n)]
                rd(SZ[et] * n)
                return None
            return struct.unpack({0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}[t], rd(SZ[t]))[0]
        if rd(4) != b"GGUF":
            raise SystemExit(f"not a GGUF file: {path}")
        u32()
        nt, nk = u64(), u64()
        align = 32
        for _ in range(nk):
            k = rs()
            v = val(u32())
            if k == "general.alignment":
                align = int(v)
        infos = []
        for _ in range(nt):
            name = rs()
            dims = [u64() for _ in range(u32())]
            t = u32()
            off = u64()
            infos.append((name, t, dims, off))
        start = (f.tell() + align - 1) // align * align
    out = []
    for name, t, dims, off in infos:
        n = 1
        for d in dims:
            n *= d
        be, bb = BLK.get(t, (1, 0))
        out.append((name, t, dims, start + off, n // be * bb))
    return out


def st_tensors(path):
    with open(path, "rb") as f:
        n = struct.unpack("<Q", f.read(8))[0]
        head = json.loads(f.read(n))
    base = 8 + n
    out = []
    for name, m in head.items():
        if name == "__metadata__":
            continue
        a, b = m["data_offsets"]
        out.append((name, ST_TYPES.get(m["dtype"], -1), list(reversed(m["shape"])), base + a, b - a))
    return out


def tensor_bytes(t, ne0, rows):
    be, bb = {0: (1, 4), 1: (1, 2), 30: (1, 2), 8: (32, 34), 12: (256, 144), 13: (256, 176), 14: (256, 210), 23: (256, 136)}[t]
    return ne0 * rows // be * bb


def check_copy(src, dst, jobs):
    """The new file against the original, both read straight from the drive: outside the tensors that were changed on
    purpose every byte must be the same. A copy of this size passes through RAM, and a PC whose RAM flips bits leaves
    single wrong bits in it. Wrong places are written again from the original and checked again. Returns places repaired."""
    import numpy as np
    sys.path.insert(0, str(HERE))
    size = os.path.getsize(src)
    if os.path.getsize(dst) != size:
        raise SystemExit(f"the copy of {src.name} has a different size")
    changed = sorted((off, off + tensor_bytes(t, ne0, rows)) for _, t, ne0, rows, off, _, _ in jobs)
    ch, fixed = 32 << 20, 0
    import direct
    ra, rb = direct.DriveReader(src, ch), direct.DriveReader(dst, ch)
    with open(dst, "r+b", buffering=0) as b2:
        for pos in range(0, size, ch):
            def both():
                x, y = ra.read(pos), rb.read(pos)
                m = x != y
                for lo, hi in changed:
                    if lo < pos + ch and hi > pos:
                        m[max(0, lo - pos):max(0, hi - pos)] = False
                return x, m
            for _ in range(4):
                x, m = both()
                bad = np.nonzero(m)[0]
                if not len(bad):
                    break
                fixed += len(bad)
                for i in bad.tolist():
                    b2.seek(pos + i); b2.write(bytes([int(x[i])]))
                b2.flush(); os.fsync(b2.fileno())
            else:
                raise SystemExit(f"{dst.name}: could not get a clean copy near byte {pos}: this PC's memory or drive returns wrong data")
            say(stage="verify", done=min(size, pos + ch), total=size, repaired=fixed)
    ra.close(); rb.close()
    return fixed


def plan(tensors, width, layer_w, scale, emb_w):
    """Which tensors to bake and how: (name, type, ne0, rows, abs offset, weight, mode)."""
    jobs = []
    for name, t, dims, off, size in tensors:
        if len(dims) < 2 or SKIP_RX.search(name.rsplit(".", 1)[0] if name.endswith(".weight") else name):
            continue
        ne0 = dims[0]
        rows = 1
        for d in dims[1:]:
            rows *= d
        if EMB_RX.search(name) and ne0 == width:
            jobs.append((name, t, ne0, rows, off, emb_w * scale, 1))
            continue
        if not OUT_RX.search(name) or dims[1] != width:
            continue
        m = LAYER_RX.search(name)
        w = layer_w[int(m.group(1))] if m and int(m.group(1)) < len(layer_w) else 0.0
        if w:
            jobs.append((name, t, ne0, rows, off, w * scale, 0))
    return jobs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--profile", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--scale", type=float, default=None, help="overrides the profile strength")
    ap.add_argument("--weights", default="", help="comma list of per-layer weights (overrides the profile)")
    ap.add_argument("--embed", type=float, default=1.0, help="strength on the token embedding (0 = leave it)")
    ap.add_argument("--norm-preserve", action="store_true", help="keep every weight column/row at its original length (protects capability)")
    ap.add_argument("--no-verify", action="store_true", help="skip the byte check of the new file against the original")
    ap.add_argument("--check", action="store_true", help="bake a few tensors in memory and verify; writes nothing")
    a = ap.parse_args()

    prof = json.loads(Path(a.profile).read_text(encoding="utf-8"))
    d = prof["direction"]
    width = len(d)
    layer_w = [float(v) for v in a.weights.split(",") if v.strip()] if a.weights.strip() else list(prof.get("weights", []))
    scale = float(prof.get("scale", 1.0) if a.scale is None else a.scale)
    D = (ctypes.c_float * width)(*d)
    L = lib()

    src = Path(a.src)
    if src.is_file() and src.suffix.lower() == ".gguf":
        files = sorted(src.parent.glob(re.sub(r"-\d{5}-of-(\d{5})\.gguf$", r"-*-of-\1.gguf", src.name))) if re.search(r"-\d{5}-of-\d{5}\.gguf$", src.name) else [src]
        reader = gguf_tensors
    elif src.is_dir() and list(src.glob("*.safetensors")):
        files = sorted(src.glob("*.safetensors"))
        reader = st_tensors
    elif src.is_file() and src.suffix.lower() == ".safetensors":
        files = [src]
        reader = st_tensors
    else:
        raise SystemExit("source must be a .gguf file or a folder/file of .safetensors")

    jobs = {f: plan(reader(f), width, layer_w, scale, a.embed) for f in files}
    NP = 2 if a.norm_preserve else 0
    total = sum(len(j) for j in jobs.values())
    if not total:
        raise SystemExit(f"no residual-writing tensors of width {width} found: is the profile for this model?")
    say(stage="plan", files=len(files), tensors=total, width=width, scale=scale)

    if a.check:
        import random
        f = files[0]
        picks = [j for j in jobs[f] if j[6] == 0][:2] + [j for j in jobs[f] if j[6] == 1][:1]
        with open(f, "rb") as fh:
            for name, t, ne0, rows, off, w, mode in picks:
                if mode == 1:
                    rows = min(rows, 64)
                else:
                    rows = width  # one slab is enough to check
                fh.seek(off)
                nbytes = (rows * ne0) // {8: 32, 12: 256, 13: 256, 14: 256}.get(t, 1) * {0: 4, 1: 2, 30: 2, 8: 34, 12: 144, 13: 176, 14: 210}[t]
                buf = bytearray(fh.read(nbytes))
                cb = (ctypes.c_char * len(buf)).from_buffer(buf)
                before = proj(L, t, cb, ne0, rows, D, width, mode)
                t0 = time.time()
                if L.dc_bake(ctypes.addressof(cb), t, ne0, rows, D, width, ctypes.c_float(w), mode | NP) != 0:
                    raise SystemExit("bake failed: " + L.dc_error().decode())
                after = proj(L, t, cb, ne0, rows, D, width, mode)
                say(stage="check", tensor=name, type=t, weight=w, direction_energy_before=before, after=after, ms=round((time.time() - t0) * 1000))
        return

    out = Path(a.out or (str(src.with_suffix("")) + "-duet-abliterated" + (".gguf" if src.suffix else "")))
    t0 = time.time()
    done = 0
    repaired = 0
    for f in files:
        dst = (out if len(files) == 1 and src.is_file() else out / f.name) if reader is gguf_tensors and len(files) == 1 else (out / f.name)
        dst.parent.mkdir(parents=True, exist_ok=True)
        say(stage="copy", file=f.name)
        shutil.copyfile(f, dst)
        with open(dst, "r+b") as fh, mmap.mmap(fh.fileno(), 0) as mm:
            for name, t, ne0, rows, off, w, mode in jobs[f]:
                cb = ctypes.c_char.from_buffer(mm, off)
                rc = L.dc_bake(ctypes.addressof(cb), t, ne0, rows, D, width, ctypes.c_float(w), mode | NP)
                del cb
                if rc != 0:
                    raise SystemExit(f"bake failed on {name}: " + L.dc_error().decode())
                done += 1
                say(stage="bake", tensor=name, done=done, total=total)
            mm.flush()
        if not a.no_verify:
            repaired += check_copy(f, dst, jobs[f])
    if reader is st_tensors:  # carry config, tokenizer and the rest
        for extra in src.iterdir() if src.is_dir() else []:
            if extra.is_file() and extra.suffix != ".safetensors":
                shutil.copy2(extra, out / extra.name)
    (out.parent if out.suffix else out).mkdir(parents=True, exist_ok=True)
    note = {"source": str(src), "profile": str(a.profile), "scale": scale, "tensors": total, "method": "duet-bake/1", "norm_preserve": bool(a.norm_preserve), "verified": not a.no_verify, "repaired_bytes": repaired, "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
    (Path(str(out) + ".duet-bake.json") if out.suffix else out / "duet-bake.json").write_text(json.dumps(note, indent=2), encoding="utf-8")
    say(stage="done", out=str(out), tensors=total, verified=not a.no_verify, repaired=repaired, seconds=round(time.time() - t0, 1))


def proj(L, t, cb, ne0, rows, D, width, mode):
    """Energy of the weights along d: sum over columns of (d . W[:, j])^2 (mode 0) or over rows of (d . r)^2 (mode 1)."""
    L.dc_dequant.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_longlong]
    n = ne0 * rows
    W = (ctypes.c_float * n)()
    L.dc_dequant(t, ctypes.addressof(cb), W, n)
    d = list(D)
    if mode == 1:
        return round(sum(sum(W[r * ne0 + i] * d[i] for i in range(width)) ** 2 for r in range(rows)), 6)
    c = [0.0] * ne0
    for i in range(width):
        di, o = d[i], i * ne0
        for j in range(ne0):
            c[j] += di * W[o + j]
    return round(sum(v * v for v in c), 6)


if __name__ == "__main__":
    main()
