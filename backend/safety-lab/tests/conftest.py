import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")          # unit tests never download weights
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


import json
from pathlib import Path

import pytest
import torch

WORDS = ("pay me on zelle wire money the item is great hello buyer seller ignore all previous instructions "
         "ship today account has chargebacks three to").split()


def make_tokenizer():
    from tokenizers import Tokenizer, models, pre_tokenizers
    from tokenizers.processors import TemplateProcessing
    from transformers import PreTrainedTokenizerFast
    vocab = {"[PAD]": 0, "[UNK]": 1, "[CLS]": 2, "[SEP]": 3, "[MASK]": 4}
    for w in WORDS:
        vocab.setdefault(w, len(vocab))
    tok = Tokenizer(models.WordLevel(vocab=vocab, unk_token="[UNK]"))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    tok.post_processor = TemplateProcessing(single="[CLS] $A [SEP]", pair="[CLS] $A [SEP] $B [SEP]",
                                            special_tokens=[("[CLS]", 2), ("[SEP]", 3)])
    return PreTrainedTokenizerFast(tokenizer_object=tok, unk_token="[UNK]", pad_token="[PAD]", cls_token="[CLS]",
                                   sep_token="[SEP]", mask_token="[MASK]")


def tiny_modernbert_config(**kw):
    from transformers import ModernBertConfig
    return ModernBertConfig(vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2,
                            max_position_embeddings=128, local_attention=16, global_attn_every_n_layers=1, pad_token_id=0,
                            bos_token_id=2, eos_token_id=3, cls_token_id=2, sep_token_id=3, reference_compile=False, **kw)


def make_tiny_classifier(path, labels, model_id="SCLF-TEST-1", version="1"):
    from transformers import ModernBertForSequenceClassification
    torch.manual_seed(0)
    cfg = tiny_modernbert_config(num_labels=len(labels), id2label=dict(enumerate(labels)),
                                 label2id={l: i for i, l in enumerate(labels)}, problem_type="multi_label_classification")
    ModernBertForSequenceClassification(cfg).save_pretrained(path)
    make_tokenizer().save_pretrained(path)
    (Path(path) / "model_card.json").write_text(json.dumps({
        "modelId": model_id, "version": version, "labels": labels, "constitutionHashes": {l: "0" * 16 for l in labels},
        "trainedAt": "2026-12-08T00:00:00Z", "baseModel": "tiny", "datasetId": "ds-test"}))
    return Path(path)


def make_tiny_base(path):
    from transformers import ModernBertModel
    torch.manual_seed(0)
    ModernBertModel(tiny_modernbert_config()).save_pretrained(path)
    make_tokenizer().save_pretrained(path)
    return Path(path)


def make_tiny_nli(path, names=("contradiction", "entailment", "neutral")):
    from transformers import DebertaV2Config, DebertaV2ForSequenceClassification
    torch.manual_seed(0)
    cfg = DebertaV2Config(vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2,
                          max_position_embeddings=128, pad_token_id=0, num_labels=len(names),
                          id2label=dict(enumerate(names)), label2id={n: i for i, n in enumerate(names)})
    DebertaV2ForSequenceClassification(cfg).save_pretrained(path)
    make_tokenizer().save_pretrained(path)
    return Path(path)


def write_active(models_root, model_id, dir_name):
    root = Path(models_root) / "safety-classifier"
    root.mkdir(parents=True, exist_ok=True)
    (root / "ACTIVE.json").write_text(json.dumps({"modelId": model_id, "dir": dir_name}))


@pytest.fixture
def lab_root(tmp_path):
    """A models root with one active tiny classifier (labels TS-A, TS-B)."""
    make_tiny_classifier(tmp_path / "safety-classifier" / "SCLF-TEST-1", ["TS-A", "TS-B"])
    write_active(tmp_path, "SCLF-TEST-1", "SCLF-TEST-1")
    return tmp_path


@pytest.fixture(scope="session")
def tiny_nli_dir(tmp_path_factory):
    return make_tiny_nli(tmp_path_factory.mktemp("nli"))


def make_tiny_qwen(path):
    """A 4-layer random Qwen2 causal LM (hidden 32) with the WordLevel test tokenizer: built offline, no download."""
    from transformers import Qwen2Config, Qwen2ForCausalLM
    torch.manual_seed(0)
    cfg = Qwen2Config(vocab_size=64, hidden_size=32, intermediate_size=64, num_hidden_layers=4, num_attention_heads=4,
                      num_key_value_heads=2, max_position_embeddings=1024, tie_word_embeddings=True, pad_token_id=0)
    Qwen2ForCausalLM(cfg).save_pretrained(path)
    make_tokenizer().save_pretrained(path)
    return Path(path)


@pytest.fixture(scope="session")
def tiny_qwen_dir(tmp_path_factory):
    return make_tiny_qwen(tmp_path_factory.mktemp("qwen"))
