#!/usr/bin/env python3
"""SERAVEX local inference server, speaking DMX/1 (Duet Matrix Exchange).

    python seravex/serve.py --checkpoint seravex/checkpoints/seed --port 8090

GET  /health
GET  /dmx/1/hello
GET  /dmx/1/engines
POST /dmx/1/exchange   {engine, turns:[{who, say}], tune:{heat, nucleus, span}, flow}
POST /dmx/1/measure    {text}

The protocol is defined in server/dmx.js. Loopback only.
"""
from __future__ import annotations

import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import torch

from model import Seravex
from tokenizer import load_tokenizer, encode, decode

LOCK = threading.Lock()
MODEL = None
TOKENIZER = None
MODEL_ID = "seravex-seed"


def text_from_turns(turns) -> str:
    return "\n".join(str(t.get("say", "")) for t in (turns or []) if isinstance(t, dict)).strip() + "\n"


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
            return self.send_json(200, {"ok": True, "engine": MODEL_ID})
        if path == "/dmx/1/hello":
            return self.send_json(200, {"dmx": 1, "node": {"id": "seravex", "name": "SERAVEX core"}, "caps": ["exchange", "flow", "tally", "measure"]})
        if path == "/dmx/1/engines":
            return self.send_json(200, {"engines": [{"engine": MODEL_ID, "label": MODEL_ID, "origin": "seravex"}]})
        return self.send_json(404, {"why": "unknown DMX route"})

    def do_POST(self):
        try:
            length = int(self.headers.get("content-length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            return self.send_json(400, {"why": "invalid json"})
        path = self.path.rstrip("/")
        if path == "/dmx/1/measure":
            return self.send_json(200, {"count": len(encode(TOKENIZER, str(body.get("text", "")), bos=False))})
        if path != "/dmx/1/exchange":
            return self.send_json(404, {"why": "unknown DMX route"})

        turns = body.get("turns") or []
        if not turns:
            return self.send_json(400, {"why": "no turns"})
        tune = body.get("tune") or {}
        prompt = text_from_turns(turns)
        max_new = min(int(tune.get("span") or 96), 256)
        temp = float(tune.get("heat", 0.8) or 0.8)
        flow = bool(body.get("flow"))

        ids = torch.tensor([encode(TOKENIZER, prompt)])
        with LOCK:
            with torch.no_grad():
                out = MODEL.generate(ids, max_new_tokens=max_new, temperature=temp, top_k=40)
        full = decode(TOKENIZER, out[0].tolist())
        answer = full[len(prompt):].strip() if full.startswith(prompt) else full
        t_in = len(encode(TOKENIZER, prompt))
        t_out = max(1, len(encode(TOKENIZER, answer, bos=False)))

        if not flow:
            return self.send_json(200, {"engine": MODEL_ID, "say": answer, "tally": {"in": t_in, "out": t_out}})

        self.send_response(200)
        self.send_header("content-type", "application/x-dmx-stream")
        self.send_header("cache-control", "no-store")
        self.send_header("connection", "close")
        self.end_headers()
        words = answer.split(" ")
        for i, word in enumerate(words):
            piece = word + (" " if i < len(words) - 1 else "")
            self.wfile.write((json.dumps({"k": "say", "t": piece}) + "\n").encode())
            self.wfile.flush()
        self.wfile.write((json.dumps({"k": "tally", "in": t_in, "out": t_out}) + "\n" + json.dumps({"k": "end"}) + "\n").encode())
        self.wfile.flush()
        self.close_connection = True


def main():
    global MODEL, TOKENIZER, MODEL_ID
    p = argparse.ArgumentParser()
    p.add_argument("--checkpoint", default=str(Path(__file__).parent / "checkpoints" / "seed"))
    p.add_argument("--port", type=int, default=8090)
    p.add_argument("--host", default="127.0.0.1")
    args = p.parse_args()

    ckpt = Path(args.checkpoint)
    MODEL, meta = Seravex.load_checkpoint(ckpt / "model.pt")
    TOKENIZER = load_tokenizer(ckpt / "tokenizer.json")
    MODEL_ID = meta.get("name", "seravex-seed").lower().replace(" ", "-")
    print(json.dumps({"serving": MODEL_ID, "params": meta.get("params"), "dmx": f"http://{args.host}:{args.port}/dmx/1"}))
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    raise SystemExit(main())
