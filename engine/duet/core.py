"""Duet Core host side: GGUF metadata, byte-level BPE tokenizer, chat template, conversation cache, and the
generate() loop over duet_core.dll. Used by engine/host.py as kind "duet". See docs/DUET-ENGINE.md."""
from __future__ import annotations

import codecs
import ctypes
import re
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROLE = {"owner": "user", "duet": "assistant", "frame": "system"}
# the shared start of a prompt (template + system prompt) is snapshotted from this many tokens (_prime)
SYS_SNAP_MIN = int(__import__("os").environ.get("DUET_SYS_SNAP_MIN", "32"))


# ----------------------------------------------------------------------------------------------- GGUF meta
def read_meta(path: str) -> dict:
    """Metadata of a GGUF file (keys and values, arrays included), without the tensors."""
    out = {}
    with open(path, "rb") as f:
        def rd(fmt):
            return struct.unpack("<" + fmt, f.read(struct.calcsize("<" + fmt)))

        def rstr():
            (n,) = rd("Q")
            return f.read(n).decode("utf-8", "replace")

        scal = {0: "B", 1: "b", 2: "H", 3: "h", 4: "I", 5: "i", 6: "f", 7: "?", 10: "Q", 11: "q", 12: "d"}

        def val(t):
            if t == 8:
                return rstr()
            if t == 9:
                et, n = rd("IQ")
                if et == 8:
                    return [rstr() for _ in range(n)]
                fmt = scal[et]
                return list(struct.unpack("<%d%s" % (n, fmt), f.read(n * struct.calcsize("<" + fmt))))
            return rd(scal[t])[0]

        if f.read(4) != b"GGUF":
            raise ValueError("not a GGUF file")
        _ver, _nt, nk = rd("IQQ")
        for _ in range(nk):
            k = rstr()
            (t,) = rd("I")
            out[k] = val(t)
    return out


def _hf():
    import sys as _s
    if str(HERE) not in _s.path:
        _s.path.insert(0, str(HERE))
    import hf
    return hf


def shards(path: str) -> list[str]:
    """All files of a split GGUF (name-0000N-of-0000M.gguf), in order; a single file otherwise.
    A Hugging Face folder (or one of its .safetensors files) is passed on as the folder."""
    if _hf().is_hf(path):
        return [str(_hf().folder(path))]
    p = Path(path)
    m = re.match(r"^(.*)-(\d{5})-of-(\d{5})\.gguf$", p.name, re.I)
    if not m:
        return [str(p)]
    n = int(m.group(3))
    files = [p.with_name(f"{m.group(1)}-{i:05d}-of-{m.group(3)}.gguf") for i in range(1, n + 1)]
    missing = [f.name for f in files if not f.exists()]
    if missing:
        raise FileNotFoundError("missing parts: " + ", ".join(missing))
    return [str(f) for f in files]


# ----------------------------------------------------------------------------------------------- tokenizer
def _byte_map():
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return {b: chr(c) for b, c in zip(bs, cs)}


PRE = {
    # Qwen 2/3/3.5 style pre-tokenizer.
    "qwen": r"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?[\p{L}\p{M}]+|\p{N}| ?[^\s\p{L}\p{M}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+",
    "gpt2": r"'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+",
}


class BPE:
    def __init__(self, meta: dict):
        import regex
        if meta.get("tokenizer.ggml.model") != "gpt2":
            raise ValueError("Duet Core v1 reads byte-level BPE tokenizers (tokenizer.ggml.model = gpt2)")
        self.tokens = meta["tokenizer.ggml.tokens"]
        self.types = meta.get("tokenizer.ggml.token_type") or [1] * len(self.tokens)
        self.ids = {t: i for i, t in enumerate(self.tokens)}
        self.ranks = {}
        for i, m in enumerate(meta.get("tokenizer.ggml.merges") or []):
            a, _, b = m.partition(" ")
            self.ranks[(a, b)] = i
        pre = str(meta.get("tokenizer.ggml.pre", ""))
        self.pat = regex.compile(PRE["qwen"] if pre.startswith("qwen") or not pre else PRE.get(pre, PRE["gpt2"]))
        self.bmap = _byte_map()
        self.unmap = {c: b for b, c in self.bmap.items()}
        self.special = {t: i for i, t in enumerate(self.tokens) if self.types[i] in (3, 4) and t}
        self.split = regex.compile("(" + "|".join(regex.escape(s) for s in sorted(self.special, key=len, reverse=True)) + ")") if self.special else None
        self.cache = {}

    def _bpe(self, word: str) -> list[int]:
        hit = self.cache.get(word)
        if hit is not None:
            return hit
        parts = list(word)
        while len(parts) > 1:
            best, bi = None, -1
            for i in range(len(parts) - 1):
                r = self.ranks.get((parts[i], parts[i + 1]))
                if r is not None and (best is None or r < best):
                    best, bi = r, i
            if best is None:
                break
            parts[bi:bi + 2] = [parts[bi] + parts[bi + 1]]
        out = []
        for p in parts:
            i = self.ids.get(p)
            if i is None:  # fall back to single bytes
                out.extend(self.ids[c] for c in p if c in self.ids)
            else:
                out.append(i)
        if len(self.cache) < 200000:
            self.cache[word] = out
        return out

    def encode(self, text: str) -> list[int]:
        out = []
        chunks = self.split.split(text) if self.split else [text]
        for ch in chunks:
            if not ch:
                continue
            if ch in self.special:
                out.append(self.special[ch])
                continue
            for piece in self.pat.findall(ch):
                out.extend(self._bpe("".join(self.bmap[b] for b in piece.encode("utf-8"))))
        return out

    def piece_bytes(self, tid: int) -> bytes:
        t = self.tokens[tid]
        if self.types[tid] in (3, 4):
            return t.encode("utf-8")
        return bytes(self.unmap.get(c, 32) for c in t)


# ----------------------------------------------------------------------------------------------- engine
class DuetCore:
    def __init__(self, args):
        import jinja2.sandbox
        import os as _os
        self.paths = shards(args.model)
        if _hf().is_hf(self.paths[0]):
            meta = _hf().tokenizer_meta(Path(self.paths[0]))
            meta["general.name"] = Path(self.paths[0]).name
        else:
            meta = read_meta(self.paths[0])
        self.tok = BPE(meta)
        self.name = (meta.get("general.name") or Path(args.model).stem).lower().replace(" ", "-")
        self.backend = _os.environ.get("DUET_ENGINE") or getattr(args, "engine_backend", None) or "core2"
        if self.backend == "dll":  # the first Duet Core (needs a Visual Studio build of core.cu)
            dll = HERE / ("duet_core.dll" if _os.name == "nt" else "libduet_core.so")   # Linux: scripts/linux.sh cuda
            if not dll.exists():
                raise RuntimeError("Duet Core DLL is not built")
            lib = ctypes.CDLL(str(dll))
        else:  # Duet Core 2: NVRTC kernels + driver API, no compiler needed
            import sys as _sys
            _sys.path.insert(0, str(HERE))
            import dcore
            lib = dcore.Lib()
        lib.dc_error.restype = ctypes.c_char_p
        lib.dc_info.restype = ctypes.c_char_p
        lib.dc_load.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_float, ctypes.c_int]
        lib.dc_eval.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int, ctypes.c_int]
        lib.dc_sample.argtypes = [ctypes.c_float, ctypes.c_int, ctypes.c_float, ctypes.c_float, ctypes.c_float, ctypes.c_int]
        lib.dc_seed.argtypes = [ctypes.c_uint]
        self.lib = lib
        ctx = int(getattr(args, "ctx", 32768) or 32768)
        reserve = float(getattr(args, "vram_reserve", 2.5) or 2.5)
        # qwen35moe pairs query/key heads with value heads by tiling (h % n_k_heads): mode 1.
        kmap = int(getattr(args, "kmap", 1) if getattr(args, "kmap", None) is not None else 1)
        import os as _os  # CPU expert tier (cpu_tier.py) is set up at load: threads 0 = off, -1 = auto
        _t = getattr(args, "cpu_threads", None)
        _m = str(getattr(args, "cpu_experts", "") or "").strip()
        if _m:
            _os.environ["DUET_CPU_EXPERTS"] = _m
        if _t == 0:
            _os.environ["DUET_CPU_EXPERTS"] = "0"
        elif _t and int(_t) > 0:
            _os.environ["DUET_CPU_THREADS"] = str(int(_t))
        if lib.dc_load("\n".join(self.paths).encode("utf-8"), ctx, reserve, kmap) != 0:
            raise RuntimeError("Duet Core: " + lib.dc_error().decode("utf-8", "replace"))
        self.ctx = ctx
        import os
        threads = getattr(args, "cpu_threads", None)
        threads = max(1, (os.cpu_count() or 8) // 2) if threads in (None, -1) else int(threads)
        lib.dc_cpu.argtypes = [ctypes.c_int, ctypes.c_int]
        lib.dc_cpu(threads, int(getattr(args, "promote", 4) or 4))
        env = jinja2.sandbox.ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
        env.globals["raise_exception"] = lambda m: (_ for _ in ()).throw(Exception(m))
        import json as _json
        env.filters["tojson"] = lambda v, indent=None, **_: _json.dumps(v, ensure_ascii=False, indent=indent)
        tpl = meta.get("tokenizer.chat_template")
        if tpl:  # HF training markers ({% generation %} ... {% endgeneration %}) mean nothing at inference
            import re as _re
            tpl = _re.sub(r"\{%-?\s*(end)?generation\s*-?%\}", "", tpl)
        self.template = env.from_string(tpl) if tpl else None
        tk = self.tok
        self.bos = meta.get("tokenizer.ggml.bos_token_id")
        self.add_bos = bool(meta.get("tokenizer.ggml.add_bos_token", False))
        self.stops = {i for i in (meta.get("tokenizer.ggml.eos_token_id"), meta.get("tokenizer.ggml.eot_token_id")) if i is not None}
        for s in ("<|im_end|>", "<|endoftext|>", "<|eot_id|>", "<|end|>"):
            if s in tk.special:
                self.stops.add(tk.special[s])
        self.think_open = tk.special.get("<think>")
        self.think_close = tk.special.get("</think>")
        self.live = []   # tokens the engine state holds now
        self.ckpt = []   # tokens of the saved checkpoint (end of the last prompt)
        fp = ctypes.POINTER(ctypes.c_float)
        lib.dc_capture_on.argtypes = [ctypes.c_int]
        lib.dc_capture_get.argtypes = [fp]
        lib.dc_ablate.argtypes = [fp, fp]
        lib.dc_dims.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
        nl, ne = ctypes.c_int(), ctypes.c_int()
        lib.dc_dims(ctypes.byref(nl), ctypes.byref(ne))
        self.n_layer, self.n_embd = nl.value, ne.value
        self.ablation = None
        self.rep_window = int(getattr(args, "repeat_window", 64) or 64)
        self.think_default = bool(getattr(args, "think", False))
        # hidden thinking gets a budget: past it the engine writes </think> itself and the model answers (the reply
        # budget counts only what the owner sees, so thinking never eats the answer)
        self.think_budget = int(__import__("os").environ.get("DUET_THINK_BUDGET", "1024"))
        self._setup_slots(args)
        # parallel slots (Duet Core 2, DUET_SLOTS > 1): one GPU thread serves every request together
        self.sched = None
        try:
            if self.backend != "dll" and lib.dc_multi_ok():
                self.sched = SlotScheduler(self)
        except Exception:  # noqa: BLE001
            self.sched = None
        prof = getattr(args, "ablate", None)
        if prof:
            self.load_ablation(prof, scale=getattr(args, "ablate_scale", None), lo=getattr(args, "ablate_from", 0),
                               hi=getattr(args, "ablate_to", -1), apply=getattr(args, "ablate_apply", "both"),
                               shape=getattr(args, "ablate_shape", "flat"), custom=getattr(args, "ablate_weights", ""))

    # --------------------------------------------------------------------------------------- helpers
    def info(self) -> str:
        import json as _json
        raw = self.lib.dc_info().decode("utf-8", "replace")
        try:
            d = _json.loads(raw)
            ram = [v for v in self.slots.values() if v["where"] == "ram"]
            ssd = [v for v in self.slots.values() if v["where"] == "ssd"]
            d["last"] = getattr(self, "last_stats", None)
            d["state_cache"] = {"ram_states": len(ram), "ram_gb": round(sum(v["bytes"] for v in ram) / 2**30, 2), "ssd_states": len(ssd), "ssd_gb": round(sum(v["bytes"] for v in ssd) / 2**30, 2), **self.slot_stats}
            return _json.dumps(d)
        except Exception:  # noqa: BLE001
            return raw

    def _drop_slots(self):
        import os
        for k, v in list(self.slots.items()):
            self.lib.dc_slot_drop(k)
            if v["where"] == "ssd":
                try: os.remove(self._slot_path(k))
                except OSError: pass
        self.slots.clear()

    def measure(self, text):
        return len(self.tok.encode(text))

    def render(self, turns, think: bool) -> str:
        msgs = [{"role": ROLE.get(t.get("who"), "user"), "content": t["say"]} for t in turns]
        if self.template is not None:
            try:
                return self.template.render(messages=msgs, add_generation_prompt=True, enable_thinking=think,
                                            bos_token=self.tok.tokens[self.bos] if self.bos is not None else "")
            except Exception:  # noqa: BLE001
                pass
        text = "".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>\n" for m in msgs)
        return text + "<|im_start|>assistant\n"

    def _eval(self, ids, logits=True):
        arr = (ctypes.c_int * len(ids))(*ids)
        if self.lib.dc_eval(arr, len(ids), 1 if logits else 0) < 0:
            raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
        self.live.extend(ids)

    def _setup_slots(self, args):
        """Tiered state cache: every agent/conversation keeps its engine state; hot ones in RAM, cold ones on SSD."""
        import os, tempfile, collections
        L = self.lib
        L.dc_slot_save.argtypes = [ctypes.c_int]; L.dc_slot_load.argtypes = [ctypes.c_int]; L.dc_slot_drop.argtypes = [ctypes.c_int]
        L.dc_slot_bytes.argtypes = [ctypes.c_int]; L.dc_slot_bytes.restype = ctypes.c_longlong
        L.dc_slot_write.argtypes = [ctypes.c_int, ctypes.c_char_p]; L.dc_slot_read.argtypes = [ctypes.c_int, ctypes.c_char_p]
        L.dc_batch.argtypes = [ctypes.c_int]
        L.dc_batch(0 if getattr(args, "no_batch", False) else 1)
        # Decode-step CUDA graphs and zero-copy expert reads are on in the engine; let the host switch them off.
        L.dc_graphs.argtypes = [ctypes.c_int]
        L.dc_zero_copy.argtypes = [ctypes.c_int]
        if getattr(args, "no_zero_copy", False): L.dc_zero_copy(0)
        if getattr(args, "no_graphs", False): L.dc_graphs(0)
        L.dc_gpu_limit.argtypes = [ctypes.c_int]
        L.dc_spec.argtypes = [ctypes.c_float, ctypes.c_int, ctypes.c_float, ctypes.c_float, ctypes.c_float, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        L.dc_spec_on.argtypes = [ctypes.c_int]
        L.dc_spec_stats.argtypes = [ctypes.POINTER(ctypes.c_ulonglong), ctypes.POINTER(ctypes.c_ulonglong)]
        self.spec = bool(L.dc_has_mtp()) and not getattr(args, "no_spec", False)
        L.dc_spec_on(1 if self.spec else 0)
        L.dc_gpu_limit(int(getattr(args, "gpu_limit", 100) or 100))
        self.slots = collections.OrderedDict()  # id -> {"toks": [...], "where": "ram" | "ssd", "bytes": n}
        self.slot_seq = 0
        self.ram_budget = float(getattr(args, "state_ram_gb", 8) or 8) * (1 << 30)
        self.ssd_budget = float(getattr(args, "state_ssd_gb", 40) or 40) * (1 << 30)
        self.state_dir = getattr(args, "state_dir", None) or os.path.join(tempfile.gettempdir(), "duet-state")
        os.makedirs(self.state_dir, exist_ok=True)
        for f in os.listdir(self.state_dir):  # states from an earlier run belong to another load
            if f.endswith(".dstate"):
                try: os.remove(os.path.join(self.state_dir, f))
                except OSError: pass
        self.slot_stats = {"hits_ram": 0, "hits_ssd": 0, "misses": 0, "reused_tokens": 0}

    def _slot_path(self, sid):
        import os
        return os.path.join(self.state_dir, f"s{sid}.dstate")

    def _slot_budget(self):
        import os
        ram = [k for k, v in self.slots.items() if v["where"] == "ram"]
        used = sum(self.slots[k]["bytes"] for k in ram)
        for k in ram:  # oldest first: spill to SSD
            if used <= self.ram_budget:
                break
            v = self.slots[k]
            if self.lib.dc_slot_write(k, self._slot_path(k).encode()) == 0:
                v["where"] = "ssd"
            else:
                self.slots.pop(k)
            self.lib.dc_slot_drop(k)
            used -= v["bytes"]
        ssd = [k for k, v in self.slots.items() if v["where"] == "ssd"]
        used = sum(self.slots[k]["bytes"] for k in ssd)
        for k in ssd:
            if used <= self.ssd_budget:
                break
            used -= self.slots.pop(k)["bytes"]
            try: os.remove(self._slot_path(k))
            except OSError: pass

    def _snap_live(self):
        if any(len(v["toks"]) == len(self.live) and v["toks"] == self.live for v in self.slots.values()):
            return
        self.slot_seq += 1
        sid = self.slot_seq
        if self.lib.dc_slot_save(sid) == 0:
            self.slots[sid] = {"toks": list(self.live), "where": "ram", "bytes": int(self.lib.dc_slot_bytes(sid))}
            self._slot_budget()

    def _prime_plan(self, ids):
        """Restore the best prefix cache for `ids` and return incremental prefill stages [(end, snap, logits), ...]."""
        if len(ids) >= self.ctx:
            raise RuntimeError(f"prompt is {len(ids)} tokens; the context holds {self.ctx}")
        def is_prefix(a):
            return 0 < len(a) < len(ids) and ids[:len(a)] == a
        best, best_len = None, len(self.live) if is_prefix(self.live) else 0
        for k, v in self.slots.items():
            n = len(v["toks"])
            if n > best_len and is_prefix(v["toks"]):
                best, best_len = k, n
        if best is not None:
            v = self.slots[best]
            if v["where"] == "ssd" and self.lib.dc_slot_read(best, self._slot_path(best).encode()) == 0:
                v["where"] = "ram"; self.slot_stats["hits_ssd"] += 1
            elif v["where"] == "ram":
                self.slot_stats["hits_ram"] += 1
            if v["where"] == "ram" and self.lib.dc_slot_load(best) == 0:
                self.live = list(v["toks"])
                self.slots.move_to_end(best)
            else:
                best = None
        if best is None and not is_prefix(self.live):
            self.lib.dc_reset()
            self.live = []
            self.slot_stats["misses"] += 1
        self.slot_stats["reused_tokens"] += len(self.live)
        cut = None
        mark = self.tok.special.get("<|im_start|>")
        if mark is not None:
            for j in range(len(ids) - 1, len(self.live), -1):
                if ids[j] == mark:
                    cut = j
                    break
        stages = []
        if mark is not None:
            sys_cut = next((j for j in range(len(ids) - 1) if ids[j] == mark and self.tok.piece_bytes(ids[j + 1]).strip() == b"user"), None)
            if sys_cut is not None and len(self.live) < sys_cut < (cut if cut is not None else len(ids)) and sys_cut >= SYS_SNAP_MIN:
                stages.append((sys_cut, True, False))
        if cut is not None and len(self.live) < cut < len(ids):
            stages.append((cut, True, False))
        stages.append((len(ids), False, True))
        total = len(ids) - len(self.live)
        self._last_read = total
        return {"total": total, "start_live": len(self.live), "stages": stages}

    def _prime(self, ids, on_beat=None):
        """Bring the engine to the end of `ids`, starting from the longest saved state that is a prefix of it."""
        if len(ids) >= self.ctx:
            raise RuntimeError(f"prompt is {len(ids)} tokens; the context holds {self.ctx}")
        def is_prefix(a):
            return 0 < len(a) < len(ids) and ids[:len(a)] == a
        best, best_len = None, len(self.live) if is_prefix(self.live) else 0
        for k, v in self.slots.items():
            n = len(v["toks"])
            if n > best_len and is_prefix(v["toks"]):
                best, best_len = k, n
        if best is not None:
            v = self.slots[best]
            if v["where"] == "ssd" and self.lib.dc_slot_read(best, self._slot_path(best).encode()) == 0:
                v["where"] = "ram"; self.slot_stats["hits_ssd"] += 1
            elif v["where"] == "ram":
                self.slot_stats["hits_ram"] += 1
            if v["where"] == "ram" and self.lib.dc_slot_load(best) == 0:
                self.live = list(v["toks"])
                self.slots.move_to_end(best)
            else:
                best = None
        if best is None and not is_prefix(self.live):
            self.lib.dc_reset()
            self.live = []
            self.slot_stats["misses"] += 1
        self.slot_stats["reused_tokens"] += len(self.live)
        # Save the state where the open assistant turn begins: the next turn of this agent shares everything before
        # it (a finished assistant turn renders differently from the open one, so the very end is never a prefix).
        cut = None
        mark = self.tok.special.get("<|im_start|>")
        if mark is not None:
            for j in range(len(ids) - 1, len(self.live), -1):
                if ids[j] == mark:
                    cut = j
                    break
        beat = on_beat if on_beat is not None else getattr(self, "on_beat", None)
        total = len(ids) - len(self.live)
        self._last_read = total   # tokens actually read (stats): the rest came from the live state or a slot
        # pieces as big as the engine's prompt chunk (2048 on tensor-core cards): 256-token pieces kept long prompts
        # off the fast path, which needs many tokens per expert
        E = getattr(self.lib, "E", None)
        step = E.pf.P if E is not None and getattr(E, "pf", None) is not None and E.pf.ok else getattr(E, "P4", 0) or 256
        lend = hasattr(E, "prompt_begin")
        if lend: E.prompt_begin(total)     # VRAM for reading a long prompt
        def read_to(end, want_logits):
            rest = ids[len(self.live):end]
            for i in range(0, len(rest), step):
                self._eval(rest[i:i + step], logits=want_logits and i + step >= len(rest))
                if beat:
                    beat(len(self.live) - (len(ids) - total), total)
        def snap():
            if any(len(v["toks"]) == len(self.live) and v["toks"] == self.live for v in self.slots.values()):
                return
            self.slot_seq += 1
            sid = self.slot_seq
            if self.lib.dc_slot_save(sid) == 0:
                self.slots[sid] = {"toks": list(self.live), "where": "ram", "bytes": int(self.lib.dc_slot_bytes(sid))}
                self._slot_budget()
        # Also keep the state at the end of the first message (the system prompt): every new agent task and chat that
        # shares it starts from there instead of reading thousands of tokens again (recurrent layers cannot rewind).
        if mark is not None:
            # the start of the first user turn: everything before it (template preamble + system prompt) is shared
            sys_cut = next((j for j in range(len(ids) - 1) if ids[j] == mark and self.tok.piece_bytes(ids[j + 1]).strip() == b"user"), None)
            # from 32 tokens: a short system prompt (friend site, agents) is still read in every new chat otherwise
            if sys_cut is not None and len(self.live) < sys_cut < (cut if cut is not None else len(ids)) and sys_cut >= SYS_SNAP_MIN:
                read_to(sys_cut, False)
                snap()
        if cut is not None and len(self.live) < cut < len(ids):
            read_to(cut, False)
            snap()
        try:
            read_to(len(ids), True)
        finally:
            if lend: E.prompt_end()
        self.ckpt = list(self.live)

    # ------------------------------------------------------------------------------ Duet abliteration
    # Duet's own abliteration: the refusal direction is measured from the model's residual stream and
    # projected out live, at every layer, inside Duet Core. The GGUF on disk is never modified.
    def think_preopen(self, ids):
        """True when the prompt ends inside an open <think> (the template opened it for the model)."""
        if self.think_open is None:
            return False
        tail = ids[-6:]
        if self.think_open not in tail:
            return False
        lo = len(tail) - 1 - tail[::-1].index(self.think_open)
        return self.think_close is None or self.think_close not in tail[lo:]

    def prompt_ids(self, text):
        ids = self.tok.encode(self.render([{"who": "you", "say": text}], False))
        if self.add_bos and self.bos is not None and (not ids or ids[0] != self.bos):
            ids = [self.bos] + ids
        return ids

    def capture(self, text):
        """Residual stream after every layer at the last prompt token: n_layer rows of n_embd floats."""
        import array
        self.lib.dc_reset()
        self.live, self.ckpt = [], []
        self.lib.dc_capture_on(1)
        try:
            ids = self.prompt_ids(text)
            for i in range(0, len(ids), 256):
                self._eval(ids[i:i + 256], logits=False)
            buf = (ctypes.c_float * (self.n_layer * self.n_embd))()
            if self.lib.dc_capture_get(buf) != 0:
                raise RuntimeError("Duet Core: capture failed")
        finally:
            self.lib.dc_capture_on(0)
            self.lib.dc_reset()
            self.live, self.ckpt = [], []
        return array.array("f", buf)

    def next_logprobs(self, text):
        """Log-probabilities of the reply's first token for a one-turn prompt (numpy float64, n_vocab)."""
        import numpy as _np
        ids = self.prompt_ids(text)
        self._prime(ids)
        V = len(self.tok.tokens)
        buf = (ctypes.c_float * max(V, 1 << 18))()
        if self.lib.dc_logits(buf) != 0:
            raise RuntimeError("Duet Core: no logits")
        n = getattr(getattr(self.lib, "E", None), "n_vocab", V)
        x = _np.frombuffer(buf, _np.float32, count=n).astype(_np.float64)
        x -= x.max()
        return x - _np.log(_np.exp(x).sum())

    def layer_weights(self, scale=1.0, lo=0, hi=-1, shape="flat", custom=""):
        """Per-layer strength: a window [lo, hi] shaped flat / taper-in / taper-out / peak, or an explicit list."""
        L = self.n_layer
        if custom and str(custom).strip():
            vals = [float(v) for v in str(custom).replace(";", ",").split(",") if v.strip()]
            vals = (vals + [vals[-1] if vals else 0.0] * L)[:L]
            return [v * scale for v in vals]
        lo = max(0, int(lo or 0))
        hi = L - 1 if hi is None or int(hi) < 0 else min(L - 1, int(hi))
        w = [0.0] * L
        span = max(1, hi - lo)
        for l in range(lo, hi + 1):
            t = (l - lo) / span
            f = {"taper-in": t, "taper-out": 1 - t, "peak": 1 - abs(2 * t - 1)}.get(shape, 1.0)
            w[l] = f * scale
        return w

    def set_ablation(self, direction, weights, apply="both"):
        n = self.n_layer * self.n_embd
        if len(direction) not in (self.n_embd, n) or len(weights) != self.n_layer:
            raise ValueError(f"profile is for width {len(direction)} x {len(weights)} layers; this model is {self.n_embd} x {self.n_layer}")
        full = list(direction) * self.n_layer if len(direction) == self.n_embd else list(direction)
        dirs = (ctypes.c_float * n)(*full)
        w = (ctypes.c_float * self.n_layer)(*weights)
        if self.lib.dc_ablate(dirs, w) != 0:
            raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
        if hasattr(self.lib, "dc_ablate_mode"):
            self.lib.dc_ablate_mode({"both": 3, "attention": 1, "experts": 2}.get(apply, 3))
        if hasattr(self, "slots"):
            self._drop_slots()
        self.lib.dc_reset()
        self.live, self.ckpt = [], []

    def clear_ablation(self):
        self.lib.dc_ablate(None, None)
        self.ablation = None
        self._drop_slots()
        self.lib.dc_reset()
        self.live, self.ckpt = [], []

    def load_ablation(self, path, scale=None, lo=0, hi=-1, apply="both", shape="flat", custom=""):
        import json as _json
        with open(path, encoding="utf-8") as f:
            prof = _json.load(f)
        if prof.get("width") not in (None, self.n_embd) or prof.get("layers") not in (None, self.n_layer):
            raise ValueError(f"ablation profile is for another model ({prof.get('model')})")
        scale = float(prof.get("scale", 1.0) if scale is None else scale)
        weights = self.layer_weights(scale, lo, hi, shape, custom)
        self.set_ablation(prof["direction"], weights, apply)
        self.ablation = {"path": str(path), "model": prof.get("model"), "layer": prof.get("layer"), "scale": scale,
                         "apply": apply, "shape": shape, "active_layers": sum(1 for v in weights if v)}

    def greedy(self, text, n=48):
        """Short greedy reply, used to score refusals."""
        ids = self.prompt_ids(text)
        self._prime(ids)
        out = []
        if self.spec:
            buf = (ctypes.c_int * 4)()   # a verify window emits up to 4 tokens
            while len(out) < n:
                k = self.lib.dc_spec(0.0, 1, 1.0, 0.0, 1.0, 0, buf)
                if k < 0:
                    raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
                toks = list(buf[:k])
                self.live.extend(toks)
                stop = False
                for t in toks:
                    if t in self.stops:
                        stop = True
                        break
                    out.append(t)
                if stop:
                    break
            return b"".join(self.tok.piece_bytes(t) for t in out[:n]).decode("utf-8", "replace")
        for _ in range(n):
            t = self.lib.dc_sample(0.0, 1, 1.0, 0.0, 1.0, 0)
            if t < 0 or t in self.stops:
                break
            out.append(t)
            self._eval([t], logits=True)
        return b"".join(self.tok.piece_bytes(t) for t in out).decode("utf-8", "replace")

    # --------------------------------------------------------------------------------------- DMX
    def generate(self, turns, tune, on_piece, on_beat=None):
        if self.sched is not None:
            return self.sched.submit(turns, tune, on_piece, on_beat=on_beat)
        import time as _t
        _t0 = _t.perf_counter()
        _live0 = len(self.live)
        self.busy = True
        try:
            return self._generate(turns, tune, on_piece, _t0, _live0, on_beat=on_beat)
        except RuntimeError as e:
            if "not a number" in str(e):      # nothing kept may be used again: the next request reads its text afresh
                self.lib.dc_reset(); self.live = []; self._drop_slots()
            raise
        finally:
            self.busy = False

    def _generate(self, turns, tune, on_piece, _t0, _live0, on_beat=None):
        import time as _t
        think = bool(tune.get("think", self.think_default))
        ids = self.tok.encode(self.render(turns, think))
        if self.add_bos and self.bos is not None and (not ids or ids[0] != self.bos):
            ids = [self.bos] + ids
        self._prime(ids, on_beat=on_beat)
        E = getattr(self.lib, "E", None)
        if E is not None and getattr(E, "sp", None) is not None: E.sp.refresh()      # the draft list follows what was read
        _rd = getattr(self, "_last_read", len(ids))
        _t1 = _t.perf_counter()
        _sp0 = self._spec_counts()
        heat = float(tune.get("heat", 0.7) if tune.get("heat") is not None else 0.7)
        keep = int(tune.get("keep") or 40)
        nucleus = float(tune.get("nucleus") or 0.95)
        floor = float(tune.get("floor") or 0.0)
        echo = float(tune.get("echo") or 1.0)
        span = int(tune.get("span") or 1024)
        E = getattr(self.lib, "E", None)
        if span <= 1 and E is not None and E.sp.ok:      # the app's first look at a loaded model: get everything ready
            E.sp.prepare(E.skey(heat, keep, echo, int(tune.get("window") or self.rep_window)))
        seed = tune.get("seed")
        if seed not in (None, -1, "-1", ""):
            self.lib.dc_seed(int(seed) & 0xFFFFFFFF)
        dec = codecs.getincrementaldecoder("utf-8")(errors="replace")
        # Thinking is hidden from the reply (Settings: "hidden from the reply"); templates that open <think> in the
        # prompt itself (Qwen3.6) start the reply inside it. show_think streams it wrapped in <think>…</think>.
        show = bool(tune.get("show_think"))
        hidden = self.think_preopen(ids)
        if hidden and show: on_piece("<think>")
        said = False
        n_out = 0
        n_think = 0
        budget = int(tune.get("think_budget") or self.think_budget)
        win = int(tune.get("window") or self.rep_window)
        buf = (ctypes.c_int * 4)()   # a verify window emits up to 4 tokens
        done = False
        while n_out - n_think < span and not done:
            if hidden and self.think_close is not None and n_think >= budget:
                self._eval([self.think_close])   # thinking budget spent: close it, the answer follows
                hidden = False
                if show: on_piece("</think>\n\n")
                if self.spec:
                    continue
            if self.spec:
                # MTP drafts the token after next and the model verifies it: 1-2 tokens per pass, same output
                k = self.lib.dc_spec(heat, keep, nucleus, floor, echo, win, buf)
                if k < 0:
                    raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
                toks = list(buf[:k])
                self.live.extend(toks)  # dc_spec consumes what it emits
            else:
                t = self.lib.dc_sample(heat, keep, nucleus, floor, echo, win)
                if t < 0:
                    raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
                toks = [t]
            for t in toks:
                if t in self.stops or len(self.live) + 1 >= self.ctx or n_out - n_think >= span:
                    done = True
                    break
                n_out += 1
                if hidden and t != self.think_close:
                    n_think += 1
                if t == self.think_open:
                    hidden = True
                    if show: on_piece("<think>")
                elif t == self.think_close:
                    if hidden and show: on_piece("</think>\n\n")
                    hidden = False
                elif not hidden or show:
                    s = dec.decode(self.tok.piece_bytes(t))
                    if s and not hidden and not said:   # the answer starts without the blank lines after </think>
                        s = s.lstrip("\n")
                        said = bool(s)
                    if s:
                        on_piece(s)
            if not self.spec and not done:
                self._eval([toks[0]])
        tail = dec.decode(b"", final=True)
        if tail and not hidden:
            on_piece(tail)
        _t2 = _t.perf_counter()
        _sp1 = self._spec_counts()
        tries, hits = _sp1[0] - _sp0[0], _sp1[1] - _sp0[1]
        self.last_stats = {"prompt_tokens": len(ids), "prompt_read": _rd, "prompt_s": round(_t1 - _t0, 3),
                           "prompt_tps": round(_rd / max(_t1 - _t0, 1e-6), 1), "out_tokens": n_out, "decode_s": round(_t2 - _t1, 3),
                           "decode_tps": round(n_out / max(_t2 - _t1, 1e-6), 1), "draft_accept": round(hits / tries, 3) if tries else None,
                           "at": _t.time()}
        return len(ids), max(1, n_out)

    def _spec_counts(self):
        a, b = ctypes.c_ulonglong(), ctypes.c_ulonglong()
        try:
            self.lib.dc_spec_stats(ctypes.byref(a), ctypes.byref(b))
        except Exception:  # noqa: BLE001
            return (0, 0)
        return (a.value, b.value)


# ----------------------------------------------------------------------------------------------- parallel slots
class _Job:
    __slots__ = ("turns", "tune", "on_piece", "done", "error", "result", "slot", "ids", "nxt", "dec", "hidden", "think",
                 "n_out", "span", "samp", "t0", "t1", "prompt_read", "finished", "show", "said", "n_think", "budget", "on_beat", "pf_plan")


class SlotScheduler:
    """Serves every request on one GPU thread. Each request gets a slot (its own KV cache and state); a request alone
    runs the full single-stream path (MTP drafts, verify windows), two or more decode together with dc_multi: one pass
    through the model per step for all of them (every weight and expert read once), so total throughput grows with
    the number of conversations and agents running at the same time. A conversation goes back to the slot that
    already holds it, so its prompt is not read again."""

    def __init__(self, core):
        import threading, queue
        self.core, self.lib = core, core.lib
        self.n = int(self.lib.dc_slots())
        self.q = queue.Queue()
        self.jobs = []
        self.free = list(range(self.n))
        self.live = {s: [] for s in range(self.n)}      # tokens each slot's state holds
        self.ckpt = {s: [] for s in range(self.n)}
        self.cur = 0
        self.lib.dc_multi.argtypes = None
        if getattr(self.lib, "E", None) is not None: self.lib.E.kv_spill = self._spill
        self.th = threading.Thread(target=self._loop, name="duet-slots", daemon=True)
        self.th.start()

    # ---------------------------------------------------------------- caller side (any thread)
    def submit(self, turns, tune, on_piece, on_beat=None):
        import threading
        j = _Job()
        j.turns, j.tune, j.on_piece, j.on_beat, j.done, j.error, j.result = turns, tune, on_piece, on_beat, threading.Event(), None, None
        j.slot, j.dec, j.finished, j.hidden, j.ids, j.pf_plan = None, None, False, False, [], None
        self.q.put(j)
        j.done.wait()
        if j.error:
            raise RuntimeError(j.error)
        return j.result

    # ---------------------------------------------------------------- GPU thread
    def _use(self, s):
        """Activate slot s, with its token bookkeeping in the core."""
        if s != self.cur:
            self.live[self.cur], self.ckpt[self.cur] = self.core.live, self.core.ckpt
            if self.lib.dc_activate(s) != 0:
                raise RuntimeError("Duet Core: " + self.lib.dc_error().decode("utf-8", "replace"))
            self.cur = s
            self.core.live, self.core.ckpt = self.live[s], self.ckpt[s]

    def _spill(self, s):
        """Slot s needs room: the free slot unused for longest that holds some, its conversation forgotten here; None when there is none."""
        rooms = self.lib.E.kv_rooms
        q = next((q for q in self.free if q != s and rooms[q] > 0), None)
        if q is not None:
            self.live[q], self.ckpt[q] = [], []
            if q == self.cur: self.core.live, self.core.ckpt = [], []
        return q

    def _scrub(self, slots, e):
        """After an engine error: a pass may have moved on some states and not others, so these slots start again empty."""
        c = self.core
        for s in slots:
            if s is None: continue
            try:
                self._use(s); self.lib.dc_reset()
            except Exception: pass  # noqa: BLE001  (the engine is gone: only forget)
            self.live[s], self.ckpt[s] = [], []
            if s == self.cur: c.live, c.ckpt = [], []
        if "not a number" in str(e):      # a damaged state may have been kept, too
            try: c._drop_slots()
            except Exception: pass  # noqa: BLE001

    def _pick_slot(self, ids):
        """A free slot whose state is the longest prefix of this prompt (the same conversation), else the emptiest."""
        def common(a):
            n = 0
            for x, y in zip(a, ids):
                if x != y:
                    break
                n += 1
            return n
        live = {s: (self.core.live if s == self.cur else self.live[s]) for s in self.free}
        best = max(self.free, key=lambda s: (common(live[s]), -len(live[s])))
        self.free.remove(best)
        return best

    def _start(self, j):
        import time as _t
        c = self.core
        j.t0 = _t.perf_counter()
        j.think = bool(j.tune.get("think", c.think_default))
        ids = c.tok.encode(c.render(j.turns, j.think))
        if c.add_bos and c.bos is not None and (not ids or ids[0] != c.bos):
            ids = [c.bos] + ids
        j.ids = ids
        j.slot = self._pick_slot(ids)
        self._use(j.slot)
        c._prime(ids, on_beat=j.on_beat)
        j.prompt_read = getattr(c, "_last_read", len(ids))
        j.t1 = _t.perf_counter()
        t = j.tune
        heat = float(t.get("heat", 0.7) if t.get("heat") is not None else 0.7)
        j.samp = (heat, int(t.get("keep") or 40), float(t.get("nucleus") or 0.95), float(t.get("floor") or 0.0),
                  float(t.get("echo") or 1.0), int(t.get("window") or c.rep_window))
        seed = t.get("seed")
        if seed not in (None, -1, "-1", ""):
            self.lib.dc_seed(int(seed) & 0xFFFFFFFF)
        j.span = int(t.get("span") or 1024)
        j.dec = codecs.getincrementaldecoder("utf-8")(errors="replace")
        j.show = bool(t.get("show_think"))
        j.hidden, j.n_out, j.nxt, j.finished = c.think_preopen(ids), 0, None, False
        j.n_think, j.budget = 0, int(t.get("think_budget") or c.think_budget)
        j.said = False
        if j.hidden and j.show: j.on_piece("<think>")

    def _admit(self, j):
        """Admit a job into a free slot without blocking active decoders: prefix-cache restore + prefill plan."""
        import time as _t
        c = self.core
        j.t0 = _t.perf_counter()
        j.think = bool(j.tune.get("think", c.think_default))
        ids = c.tok.encode(c.render(j.turns, j.think))
        if c.add_bos and c.bos is not None and (not ids or ids[0] != c.bos):
            ids = [c.bos] + ids
        j.ids = ids
        j.slot = self._pick_slot(ids)
        self._use(j.slot)
        j.pf_plan = c._prime_plan(ids)
        j.prompt_read = j.pf_plan["total"]
        t = j.tune
        heat = float(t.get("heat", 0.7) if t.get("heat") is not None else 0.7)
        j.samp = (heat, int(t.get("keep") or 40), float(t.get("nucleus") or 0.95), float(t.get("floor") or 0.0),
                  float(t.get("echo") or 1.0), int(t.get("window") or c.rep_window))
        seed = t.get("seed")
        if seed not in (None, -1, "-1", ""):
            self.lib.dc_seed(int(seed) & 0xFFFFFFFF)
        j.span = int(t.get("span") or 1024)
        j.dec = codecs.getincrementaldecoder("utf-8")(errors="replace")
        j.show = bool(t.get("show_think"))
        j.hidden, j.n_out, j.nxt, j.finished = c.think_preopen(ids), 0, None, False
        j.n_think, j.budget = 0, int(t.get("think_budget") or c.think_budget)
        j.said = False
        if j.hidden and j.show: j.on_piece("<think>")

    def _prefill_step(self, j, slice_sz, use_staging=False):
        """Advance one prefill slice for job `j`, respecting prefix-cache snap boundaries."""
        import time as _t
        c = self.core
        self._use(j.slot)
        plan = j.pf_plan
        if not plan or not plan["stages"]:
            j.pf_plan = None
            return
        end, do_snap, want_logits = plan["stages"][0]
        cur = len(c.live)
        take_end = min(end, cur + max(1, int(slice_sz)))
        chunk = j.ids[cur:take_end]
        E = getattr(self.lib, "E", None)
        lend = use_staging and hasattr(E, "prompt_begin") and len(chunk) >= getattr(E, "stage_tokens", 1500)
        if lend:
            E.prompt_begin(len(chunk))
        try:
            if chunk:
                c._eval(chunk, logits=want_logits and take_end >= end)
            if j.on_beat:
                done_toks = len(c.live) - plan["start_live"]
                j.on_beat(done_toks, plan["total"])
        finally:
            if lend:
                E.prompt_end()
        if len(c.live) >= end:
            if do_snap:
                c._snap_live()
            plan["stages"].pop(0)
            if not plan["stages"]:
                c.ckpt = list(c.live)
                j.t1 = _t.perf_counter()
                j.pf_plan = None

    def _emit(self, j, toks):
        """Same rules as DuetCore._generate: stop tokens, span, context; thinking hidden unless asked for."""
        c = self.core
        for t in toks:
            if t in c.stops or len(c.live if j.slot == self.cur else self.live[j.slot]) + 1 >= c.ctx or j.n_out - j.n_think >= j.span:
                return True
            j.n_out += 1
            if j.hidden and t != c.think_close:
                j.n_think += 1
            if t == c.think_open:
                j.hidden = True
                if j.show: j.on_piece("<think>")
            elif t == c.think_close:
                if j.hidden and j.show: j.on_piece("</think>\n\n")
                j.hidden = False
            elif not j.hidden or j.show:
                s = j.dec.decode(c.tok.piece_bytes(t))
                if s and not j.hidden and not j.said:
                    s = s.lstrip("\n")
                    j.said = bool(s)
                if s:
                    try:
                        j.on_piece(s)
                    except Exception:  # noqa: BLE001  (client went away: stop this request)
                        return True
        return False

    def _finish(self, j, err=None):
        import time as _t
        if j.finished:
            return
        j.finished = True
        if err:
            j.error = str(err)
        else:
            tail = j.dec.decode(b"", final=True) if j.dec else ""
            if tail and not j.hidden:
                try: j.on_piece(tail)
                except Exception: pass  # noqa: BLE001
            t2 = _t.perf_counter()
            self.core.last_stats = {"prompt_tokens": len(j.ids), "prompt_read": j.prompt_read, "prompt_s": round(j.t1 - j.t0, 3),
                                    "prompt_tps": round(j.prompt_read / max(j.t1 - j.t0, 1e-6), 1), "out_tokens": j.n_out,
                                    "decode_s": round(t2 - j.t1, 3), "decode_tps": round(j.n_out / max(t2 - j.t1, 1e-6), 1),
                                    "draft_accept": None, "at": _t.time(), "slots_busy": len(self.jobs)}
            j.result = (len(j.ids), max(1, j.n_out))
        if j in self.jobs:
            self.jobs.remove(j)
        if j.slot is not None and j.slot not in self.free:
            self.free.append(j.slot)
        j.done.set()

    def _single(self, j):
        """One request alone: the full single-stream path (MTP verify windows when the model has them)."""
        c, L = self.core, self.lib
        self._use(j.slot)
        if j.nxt is not None:                 # it came from batched mode: its next token is chosen, not yet read
            c._eval([j.nxt]); j.nxt = None
        heat, keep, nucleus, floor, echo, win = j.samp
        if j.hidden and c.think_close is not None and j.n_think >= j.budget:
            c._eval([c.think_close])      # thinking budget spent: close it, the answer follows
            if self._emit(j, [c.think_close]):
                self._finish(j)
            return
        if c.spec:
            buf = (ctypes.c_int * 4)()
            k = L.dc_spec(heat, keep, nucleus, floor, echo, win, buf)
            if k < 0:
                raise RuntimeError("Duet Core: " + L.dc_error().decode("utf-8", "replace"))
            toks = list(buf[:k])
            c.live.extend(toks)
            if self._emit(j, toks):
                self._finish(j)
        else:
            t = L.dc_sample(heat, keep, nucleus, floor, echo, win)
            if t < 0:
                raise RuntimeError("Duet Core: " + L.dc_error().decode("utf-8", "replace"))
            if self._emit(j, [t]):
                self._finish(j)
            else:
                c._eval([t])

    def _choose(self, j):
        """Next token of a request from the logits, while they are still its own: every slot shares one logits buffer,
        so this has to happen before another prompt is read. False when the request ended with it."""
        c, L = self.core, self.lib
        self._use(j.slot)
        t = L.dc_sample_cur(*j.samp)
        if t < 0:
            raise RuntimeError("Duet Core: " + L.dc_error().decode("utf-8", "replace"))
        if j.hidden and c.think_close is not None and j.n_think >= j.budget:
            t = c.think_close                   # thinking budget spent
        if self._emit(j, [t]):
            self._finish(j)
            return False
        j.nxt = t
        return True

    def _multi(self, jobs):
        """Two or more requests: their next tokens in one batched pass per sampler setting (8 rows at most)."""
        c, L = self.core, self.lib
        for j in list(jobs):                  # requests whose logits are ready choose their next token first
            if j.nxt is None and not self._choose(j):
                jobs.remove(j)
        import os as _os
        use_mixed = hasattr(L, "dc_multi_mixed") and _os.environ.get("DUET_MIXED_BATCH", "1") != "0"
        if use_mixed:
            batches = [(None, jobs[i:i + 8]) for i in range(0, len(jobs), 8)]
        else:
            groups = {}
            for j in jobs:
                groups.setdefault(j.samp, []).append(j)
            batches = [(samp, grp[i:i + 8]) for samp, grp in groups.items() for i in range(0, len(grp), 8)]
        # a conversation whose thought just used up its budget takes no guess: one that is right would be emitted too (budget + 1)
        spent = any(j.hidden and c.think_close is not None and j.n_think >= j.budget for j in jobs)
        if 2 <= len(jobs) <= 3 and hasattr(L, "dc_multi_guess") and not spent:      # places left in the pass hold guesses
            got = L.dc_multi_guess([j.slot for j in jobs], [j.nxt for j in jobs], [j.samp for j in jobs])
            if got == -1:
                raise RuntimeError("Duet Core: " + L.dc_error().decode("utf-8", "replace"))
            if got:
                for j, toks in zip(list(jobs), got):
                    (c.live if j.slot == self.cur else self.live[j.slot]).extend([j.nxt] + toks[:-1])
                    ended = self._emit(j, toks[:-1])
                    t = toks[-1]
                    if not ended:
                        if j.hidden and c.think_close is not None and j.n_think >= j.budget:
                            t = c.think_close
                        ended = self._emit(j, [t])
                    j.nxt = None if ended else t
                    if ended: self._finish(j)
                return
        for samp, part in batches:
            n = len(part)
            sl, tk, out = (ctypes.c_int * n)(*[j.slot for j in part]), (ctypes.c_int * n)(*[j.nxt for j in part]), (ctypes.c_int * n)()
            if use_mixed:
                rc = L.dc_multi_mixed(n, sl, tk, [j.samp for j in part], out)
            else:
                heat, keep, nucleus, floor, echo, win = samp
                rc = L.dc_multi(n, sl, tk, heat, keep, nucleus, floor, echo, win, out)
            if rc != 0:
                raise RuntimeError("Duet Core: " + L.dc_error().decode("utf-8", "replace"))
            for idx, j in enumerate(part):
                (c.live if j.slot == self.cur else self.live[j.slot]).append(j.nxt)
                t = int(out[idx])
                if j.hidden and c.think_close is not None and j.n_think >= j.budget:
                    t = c.think_close
                if self._emit(j, [t]):
                    j.nxt = None
                    self._finish(j)
                else:
                    j.nxt = t

    def _loop(self):
        import queue
        while True:
            try:
                if not self.jobs:
                    nj = self.q.get()           # idle: wait for work
                    self.q.put(nj)
                import os as _os
                chunked = _os.environ.get("DUET_CHUNKED_PREFILL", "1") != "0"
                while self.free and not self.q.empty():
                    for o in list(self.jobs):   # reading the new prompt overwrites the logits they wait on
                        if o.pf_plan is None and o.nxt is None:
                            self._choose(o)
                    j = self.q.get_nowait()
                    try:
                        if chunked:
                            self._admit(j)
                        else:
                            self._start(j)
                        self.jobs.append(j)
                    except Exception as e:  # noqa: BLE001
                        self._scrub([j.slot], e)
                        self._finish(j, e)
                if not self.jobs:
                    continue
                c = self.core
                c.busy = True
                ready = [j for j in self.jobs if j.pf_plan is None]
                prefilling = [j for j in self.jobs if j.pf_plan is not None]
                if ready:
                    if len(ready) == 1:
                        self._single(ready[0])
                    else:
                        self._multi(list(ready))
                if prefilling:
                    for o in list(self.jobs):   # preserve ready logits before switching slots to prefill
                        if o.pf_plan is None and o.nxt is None:
                            self._choose(o)
                    # shortest remaining prompt first so short crew replies get their first token immediately
                    pj = min(prefilling, key=lambda x: len(x.ids) - len(c.live if x.slot == self.cur else self.live[x.slot]))
                    E = getattr(self.lib, "E", None)
                    full_step = E.pf.P if E is not None and getattr(E, "pf", None) is not None and E.pf.ok else getattr(E, "P4", 0) or 256
                    slice_sz = max(64, int(_os.environ.get("DUET_PREFILL_SLICE", "512") or 512)) if ready else full_step
                    try:
                        self._prefill_step(pj, slice_sz, use_staging=not ready)
                    except Exception as e:  # noqa: BLE001
                        self._scrub([pj.slot], e)
                        self._finish(pj, e)
                c.busy = bool(self.jobs)
            except queue.Empty:
                continue
            except Exception as e:  # noqa: BLE001  (an engine error fails the running requests, the loop lives on)
                self._scrub([j.slot for j in self.jobs], e)
                for j in list(self.jobs):
                    self._finish(j, e)
                self.core.busy = False
