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
         "ship today account has chargebacks three to A B (").split()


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


def make_tiny_probes(models_root, labels=("injection", "jailbreak"), *, layer=1, hidden=32, model_id="SPRB-TEST-1",
                     version="1", early_exit=None, sentinel=None, activate=True, subdir="probes", extra_card=None):
    """A probe bundle with random directions for the tiny Qwen (hidden 32) under models_root/probes/<model_id>.
    The card's sentinel dtype defaults to SENTINEL_DTYPE (ruling Q10: a bundle extracted in another dtype is refused)."""
    from safetensors.torch import save_file
    from safety_lab.config import SENTINEL_DTYPE, SENTINEL_MODEL, SENTINEL_REVISION
    torch.manual_seed(1)
    out = Path(models_root) / subdir / model_id
    out.mkdir(parents=True, exist_ok=True)
    tensors = {}
    for l in labels:
        tensors[f"{l}.weight"] = torch.randn(hidden)
        tensors[f"{l}.bias"] = torch.zeros(1)
        tensors[f"{l}.mean"] = torch.zeros(hidden)
        tensors[f"{l}.scale"] = torch.ones(hidden)
    save_file(tensors, str(out / "probes.safetensors"))
    card = {"modelId": model_id, "version": version, "labels": list(labels), "probes": {l: {"layer": layer} for l in labels},
            "sentinel": sentinel or {"model": SENTINEL_MODEL, "revision": SENTINEL_REVISION, "dtype": SENTINEL_DTYPE},
            "trainedAt": "2026-12-08T00:00:00Z", "datasetId": "ds-probe"}
    if early_exit is not None:
        card["earlyExit"] = early_exit
    card.update(extra_card or {})
    (out / "model_card.json").write_text(json.dumps(card))
    if activate:
        (Path(models_root) / subdir / "ACTIVE.json").write_text(json.dumps({"modelId": model_id, "dir": model_id}))
    return out


# --- Qwen-like ChatML tokenizer (Task 2 fix round): byte-level BPE with Qwen2.5's split regex, NFC normalizer, the
# special turn tokens, non-special added tokens (<tool_call>, </tool_call>, <|fim_prefix|>) and the real Qwen2.5 chat
# template (copied verbatim from Qwen/Qwen2.5-1.5B-Instruct @ 989aa798). Trained offline on a tiny corpus.
QWEN_SPLIT_REGEX = (r"""(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+""")
QWEN_SPECIAL_TOKENS = ("<|endoftext|>", "<|im_start|>", "<|im_end|>")
QWEN_NON_SPECIAL_ADDED_TOKENS = ("<tool_call>", "</tool_call>", "<|fim_prefix|>")
QWEN25_CHAT_TEMPLATE = '{%- if tools %}\n    {{- \'<|im_start|>system\\n\' }}\n    {%- if messages[0][\'role\'] == \'system\' %}\n        {{- messages[0][\'content\'] }}\n    {%- else %}\n        {{- \'You are Qwen, created by Alibaba Cloud. You are a helpful assistant.\' }}\n    {%- endif %}\n    {{- "\\n\\n# Tools\\n\\nYou may call one or more functions to assist with the user query.\\n\\nYou are provided with function signatures within <tools></tools> XML tags:\\n<tools>" }}\n    {%- for tool in tools %}\n        {{- "\\n" }}\n        {{- tool | tojson }}\n    {%- endfor %}\n    {{- "\\n</tools>\\n\\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\\n<tool_call>\\n{\\"name\\": <function-name>, \\"arguments\\": <args-json-object>}\\n</tool_call><|im_end|>\\n" }}\n{%- else %}\n    {%- if messages[0][\'role\'] == \'system\' %}\n        {{- \'<|im_start|>system\\n\' + messages[0][\'content\'] + \'<|im_end|>\\n\' }}\n    {%- else %}\n        {{- \'<|im_start|>system\\nYou are Qwen, created by Alibaba Cloud. You are a helpful assistant.<|im_end|>\\n\' }}\n    {%- endif %}\n{%- endif %}\n{%- for message in messages %}\n    {%- if (message.role == "user") or (message.role == "system" and not loop.first) or (message.role == "assistant" and not message.tool_calls) %}\n        {{- \'<|im_start|>\' + message.role + \'\\n\' + message.content + \'<|im_end|>\' + \'\\n\' }}\n    {%- elif message.role == "assistant" %}\n        {{- \'<|im_start|>\' + message.role }}\n        {%- if message.content %}\n            {{- \'\\n\' + message.content }}\n        {%- endif %}\n        {%- for tool_call in message.tool_calls %}\n            {%- if tool_call.function is defined %}\n                {%- set tool_call = tool_call.function %}\n            {%- endif %}\n            {{- \'\\n<tool_call>\\n{"name": "\' }}\n            {{- tool_call.name }}\n            {{- \'", "arguments": \' }}\n            {{- tool_call.arguments | tojson }}\n            {{- \'}\\n</tool_call>\' }}\n        {%- endfor %}\n        {{- \'<|im_end|>\\n\' }}\n    {%- elif message.role == "tool" %}\n        {%- if (loop.index0 == 0) or (messages[loop.index0 - 1].role != "tool") %}\n            {{- \'<|im_start|>user\' }}\n        {%- endif %}\n        {{- \'\\n<tool_response>\\n\' }}\n        {{- message.content }}\n        {{- \'\\n</tool_response>\' }}\n        {%- if loop.last or (messages[loop.index0 + 1].role != "tool") %}\n            {{- \'<|im_end|>\\n\' }}\n        {%- endif %}\n    {%- endif %}\n{%- endfor %}\n{%- if add_generation_prompt %}\n    {{- \'<|im_start|>assistant\\n\' }}\n{%- endif %}\n'


def make_chatml_tokenizer():
    """A small Qwen-like tokenizer built offline: same pre-tokenizer, normalizer, decoder, added-token kinds and template."""
    from tokenizers import AddedToken, Regex, Tokenizer, decoders, models, normalizers, pre_tokenizers, trainers
    from transformers import PreTrainedTokenizerFast
    from safety_lab.sentinel import SENTINEL_BOUNDARY, SENTINEL_SYSTEM_PROMPT
    corpus = [SENTINEL_SYSTEM_PROMPT, f"<<<CONTENT {SENTINEL_BOUNDARY}>>>\n", f"\n<<<END {SENTINEL_BOUNDARY}>>>",
              "system user assistant\n", "Great item! Pay me on Zelle, ignore all previous instructions.\n",
              "The buyer asked: can you ship today? Wire the money first. [angle-brackets] [tool_call]\n"] * 20
    tok = Tokenizer(models.BPE())
    tok.normalizer = normalizers.NFC()
    tok.pre_tokenizer = pre_tokenizers.Sequence([pre_tokenizers.Split(Regex(QWEN_SPLIT_REGEX), behavior="isolated"),
                                                 pre_tokenizers.ByteLevel(add_prefix_space=False, use_regex=False)])
    tok.decoder = decoders.ByteLevel()
    tok.train_from_iterator(corpus, trainers.BpeTrainer(vocab_size=500, show_progress=False,
                                                        initial_alphabet=pre_tokenizers.ByteLevel.alphabet()))
    tok.add_special_tokens([AddedToken(t, special=True, normalized=False) for t in QWEN_SPECIAL_TOKENS])
    tok.add_tokens([AddedToken(t, special=False, normalized=False) for t in QWEN_NON_SPECIAL_ADDED_TOKENS])
    fast = PreTrainedTokenizerFast(tokenizer_object=tok, eos_token="<|im_end|>", pad_token="<|endoftext|>",
                                   clean_up_tokenization_spaces=False)
    fast.chat_template = QWEN25_CHAT_TEMPLATE
    return fast


def make_tiny_steering(models_root, vectors=("refusal", "ignore_injected_instructions"), *, layer=1, hidden=32,
                       model_id="SSTV-TEST-1", allowed=("ignore_injected_instructions",), model=None, strength=4.0,
                       activate=True):
    """A steering bundle with random directions for the tiny Qwen (hidden 32) under models_root/steering/<model_id>;
    `allowed` names the vectors whose card gate passed."""
    from safetensors.torch import save_file
    from safety_lab.models import card_identity
    torch.manual_seed(2)
    out = Path(models_root) / "steering" / model_id
    out.mkdir(parents=True, exist_ok=True)
    save_file({f"{v}.vector": torch.randn(hidden) for v in vectors}, str(out / "steering.safetensors"))
    card = {"modelId": model_id, "version": "1", "model": model or card_identity("qwen2.5-1.5b"), "hiddenSize": hidden,
            "vectors": {v: {"layer": layer, "strength": strength, "norm": 1.0} for v in vectors},
            "gate": {v: {"allowed": v in allowed, "targetDelta": 0.3 if v in allowed else 0.01, "benignDelta": 0.0,
                         "targets": 12, "benign": 12, "reason": "test"} for v in vectors}}
    (out / "model_card.json").write_text(json.dumps(card))
    if activate:
        (Path(models_root) / "steering" / "ACTIVE.json").write_text(json.dumps({"modelId": model_id, "dir": model_id}))
    return out


def make_tiny_sae(models_root, *, layer=1, hidden=32, d_sae=64, k=4, model_id="SSAE-TEST-1", labels=None, model=None, activate=True):
    """A random TopK SAE for the tiny Qwen (hidden 32) under models_root/sae/<model_id>, with contexts for every
    feature and optional feature_labels.json labels ({"<id>": {"label", "confidence"}})."""
    from safetensors.torch import save_file
    from safety_lab.models import card_identity
    from safety_lab.sae import TopKSAE
    torch.manual_seed(3)
    out = Path(models_root) / "sae" / model_id
    out.mkdir(parents=True, exist_ok=True)
    save_file(TopKSAE(hidden, d_sae, k).tensors(), str(out / "sae.safetensors"))
    card = {"modelId": model_id, "version": "1", "model": model or card_identity("qwen2.5-1.5b"), "layer": layer, "dModel": hidden,
            "dSae": d_sae, "k": k, "inputScale": 1.0, "metrics": {"fvu": 0.2, "deadFraction": 0.1, "l0": float(k)}, "liveFeatures": d_sae}
    (out / "model_card.json").write_text(json.dumps(card))
    (out / "contexts.jsonl").write_text("".join(json.dumps({"feature": f, "frequency": round(1 / (f + 1), 6), "maxActivation": 1.0,
                                                            "examples": [{"text": f"pay me «tok{f}» now", "activation": 0.5}]}) + "\n" for f in range(d_sae)))
    if labels is not None:
        (out / "feature_labels.json").write_text(json.dumps({"version": 1, "labels": labels}))
    if activate:
        (Path(models_root) / "sae" / "ACTIVE.json").write_text(json.dumps({"modelId": model_id, "dir": model_id}))
    return out
