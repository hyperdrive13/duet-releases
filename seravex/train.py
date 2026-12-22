#!/usr/bin/env python3
"""Train SERAVEX from random initialisation on the project corpus.

    python seravex/train.py --steps 80 --out seravex/checkpoints/seed

Produces a genuine checkpoint (model.pt), its tokenizer, config and training
metadata. Nothing is downloaded; the corpus is seravex/data/seed.txt.
"""
from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import torch

from model import Config, Seravex, human_params
from tokenizer import train_tokenizer, encode, decode


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--config", default=str(Path(__file__).parent / "config.json"))
    p.add_argument("--data", default=str(Path(__file__).parent / "data" / "seed.txt"))
    p.add_argument("--out", default=str(Path(__file__).parent / "checkpoints" / "seed"))
    p.add_argument("--steps", type=int, default=80)
    p.add_argument("--batch", type=int, default=8)
    p.add_argument("--block", type=int, default=96)
    p.add_argument("--lr", type=float, default=3e-3)
    args = p.parse_args()

    torch.manual_seed(7)
    torch.set_num_threads(min(4, torch.get_num_threads()))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    text = Path(args.data).read_text(encoding="utf-8")
    cfg = Config.load(args.config)
    tok_path = out / "tokenizer.json"
    tok = train_tokenizer(text, cfg.vocab_size, tok_path)
    ids = encode(tok, text)
    split = max(cfg.max_seq + 1, int(len(ids) * 0.9))
    train_ids, val_ids = ids[:split], ids[split:]
    if len(val_ids) < args.block + 2:
        val_ids = ids[-args.block - 2:]
    print(json.dumps({"corpus_chars": len(text), "tokens": len(ids), "train_tokens": len(train_ids), "val_tokens": len(val_ids)}))

    def batch(source):
        ix = torch.randint(0, len(source) - args.block - 1, (args.batch,))
        x = torch.stack([torch.tensor(source[i:i + args.block]) for i in ix])
        y = torch.stack([torch.tensor(source[i + 1:i + args.block + 1]) for i in ix])
        return x, y

    model = Seravex(cfg)
    print(json.dumps({"params": model.n_params, "param_human": human_params(model.n_params), "config": cfg.__dict__}))
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01, betas=(0.9, 0.95))
    total = args.steps
    warmup = max(4, total // 20)

    def lr_at(step):
        if step < warmup:
            return args.lr * (step + 1) / warmup
        t = (step - warmup) / max(1, total - warmup)
        return args.lr * 0.1 + (args.lr * 0.9) * 0.5 * (1 + math.cos(math.pi * t))

    def eval_loss():
        model.eval()
        with torch.no_grad():
            x, y = batch(val_ids)
            _, loss = model(x, y)
        model.train()
        return float(loss)

    before = eval_loss()
    print(json.dumps({"val_before": round(before, 4)}))
    t0 = time.time()
    last = None
    for step in range(total):
        for g in opt.param_groups:
            g["lr"] = lr_at(step)
        x, y = batch(train_ids)
        _, loss = model(x, y)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        last = float(loss)
        if step % 10 == 0 or step == total - 1:
            print(json.dumps({"step": step + 1, "loss": round(last, 4), "lr": round(lr_at(step), 5), "sec": round(time.time() - t0, 1)}), flush=True)

    after = eval_loss()
    model.eval()
    prompt = "SERAVEX is"
    with torch.no_grad():
        gen = model.generate(torch.tensor([encode(tok, prompt)]), max_new_tokens=48, temperature=0.8, top_k=40)
    sample = decode(tok, gen[0].tolist())

    cfg.save(out / "config.json")
    meta = {
        "name": "SERAVEX-seed",
        "status": "trained-from-scratch-reference",
        "steps": total,
        "params": model.n_params,
        "train_loss": round(last, 4),
        "val_before": round(before, 4),
        "val_after": round(after, 4),
        "corpus_chars": len(text),
        "tokens": len(ids),
        "seconds": round(time.time() - t0, 1),
        "sample": sample,
        "config": cfg.__dict__,
    }
    model.save_checkpoint(out / "model.pt", meta)
    (out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps({"saved": str(out), "val_after": round(after, 4), "delta": round(after - before, 4), "sample": sample[:160]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
