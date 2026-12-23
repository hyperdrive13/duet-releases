#!/usr/bin/env python3
"""Duet engine host: loads a model file inside Duet Matrix and serves it over
DMX/1 (Duet Matrix Exchange, see server/dmx.js).

    python engine/host.py --model <path or HF id> [--kind auto|duet|seravex|hf|echo]
                          [--port 8091] [--gpu-layers 99] [--ctx 32768] [--flash-attn]
                          [--device auto|cuda|cpu] [--dtype bfloat16|float16|float32]

Kinds
  seravex  a SERAVEX checkpoint folder (model.pt + tokenizer.json)       needs torch
  hf       a safetensors folder or Hugging Face id, e.g. a Forge build    needs torch + transformers
  duet     a .gguf file (single or split) on Duet Core, Duet's own CUDA engine (engine/duet)
  echo     no weights; repeats the last owner turn (self-test)

Routes: GET /health, GET /dmx/1/hello, GET /dmx/1/engines,
        POST /dmx/1/exchange, POST /dmx/1/measure.  Loopback only.
"""
from __future__ import annotations

import os as _os
import sys as _sys


def _own_priority():
    """Linux: the engine keeps one CPU core busy handing work to the GPU. When that core goes to somebody else the reply
    waits, and some systems (ananicy on CachyOS) put everything Node starts in the idle class. So: the normal class, a
    little ahead of other programs. Before any thread starts: they inherit it (the CPU expert tier lowers itself)."""
    if not _sys.platform.startswith("linux") or _os.environ.get("DUET_ENGINE_NICE") == "off":
        return
    try:
        if _os.sched_getscheduler(0) != _os.SCHED_OTHER:
            _os.sched_setscheduler(0, _os.SCHED_OTHER, _os.sched_param(0))
    except OSError:
        pass
    try:
        want = int(_os.environ.get("DUET_ENGINE_NICE") or -5)
    except ValueError:      # not a number: the default, not a crash before the engine has started
        want = -5
    for nice in (want, 0):
        try:
            _os.setpriority(_os.PRIO_PROCESS, 0, nice)
            return
        except OSError:      # this user may not go that far
            pass


_own_priority()
_os.environ.setdefault("USE_HUB_KERNELS", "0")  # hub kernels (liger) need triton, which Windows lacks
import argparse
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOCK = threading.Lock()
import contextlib
NOLOCK = contextlib.nullcontext()   # parallel slots: the engine's own scheduler orders the requests
ENGINE = None


def emit(**kw):
    print("HOST " + json.dumps(kw), flush=True)


# After one of these the card's session with this process is over: every later call fails too. Only a new process helps.
LOST = ("illegal memory access", "misaligned address", "illegal instruction", "invalid program counter", "hardware stack error",
        "unspecified launch failure", "launch timed out", "uncorrectable ecc", "context is destroyed", "gpu is lost", "device not ready")


def leave_if_lost(e):
    """The app (server/host.js) sees exit code 70, loads the same model again and repeats the reply."""
    why = str(e)
    if any(w in why.lower() for w in LOST):
        emit(state="crashed", why=why[:300])
        sys.stdout.flush(); sys.stderr.flush()
        time.sleep(0.2)
        _os._exit(70)


def detect_kind(model: str) -> str:
    p = Path(model)
    if p.suffix.lower() == ".gguf":
        return "duet"
    if p.is_dir() and (p / "model.pt").exists() and (p / "tokenizer.json").exists():
        return "seravex"
    # Hugging Face folders Duet Core 2 runs natively (safetensors -> Q8_0 at load); others go to the PyTorch engine
    try:
        import json as _j
        d = p if p.is_dir() else p.parent
        cfg = _j.loads((d / "config.json").read_text(encoding="utf-8"))
        if cfg.get("model_type") in {"llama", "mistral", "qwen2", "qwen3"} and any(d.glob("*.safetensors")) and (d / "tokenizer.json").exists():
            return "duet"
    except Exception:  # noqa: BLE001
        pass
    return "hf"


# --------------------------------------------------------------------------- engines
class EchoEngine:
    name = "duet-echo"

    def __init__(self, args):
        self.args = args

    def measure(self, text):
        return max(1, len(text.split()))

    def generate(self, turns, tune, on_piece):
        last = next((t["say"] for t in reversed(turns) if t.get("who") == "owner"), "")
        out = f"[echo engine] {last}"
        # self-test (test/recover.test.mjs): the file says when the card is "lost", once
        die = Path(_os.environ.get("DUET_TEST_DIE") or "/nowhere"); when = die.read_text() if die.is_file() else ""
        if when: die.unlink()
        for i, w in enumerate(out.split(" ")):
            if when == "before" or (when == "middle" and i == 5):
                raise RuntimeError("cuda sync: an illegal memory access was encountered")
            on_piece(w + " ")
            time.sleep(0.01)
        return self.measure(" ".join(t["say"] for t in turns)), self.measure(out)


class SeravexEngine:
    def __init__(self, args):
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "seravex"))
        import torch  # noqa: F401
        from model import Seravex
        from tokenizer import load_tokenizer
        ck = Path(args.model)
        self.model, meta = Seravex.load_checkpoint(ck / "model.pt")
        self.tok = load_tokenizer(ck / "tokenizer.json")
        self.name = meta.get("name", ck.name).lower().replace(" ", "-")

    def measure(self, text):
        from tokenizer import encode
        return len(encode(self.tok, text, bos=False))

    def generate(self, turns, tune, on_piece):
        import torch
        from tokenizer import encode, decode
        prompt = "\n".join(t["say"] for t in turns).strip() + "\n"
        ids = torch.tensor([encode(self.tok, prompt)])
        with torch.no_grad():
            out = self.model.generate(ids, max_new_tokens=min(int(tune.get("span") or 128), 512),
                                      temperature=float(tune.get("heat", 0.8) or 0.8), top_k=int(tune.get("keep", 40) or 40))
        full = decode(self.tok, out[0].tolist())
        answer = full[len(prompt):].strip() if full.startswith(prompt) else full
        for i, w in enumerate(answer.split(" ")):
            on_piece(w + (" " if i < len(answer.split(" ")) - 1 else ""))
        return len(encode(self.tok, prompt)), max(1, self.measure(answer))


ROLE = {"owner": "user", "duet": "assistant", "frame": "system"}


class HFEngine:
    def __init__(self, args):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        dtype = {"bfloat16": torch.bfloat16, "float16": torch.float16, "float32": torch.float32}.get(args.dtype, torch.bfloat16)
        device = args.device
        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        if device == "cpu" and dtype != torch.float32:
            dtype = torch.float32
        self.tok = AutoTokenizer.from_pretrained(args.model)
        self.model = AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=dtype, device_map="auto" if device == "cuda" else None)
        if device == "cpu":
            self.model.to("cpu")
        self.model.eval()
        self.device = device
        self.name = Path(args.model).name if Path(args.model).exists() else args.model

    def measure(self, text):
        return len(self.tok(text, add_special_tokens=False)["input_ids"])

    def generate(self, turns, tune, on_piece):
        import torch
        from transformers import TextIteratorStreamer
        msgs = [{"role": ROLE.get(t.get("who"), "user"), "content": t["say"]} for t in turns]
        try:
            text = self.tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
        except Exception:
            text = "\n".join(f"{m['role']}: {m['content']}" for m in msgs) + "\nassistant:"
        inputs = self.tok(text, return_tensors="pt").to(self.model.device)
        streamer = TextIteratorStreamer(self.tok, skip_prompt=True, skip_special_tokens=True)
        heat = float(tune.get("heat", 0.6))
        kw = dict(**inputs, streamer=streamer, max_new_tokens=int(tune.get("span") or 768),
                  do_sample=heat > 0, temperature=max(heat, 1e-3), top_p=float(tune.get("nucleus", 0.95)),
                  top_k=int(tune.get("keep", 40) or 0), repetition_penalty=float(tune.get("echo", 1.0) or 1.0))
        if tune.get("floor"):
            kw["min_p"] = float(tune["floor"])
        if tune.get("seed") not in (None, -1, "-1"):
            torch.manual_seed(int(tune["seed"]))
        th = threading.Thread(target=lambda: self.model.generate(**kw), daemon=True)
        th.start()
        out = []
        for piece in streamer:
            out.append(piece)
            on_piece(piece)
        th.join()
        return int(inputs["input_ids"].shape[1]), max(1, self.measure("".join(out)))



# --------------------------------------------------------------------------- DMX/1
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send_json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.rstrip("/")
        if path == "/health":
            info = ENGINE.info() if hasattr(ENGINE, "info") else None
            return self.send_json(200, {"ok": True, "engine": ENGINE.name, "core": json.loads(info) if info else None, "ablation": getattr(ENGINE, "ablation", None)})
        if path == "/dmx/1/hello":
            return self.send_json(200, {"dmx": 1, "node": {"id": "duet-host", "name": "Duet engine host"}, "caps": ["exchange", "flow", "tally", "measure"]})
        if path == "/dmx/1/engines":
            return self.send_json(200, {"engines": [{"engine": ENGINE.name, "label": ENGINE.name, "origin": "duet-host"}]})
        return self.send_json(404, {"why": "unknown DMX route"})

    def do_POST(self):
        try:
            length = int(self.headers.get("content-length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            return self.send_json(400, {"why": "invalid json"})
        path = self.path.rstrip("/")
        if path == "/duet/gpu":  # live GPU usage limit (Duet Core engines)
            pct = int(body.get("pct", 100))
            if hasattr(ENGINE, "lib"):
                ENGINE.lib.dc_gpu_limit(pct)
            return self.send_json(200, {"ok": True, "pct": pct})
        if path == "/dmx/1/measure":
            return self.send_json(200, {"count": ENGINE.measure(str(body.get("text", "")))})
        if path != "/dmx/1/exchange":
            return self.send_json(404, {"why": "unknown DMX route"})
        turns = [t for t in (body.get("turns") or []) if isinstance(t, dict) and isinstance(t.get("say"), str)]
        if not turns:
            return self.send_json(400, {"why": "no turns"})
        tune = body.get("tune") or {}
        if not body.get("flow"):
            pieces = []
            try:
                with (NOLOCK if getattr(ENGINE, "sched", None) else LOCK):
                    t_in, t_out = ENGINE.generate(turns, tune, pieces.append)
            except Exception as e:  # noqa: BLE001
                self.send_json(500, {"why": str(e)})
                leave_if_lost(e)
                return
            return self.send_json(200, {"engine": ENGINE.name, "say": "".join(pieces), "tally": {"in": t_in, "out": t_out}})

        self.send_response(200)
        self.send_header("content-type", "application/x-dmx-stream")
        self.send_header("cache-control", "no-store")
        self.send_header("connection", "close")
        self.end_headers()

        def frame(obj):
            self.wfile.write((json.dumps(obj) + "\n").encode())
            self.wfile.flush()
        try:
            with (NOLOCK if getattr(ENGINE, "sched", None) else LOCK):
                # heartbeats while a long prompt is read, so the stream never goes quiet long enough to be cut;
                # pass per-request so concurrent multi-slot threads under NOLOCK never clobber a shared ENGINE.on_beat
                beat = (lambda done, total: frame({"k": "beat", "read": done, "of": total})) if hasattr(ENGINE, "lib") else None
                if beat is not None:
                    t_in, t_out = ENGINE.generate(turns, tune, lambda piece: frame({"k": "say", "t": piece}), on_beat=beat)
                else:
                    t_in, t_out = ENGINE.generate(turns, tune, lambda piece: frame({"k": "say", "t": piece}))
            frame({"k": "tally", "in": t_in, "out": t_out})
            frame({"k": "end"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                frame({"k": "fault", "why": str(e)})
            except Exception:
                pass
            leave_if_lost(e)
        self.close_connection = True


def main():
    global ENGINE
    p = argparse.ArgumentParser()
    p.add_argument("--model", required=True)
    p.add_argument("--kind", default="auto")
    p.add_argument("--port", type=int, default=8091)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--gpu-layers", type=int, default=99)
    p.add_argument("--ctx", type=int, default=32768)
    p.add_argument("--flash-attn", action="store_true")
    p.add_argument("--device", default="auto")
    p.add_argument("--dtype", default="bfloat16")
    p.add_argument("--vram-reserve", type=float, default=2.5)
    p.add_argument("--kmap", type=int, default=1)
    p.add_argument("--cpu-threads", type=int, default=-1, help="CPU threads for experts not in VRAM (0 = off, -1 = auto: 3/4 of the logical CPUs)")
    p.add_argument("--cpu-experts", default="auto", choices=["auto", "on", "off"], help="CPU expert tier: experts outside VRAM computed by the CPU from RAM")
    p.add_argument("--no-kv8", action="store_true", help="fp16 KV cache instead of int8")
    p.add_argument("--no-lookup", action="store_true", help="no prompt-lookup drafts")
    p.add_argument("--mtp-drafts", type=int, default=0, help="MTP drafts per window: 1-3, 0 = adaptive")
    p.add_argument("--no-mmq", action="store_true", help="no tensor-core prompt reading")
    p.add_argument("--prefetch", action="store_true", help="NVMe tier: prefetch each expert in one read")
    p.add_argument("--gpu", default="auto", help="engine GPU: auto (most VRAM) or an index")
    p.add_argument("--stage-min", type=int, default=64, help="prompt length from which spilled experts are staged in VRAM")
    p.add_argument("--cpu-min-spill", type=float, default=10.0, help="percent of experts outside VRAM that turns the CPU tier on (auto)")
    p.add_argument("--nvme", default="auto", choices=["auto", "on", "off"], help="NVMe tier: cold experts stay on disk (page cache) when they do not fit in free RAM")
    p.add_argument("--cpu-share", type=float, default=1.0, help="share of the out-of-VRAM experts the CPU computes (rest: GPU over PCIe)")
    p.add_argument("--promote", type=int, default=4, help="experts promoted from the CPU tier into VRAM per token")
    p.add_argument("--state-ram-gb", type=float, default=8, help="RAM for saved agent/conversation states")
    p.add_argument("--state-ssd-gb", type=float, default=40, help="SSD space for states spilled from RAM")
    p.add_argument("--state-dir", default=None, help="folder for spilled states (an SSD)")
    p.add_argument("--gpu-limit", type=int, default=100, help="GPU compute duty cycle in percent (lower keeps the desktop smooth)")
    p.add_argument("--no-spec", action="store_true", help="turn off MTP speculative decoding")
    p.add_argument("--no-batch", action="store_true", help="read prompts token by token instead of in batches")
    p.add_argument("--no-graphs", action="store_true", help="replay each decode step as plain kernel launches instead of a CUDA graph")
    p.add_argument("--no-zero-copy", action="store_true", help="copy experts that miss VRAM through the host instead of reading them over PCIe")
    p.add_argument("--repeat-window", type=int, default=64, help="tokens the repeat penalty looks back over")
    p.add_argument("--think", action="store_true", help="let reasoning models think by default")
    p.add_argument("--ablate", default=None, help="duet-ablation profile (JSON) to project out live")
    p.add_argument("--ablate-scale", type=float, default=1.0)
    p.add_argument("--ablate-from", type=int, default=0)
    p.add_argument("--ablate-to", type=int, default=-1)
    p.add_argument("--ablate-apply", default="both", choices=["both", "attention", "experts"])
    p.add_argument("--ablate-shape", default="flat", choices=["flat", "taper-in", "taper-out", "peak"])
    p.add_argument("--ablate-weights", default="", help="comma list, one weight per layer (overrides the shape)")
    p.add_argument("--engine", default="core2", choices=["core2", "dll"], help="Duet Core 2 (NVRTC kernels) or the first Duet Core DLL")
    p.add_argument("--draft-vocab", type=int, default=32768, help="tokens the MTP draft head scores (0 = all)")
    p.add_argument("--chunk", type=int, default=0, help="prompt tokens read per pass (0 = auto)")
    p.add_argument("--slots", type=int, default=1, help="parallel slots: conversations decoded together (1-8)")
    p.add_argument("--attn-split", type=int, default=2048, help="context length where decode attention switches to grouped flash decoding")
    p.add_argument("--adapt-every", type=int, default=64, help="tokens between expert placement rounds")
    p.add_argument("--adapt-swaps", type=int, default=16, help="experts moved into VRAM per round (0 = frozen)")
    p.add_argument("--adapt-decay", type=float, default=0.9, help="how long routing counts are remembered")
    p.add_argument("--no-expert-profile", action="store_true", help="do not load/save the per-model hot-expert profile")
    args = p.parse_args()
    import os as _os
    _os.environ.update({"DUET_ENGINE": args.engine, "DUET_DRAFT_VOCAB": str(args.draft_vocab), "DUET_CHUNK": str(args.chunk), "DUET_SLOTS": str(max(1, min(8, args.slots))),
                        "DUET_ATTN_SPLIT_AT": str(args.attn_split), "DUET_ADAPT_EVERY": str(args.adapt_every),
                        "DUET_ADAPT_SWAPS": str(args.adapt_swaps), "DUET_ADAPT_DECAY": str(args.adapt_decay),
                        "DUET_EXPERT_PROFILE": "0" if args.no_expert_profile else "1", "DUET_SPEC": "0" if args.no_spec else "1",
                        "DUET_CPU_EXPERTS": {"on": "1", "off": "0"}.get(args.cpu_experts, "auto"), "DUET_CPU_SHARE": str(args.cpu_share),
                        "DUET_NVME": {"on": "1", "off": "0"}.get(args.nvme, "auto"),
                        "DUET_KV8": "0" if args.no_kv8 else "1", "DUET_LOOKUP": "0" if args.no_lookup else "1", "DUET_MTP_DRAFTS": str(max(0, min(3, args.mtp_drafts))), "DUET_MMQ": "0" if args.no_mmq else "1",
                        "DUET_PREFETCH": "1" if args.prefetch else "0", "DUET_STAGE_MIN": str(args.stage_min),
                        "DUET_CPU_MIN_SPILL": str(max(0.0, args.cpu_min_spill) / 100.0)})
    if str(args.gpu).isdigit():
        _os.environ["DUET_GPU"] = str(args.gpu)

    kind = detect_kind(args.model) if args.kind == "auto" else args.kind
    emit(state="loading", kind=kind, model=args.model)
    try:
        if kind == "gguf":
            kind = "duet"
        if kind == "duet":
            sys.path.insert(0, str(Path(__file__).resolve().parent / "duet"))
            from core import DuetCore
            ENGINE = DuetCore(args)
        else:
            ENGINE = {"echo": EchoEngine, "seravex": SeravexEngine, "hf": HFEngine}[kind](args)
    except KeyError:
        emit(state="failed", why=f"unknown kind {kind}")
        return 2
    except ImportError as e:
        need = {"duet": "regex + jinja2", "hf": "torch + transformers", "seravex": "torch"}.get(kind, "")
        emit(state="failed", why=f"missing Python package ({e.name or e}) · this model kind needs {need} · run " + ("scripts\\install-forge.ps1" if _os.name == "nt" else "scripts/linux.sh setup"))
        return 3
    except Exception as e:  # noqa: BLE001
        emit(state="failed", why=str(e))
        return 4
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    emit(state="ready", kind=kind, engine=ENGINE.name, port=args.port)
    srv.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
