"""SERAVEX architecture tests: forward, loss, backward, generation, tokenizer."""
from __future__ import annotations

import sys
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from model import Config, Seravex, human_params  # noqa: E402
from tokenizer import train_tokenizer, load_tokenizer, encode, decode  # noqa: E402

passed = 0
def ok(name, cond):
    global passed
    assert cond, name
    passed += 1
    print("ok  " + name)

cfg = Config(vocab_size=128, d_model=64, n_layers=2, n_heads=4, n_kv_heads=2, ffn_hidden=128, max_seq=32)
model = Seravex(cfg)
ok("parameter count is positive", model.n_params > 0)
ok("params are a sane size", model.n_params < 1_000_000)

ids = torch.randint(0, cfg.vocab_size, (2, 16))
targets = torch.randint(0, cfg.vocab_size, (2, 16))
logits, loss = model(ids, targets)
ok("logits shape", tuple(logits.shape) == (2, 16, cfg.vocab_size))
ok("loss is finite", torch.isfinite(loss).item())
loss.backward()
grad = model.blocks[0].attn.q.weight.grad
ok("gradients flow to attention", grad is not None and torch.isfinite(grad).all().item())

model.eval()
with torch.no_grad():
    out = model.generate(torch.tensor([[1, 2, 3]]), max_new_tokens=8, temperature=0.7, top_k=8)
ok("generation grows the sequence", out.shape[1] == 11)

text = (HERE / "data" / "seed.txt").read_text(encoding="utf-8")
tok_path = HERE / "checkpoints" / "_test_tokenizer.json"
tok = train_tokenizer(text, 512, tok_path)
sample = "SERAVEX is a local intelligence engine."
ok("tokenizer round-trips", decode(tok, encode(tok, sample)) == sample)
ok("tokenizer handles code", decode(tok, encode(tok, "def f(x):\n    return x * 2")) == "def f(x):\n    return x * 2")
reloaded = load_tokenizer(tok_path)
ok("tokenizer reloads", reloaded.get_vocab_size() == 512)

print(f"\n{passed} passed, 0 failed · {human_params(model.n_params)} params")
