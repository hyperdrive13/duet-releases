"""Smaller picture files: shrink.py <out folder> <mode> <file>... or @<list.json>   prints one JSON line a file.
mode "same": every pixel stays as it is (PNG packed again and compared, JPEG tables rebuilt by mozjpeg).
mode "web": for pages, longest side at most 1920 and JPEG at quality 82. The originals are never touched here."""
import io
import json
import os
import sys

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 120_000_000


def shrink(data, mode):
    im = Image.open(io.BytesIO(data)); kind = im.format
    if kind not in ("PNG", "JPEG") or getattr(im, "is_animated", False):
        return None, "not a still PNG or JPEG"
    im.load(); info = {k: im.info[k] for k in ("icc_profile", "dpi") if k in im.info}
    big = mode == "web" and max(im.size) > 1920
    if kind == "JPEG":
        if mode == "web":
            im = ImageOps.exif_transpose(im)
            if big: im.thumbnail((1920, 1920), Image.LANCZOS)
            b = io.BytesIO(); im.save(b, "JPEG", quality=82, progressive=True, optimize=True, **info); data = b.getvalue()
        import mozjpeg_lossless_optimization as moz
        return moz.optimize(data, copy=moz.COPY_MARKERS.ALL), ""
    if big: im.thumbnail((1920, 1920), Image.LANCZOS)
    if "transparency" in im.info: info["transparency"] = im.info["transparency"]
    b = io.BytesIO(); im.save(b, "PNG", optimize=True, **info); out = b.getvalue()
    again = Image.open(io.BytesIO(out)); again.load()
    if again.mode != im.mode or again.size != im.size or again.tobytes() != im.tobytes() or again.getpalette() != im.getpalette():
        return None, "could not be packed without a change"
    return out, ""


out, mode, *files = sys.argv[1:]
if len(files) == 1 and files[0].startswith("@"):
    with open(files[0][1:], encoding="utf-8") as h: files = json.load(h)
for n, f in enumerate(files):
    row = {"file": f}
    try:
        with open(f, "rb") as h: data = h.read()
        new, why = shrink(data, mode)
        row["was"] = len(data)
        if new is None: row["why"] = why
        elif len(data) - len(new) < 1024: row["why"] = "already small"
        else:
            row["now"], row["made"] = len(new), os.path.join(out, str(n))
            with open(row["made"], "wb") as h: h.write(new)
    except Exception as e:  # noqa: BLE001
        row["why"] = str(e)[:200]
    print(json.dumps(row), flush=True)
