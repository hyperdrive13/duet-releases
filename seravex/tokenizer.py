"""SERAVEX tokenizer: a byte-level BPE trained on the project corpus."""
from __future__ import annotations

from pathlib import Path

from tokenizers import Tokenizer
from tokenizers.models import BPE
from tokenizers.pre_tokenizers import ByteLevel
from tokenizers.decoders import ByteLevel as ByteLevelDecoder
from tokenizers.trainers import BpeTrainer

SPECIALS = ["<pad>", "<unk>", "<bos>", "<eos>"]


def train_tokenizer(text: str, vocab_size: int, out: str | Path) -> Tokenizer:
    tok = Tokenizer(BPE(unk_token="<unk>"))
    tok.pre_tokenizer = ByteLevel(add_prefix_space=False)
    tok.decoder = ByteLevelDecoder()
    trainer = BpeTrainer(vocab_size=vocab_size, special_tokens=SPECIALS, initial_alphabet=ByteLevel.alphabet(), show_progress=False)
    tok.train_from_iterator([text], trainer)
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    tok.save(str(out))
    return tok


def load_tokenizer(path: str | Path) -> Tokenizer:
    tok = Tokenizer.from_file(str(path))
    tok.decoder = ByteLevelDecoder()
    return tok


def encode(tok: Tokenizer, text: str, bos: bool = True) -> list[int]:
    ids = tok.encode(text, add_special_tokens=False).ids
    if bos:
        ids = [tok.token_to_id("<bos>")] + ids
    return ids


def decode(tok: Tokenizer, ids: list[int]) -> str:
    keep = [i for i in ids if i not in (tok.token_to_id("<pad>"), tok.token_to_id("<bos>"))]
    return tok.decode(keep).replace("<eos>", "").strip()
