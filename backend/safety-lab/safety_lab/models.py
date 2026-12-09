"""The lab's model catalogue (config.LAB_MODELS) and lazy weight access (phase c2a).
A key ('qwen2.5-1.5b', 'qwen2.5-7b') names one pinned model; resolve_model_dir downloads/reads only that revision.
ShardedTensors reads single tensors from one or many safetensors shards (model.safetensors, or the shards named by
model.safetensors.index.json) without loading the model: the layer-streamed extractor reads one layer at a time."""
import json
from pathlib import Path

from huggingface_hub import snapshot_download
from safetensors import safe_open

from .config import LAB_MODELS

SNAPSHOT_PATTERNS = ["*.json", "*.safetensors", "merges.txt", "vocab.json"]


class UnknownModel(ValueError):
    pass


def model_spec(key):
    if key not in LAB_MODELS:
        raise UnknownModel(f"unknown lab model {key!r}; one of {sorted(LAB_MODELS)}")
    return {**LAB_MODELS[key], "key": key}


def resolve_model_dir(key):
    """Local snapshot dir of a catalogue model. Online this asks the Hub for metadata: call it once per load."""
    spec = model_spec(key)
    return snapshot_download(spec["model"], revision=spec["revision"], allow_patterns=SNAPSHOT_PATTERNS)


def card_identity(key, dtype=None):
    """The {model, revision, dtype} a probe or steering card records for this key."""
    spec = model_spec(key)
    return {"model": spec["model"], "revision": spec["revision"], "dtype": dtype or spec["dtype"]}


def key_for(model_id, revision):
    for key, spec in LAB_MODELS.items():
        if spec["model"] == model_id and spec["revision"] == revision:
            return key
    return None


class ShardedTensors:
    """Tensor-by-name access across safetensors shards; each shard file is opened once, lazily."""

    def __init__(self, model_dir):
        root = Path(model_dir)
        index = root / "model.safetensors.index.json"
        if index.is_file():
            weight_map = json.loads(index.read_text()).get("weight_map")
            if not isinstance(weight_map, dict) or not weight_map:
                raise ValueError(f"{index} has no weight_map")
            self._where = {name: root / fname for name, fname in weight_map.items()}
        else:
            single = root / "model.safetensors"
            if not single.is_file():
                raise FileNotFoundError(f"no safetensors weights under {root}")
            with safe_open(str(single), "pt") as f:
                self._where = {name: single for name in f.keys()}
        self._handles = {}

    def names(self):
        return list(self._where)

    def get(self, name):
        path = self._where[name]
        handle = self._handles.get(path)
        if handle is None:
            handle = self._handles[path] = safe_open(str(path), "pt")
        return handle.get_tensor(name)

    def prefixed(self, prefix):
        return {name[len(prefix):]: self.get(name) for name in self._where if name.startswith(prefix)}
