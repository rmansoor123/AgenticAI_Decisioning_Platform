"""Shared by the page probe's tests: a random Qwen2 with 19 layers (the probe reads layer 17), a head and an extractor of its own size."""
import json
from pathlib import Path

import numpy as np
import torch

from safety_lab import page_probe
from tests.conftest import make_chatml_tokenizer

HIDDEN = 32
PLENTY = lambda: 64 * 1024 ** 3


def make_tiny_page_model(path):
    from transformers import Qwen2Config, Qwen2ForCausalLM
    torch.manual_seed(0)
    tok = make_chatml_tokenizer()
    cfg = Qwen2Config(vocab_size=len(tok), hidden_size=HIDDEN, intermediate_size=64, num_hidden_layers=19, num_attention_heads=4,
                      num_key_value_heads=2, max_position_embeddings=8192, tie_word_embeddings=True)
    Qwen2ForCausalLM(cfg).save_pretrained(path)
    tok.save_pretrained(path)
    return Path(path)


def make_card(model_id="KPPG-TEST-1", **over):
    from safety_lab.models import card_identity
    zero = "0" * 64
    return {"modelId": model_id, "version": "1", "model": card_identity(page_probe.PAGE_MODEL_KEY), "layer": page_probe.PAGE_LAYER,
            "hiddenSize": HIDDEN, "promptSha256": page_probe.PROMPT_SHA256, "method": dict(page_probe.METHOD),
            "data": {"split": "training", "splitSha256": zero, "dataSha256": zero}, "commit": "a" * 40, **over}


def make_head(models_root, model_id="KPPG-TEST-1", *, activate=True, tensors=None, **over):
    rng = np.random.default_rng(0)
    out = Path(models_root) / page_probe.PAGE_PROBE_SUBDIR / model_id
    out.mkdir(parents=True)
    page_probe.save_head(out, **(tensors or {"weight": rng.normal(size=HIDDEN), "bias": 0.25, "mean": np.zeros(HIDDEN), "scale": np.ones(HIDDEN)}))
    (out / "model_card.json").write_text(json.dumps(make_card(model_id, **over)))
    if activate:
        (out.parent / "ACTIVE.json").write_text(json.dumps({"modelId": model_id, "dir": model_id, "activatedAt": "2026-12-25T00:00:00.000Z"}))
    return out


def write_rows(path, rows):
    Path(path).write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    return path
