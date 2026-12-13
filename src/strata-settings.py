"""Duet's window on a Strata preset, worked out by Strata's own code (the Strata that is installed):

    python.exe strata-settings.py read NAME      the preset's choices, the last tune's result, and the same "All settings"
                                                  table Strata's Advanced screen shows (every engine setting with its default,
                                                  the value the tuner chose and your own value)
    python.exe strata-settings.py save NAME      reads a JSON object of changes on stdin and saves the preset with Strata's
                                                  own preset store (as the Advanced screen does); "save_as" saves a copy

Runs on Strata's bundled Python (terminal/<version>/python/python.exe). Prints one JSON object. Nothing is started; save
changes only the preset file (the next start of the preset uses it).
"""
import json
import os
import sys
from pathlib import Path

# The choices Duet may change, and what each accepts (None = Strata's recommendation for this computer).
CHOICES = ("context", "kv", "vision", "parallel", "mtp", "drafting", "draft_vocab", "gpus", "port", "tune", "tune_allow_small", "extra", "custom_label")


def _ctx(s):
    from strata_cli.launch import app as A
    from strata_cli.launch.catalog import Catalog
    catalog = Catalog()
    computer = catalog.computer()
    rows = catalog.rows(computer.raw, own=(s.family, s.model) if s.model_path and s.family and s.model else None)
    return A.Ctx(catalog=catalog, computer=computer, rows=rows, settings=s)


def _tune_running(preset_slug: str) -> bool:
    """Whether a Strata tune of this preset is running now (`strata.py tune auto launch-<slug>`)."""
    import subprocess
    want = f"launch-{preset_slug}"
    try:
        if os.name == "nt":
            out = subprocess.run(["powershell", "-NoProfile", "-Command",
                                  "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | ForEach-Object { $_.CommandLine }"],
                                 capture_output=True, text=True, timeout=20, creationflags=0x08000000).stdout
        else:
            out = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True, timeout=20).stdout
    except Exception:                                          # noqa: BLE001 - can't tell: trust the file
        return True
    return any(" tune " in line and want in line.split() for line in out.splitlines())


def read(name: str) -> dict:
    from strata_cli.launch import store, runner
    from strata_cli.launch.settings import slug
    s = store.load(name)
    ctx = _ctx(s)
    adv = ctx.advanced_rows()
    preset = s.to_dict()
    if preset.get("api_key"):
        preset["api_key"] = "(set)"                           # Duet never shows or needs the key itself
    tune = None
    try:
        tune = json.loads((runner.launch_dir(create=False) / f"{slug(s.name)}.tune.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    if tune and tune.get("state") == "running" and not _tune_running(slug(s.name)):
        tune = {**tune, "state": "stopped"}                    # its file says running, but no tune of this preset runs (it was stopped)
    # The memory formats this model's launch really passes on: Qwen3.6 (arch qwen35moe) takes the engine's own widths
    # (fp32 default, fp16, fp8, fp4); Strata's launcher drops int8 / q4_0 / k8v4 for it without a word.
    arch = str(((ctx.base_config() or {}).get("arch")) or "").lower()
    if arch == "qwen35moe":
        kv_choices, kv_default = ["fp32", "fp16", "fp8", "fp4"], "fp32"
    else:
        from strata_cli.launch import settings as S
        kv_choices, kv_default = list(S.KV_MODES), "int8"
    try:
        command = ctx.command_text()
    except Exception:                                          # noqa: BLE001 - the table is the point; the command is a bonus
        command = ""
    try:
        flags = ctx.flags_line()
    except Exception:                                          # noqa: BLE001
        flags = ""
    return {
        "ok": True,
        "preset": preset,
        "tune": tune,
        "rows": [{"name": r.name, "default": r.default, "tuned": r.tuned, "yours": r.yours, "description": r.description,
                  "experimental": r.experimental, "known": r.known} for r in adv],
        "engineNote": ctx.engine_note,
        "arch": arch,
        "kvChoices": kv_choices,
        "kvDefault": kv_default,
        "engineFlags": ctx.engine_flags or [],
        "command": command,
        "flags": flags,
    }


def save(name: str, changes: dict) -> dict:
    from strata_cli.launch import store, params as P
    from strata_cli.launch import settings as S
    s = store.load(name)
    bad = [k for k in changes if k not in CHOICES and k != "save_as"]
    if bad:
        raise ValueError(f"Duet can't change {', '.join(bad)}.")
    def one_of(key, allowed):
        v = changes[key]
        if v in (None, ""):
            return None
        if v not in allowed:
            raise ValueError(f"{key} must be one of {', '.join(allowed)} (or empty for the recommendation).")
        return v
    def number(key, lo, hi, *, empty_ok=True):
        v = changes[key]
        if v in (None, "") and empty_ok:
            return None
        n = int(v)
        if not lo <= n <= hi:
            raise ValueError(f"{key} must be from {lo} to {hi}.")
        return n
    warnings = []
    if "context" in changes:
        s.context = number("context", 2048, 1048576)
    if "kv" in changes:
        s.kv = one_of("kv", tuple(S.KV_MODES) + ("fp32", "fp4"))   # fp32 / fp4: Qwen3.6's own widths
    if "vision" in changes:
        s.vision = one_of("vision", S.VISION_MODES)
    if "parallel" in changes:
        s.parallel = number("parallel", 1, 64)
    if "mtp" in changes:
        s.mtp = one_of("mtp", ("on", "off", "auto"))
    if "drafting" in changes:
        s.drafting = one_of("drafting", S.DRAFTING_MODES)
    if "draft_vocab" in changes:
        s.draft_vocab = one_of("draft_vocab", S.DRAFT_VOCAB_MODES)
    if "gpus" in changes:
        g = changes["gpus"]
        s.gpus = None if g in (None, "", []) else [int(x) for x in (g if isinstance(g, list) else str(g).replace(" ", "").split(",")) if str(x) != ""]
    if "port" in changes:
        s.port = number("port", 1, 65535, empty_ok=False)
    if "tune" in changes:
        s.tune = one_of("tune", ("quick", "thorough", "skip")) or "skip"
    if "tune_allow_small" in changes:
        s.tune_allow_small = bool(changes["tune_allow_small"])
    if "custom_label" in changes:
        s.custom_label = (str(changes["custom_label"] or "").strip() or None)
    if "extra" in changes:
        extra = changes["extra"] or {}
        if not isinstance(extra, dict):
            raise ValueError("extra must be an object of setting names and values.")
        s.extra = {str(k).strip(): str(v) for k, v in extra.items() if str(k).strip()}
        try:                                                   # a name the engine does not list gets a warning, never a refusal (as Strata does)
            from strata_control import engine_component as ec
            rep = ec.status()
            exe = (rep.get("engine") or {}).get("exe") if rep.get("usable") else None
            text = P.engine_help_text(exe) if exe else None
            flags = sorted({p.name for p in P.parse_help(text)}) if text else None
        except Exception:                                      # noqa: BLE001
            flags = None
        for k in s.extra:
            w = P.check_name(k, flags)
            if w:
                warnings.append(w)
    # Qwen3.6 with its draft layer (--mtp N): Strata's launcher returns before it passes the memory format on, so the
    # format the person picked goes to the engine as an "All settings" value too (the engine takes --kv itself).
    if "kv" in changes:
        try:
            arch = str(((_ctx(s).base_config() or {}).get("arch")) or "").lower()
        except Exception:                                      # noqa: BLE001
            arch = ""
        if arch == "qwen35moe":
            if s.kv:
                s.extra = {**s.extra, "--kv": s.kv}
            elif "--kv" in s.extra:
                s.extra = {k: v for k, v in s.extra.items() if k != "--kv"}
    target = (changes.get("save_as") or "").strip() or s.name
    if target != s.name:
        store.check_name(target)
    saved = store.save(s, target)
    return {"ok": True, "saved": saved.name, "warnings": warnings}


def info(name: str) -> dict:
    """Address, API key, model name and context of the preset's launch (Strata's own launch_info, as `strata connect` uses it)."""
    from strata_cli.launch.cmd import launch_info
    got = launch_info(name) or {}
    return {"ok": True, "url": got.get("url"), "key": got.get("key"), "model": got.get("model"), "context": got.get("context"),
            "running": bool(got.get("running"))}


def catalog() -> dict:
    """The models Strata can download for this computer, with Strata's own fit verdict and recommendation (its model list)."""
    from strata_cli.launch.catalog import Catalog
    cat = Catalog()
    computer = cat.computer()
    out = []
    for r in cat.rows(computer.raw):
        if not getattr(r, "offered", True) and not r.installed:
            continue
        try:
            contexts = [int(c) for c in cat.contexts_for(r.family, r.model)]
        except Exception:                                      # noqa: BLE001
            contexts = []
        try:
            top = cat.max_context(r.family, r.model)
        except Exception:                                      # noqa: BLE001
            top = None
        out.append({"family": r.family, "familyTitle": r.family_title, "model": r.model, "id": r.id, "title": r.title, "about": r.about,
                    "downloadGb": r.download_gb, "needVramGb": r.need_vram_gb, "needRamGb": r.need_ram_gb, "verdict": r.verdict,
                    "words": r.sentence, "experimental": r.experimental, "images": r.images, "installed": r.installed,
                    "recommended": r.recommended, "custom": r.custom, "update": r.update, "credit": r.credit,
                    "contexts": contexts, "maxContext": top})
    try:
        line = computer.line()
    except Exception:                                          # noqa: BLE001
        line = ""
    return {"ok": True, "computer": line, "ramGb": getattr(computer, "ram_gb", None), "vramGb": computer.main_vram_gb, "models": out}


def main() -> int:
    # Strata's install folder: Duet passes it (DUET_STRATA_ROOT); else the private runtime's terminal/<version>/python/python.exe
    root = Path(os.environ.get("DUET_STRATA_ROOT") or Path(sys.executable).resolve().parent.parent)
    sys.path.insert(0, str(root))
    args = sys.argv[1:]
    if len(args) == 1:                                        # the first form: just a name
        args = ["read", *args]
    action, name = (args + ["", ""])[:2]
    try:
        if action == "read":
            out = read(name)
        elif action == "save":
            out = save(name, json.loads(sys.stdin.read() or "{}"))
        elif action == "info":
            out = info(name)
        elif action == "catalog":
            out = catalog()
        else:
            out = {"ok": False, "error": f"Unknown action {action!r}: read, save, info or catalog."}
    except Exception as e:                                     # noqa: BLE001 - one plain answer for Duet
        out = {"ok": False, "error": str(e) if isinstance(e, ValueError) else f"{type(e).__name__}: {e}"}
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
