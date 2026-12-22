#!/usr/bin/env python3
"""Sample from a trained SERAVEX checkpoint."""
from __future__ import annotations

import argparse
from pathlib import Path

import torch

from model import Seravex
from tokenizer import load_tokenizer, encode, decode


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--checkpoint", default=str(Path(__file__).parent / "checkpoints" / "seed"))
    p.add_argument("--prompt", default="SERAVEX is")
    p.add_argument("--tokens", type=int, default=80)
    p.add_argument("--temp", type=float, default=0.8)
    p.add_argument("--top-k", type=int, default=40)
    args = p.parse_args()

    ckpt = Path(args.checkpoint)
    model, meta = Seravex.load_checkpoint(ckpt / "model.pt")
    tok = load_tokenizer(ckpt / "tokenizer.json")
    ids = torch.tensor([encode(tok, args.prompt)])
    with torch.no_grad():
        out = model.generate(ids, max_new_tokens=args.tokens, temperature=args.temp, top_k=args.top_k)
    text = decode(tok, out[0].tolist())
    print(text)
    print(f"\n[{meta.get('params', 0)} params · trained {meta.get('steps', 0)} steps · val {meta.get('val_after')} ]")


if __name__ == "__main__":
    raise SystemExit(main())
