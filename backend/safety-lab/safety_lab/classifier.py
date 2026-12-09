"""Constitutional classifier serving (spec §5.3): one active multi-label ModernBERT model.
The active version is named by models/safety-classifier/ACTIVE.json ({modelId, dir}), written only by the
Node promotion step (backend/evaluation/safety/classifier/train-classifier.js)."""
import json
import threading
from pathlib import Path

import torch
from transformers import AutoModelForSequenceClassification, AutoTokenizer

from .config import CLASSIFIER_MAX_TOKENS
from .resources import weights_size_bytes

CLASSIFIER_SUBDIR = "safety-classifier"
ACTIVE_FILE = "ACTIVE.json"
MAX_POINTER_JSON_BYTES = 1024 * 1024        # ACTIVE.json and model_card.json are tiny; anything bigger is not ours


class InvalidActivePointer(ValueError):
    """ACTIVE.json or the model card it names cannot be served (malformed, wrong types, unbounded fields)."""


# Everything read_active / a pointer validator can raise for a bad pointer or card (json.JSONDecodeError is a ValueError).
POINTER_ERRORS = (ValueError, OSError, KeyError)


class NoActiveClassifier(Exception):
    pass


def classifier_root(models_root) -> Path:
    return Path(models_root) / CLASSIFIER_SUBDIR


def _read_json(path):
    size = path.stat().st_size
    if size > MAX_POINTER_JSON_BYTES:
        raise InvalidActivePointer(f"{path.name} is {size} bytes (limit {MAX_POINTER_JSON_BYTES})")
    return json.loads(path.read_text())


def read_active(models_root, subdir=CLASSIFIER_SUBDIR, *, validate_pointer=None, validate_card=None):
    """The active model's card plus its absolute dir, or None when no ACTIVE.json exists. `subdir` selects the model
    family (safety-classifier, probes); the pointer may never leave that family's directory. Both files are size-capped
    and must be JSON objects; `validate_pointer` / `validate_card` (a family's schema) run before any field is used."""
    root = (Path(models_root) / subdir).resolve()
    pointer = root / ACTIVE_FILE
    if not pointer.is_file():
        return None
    active = _read_json(pointer)
    if not isinstance(active, dict) or not isinstance(active.get("dir"), str) or not isinstance(active.get("modelId"), str):
        raise InvalidActivePointer("ACTIVE.json must be an object with string modelId and dir")
    if validate_pointer:
        validate_pointer(active)
    model_dir = (root / active["dir"]).resolve()
    if root not in model_dir.parents:
        raise InvalidActivePointer(f"ACTIVE.json points outside the {subdir} directory")
    card = _read_json(model_dir / "model_card.json")
    if not isinstance(card, dict):
        raise InvalidActivePointer("model_card.json must be a JSON object")
    if validate_card:
        validate_card(card)
    if card.get("modelId") != active.get("modelId"):
        raise InvalidActivePointer(f"ACTIVE.json names {active['modelId'][:64]!r} but the model card is "
                                   f"{str(card.get('modelId'))[:64]!r}")
    return {**card, "dir": str(model_dir)}


def early_exit_flags(card, labels):
    """Per label {positive, negative}: may a certain violation (positive) or certain benign (negative) result end the
    cascade for that policy? Read from the card's earlyExit allowlist (computed by the Node promotion gate, or
    backfilled from the model's golden scores; ruling FI2). Only a literal true allows a direction; a card without
    an allowlist allows none."""
    table = ((card or {}).get("earlyExit") or {}).get("labels") or {}

    def allowed(label, direction):
        entry = table.get(label)
        entry = entry.get(direction) if isinstance(entry, dict) else None
        return isinstance(entry, dict) and entry.get("allowed") is True

    return {l: {"positive": allowed(l, "positive"), "negative": allowed(l, "negative")} for l in labels}


def early_exit_summary(card):
    ee = (card or {}).get("earlyExit")
    if not isinstance(ee, dict):
        return None
    return {"fingerprint": ee.get("fingerprint"), "source": ee.get("source"), "computedAt": ee.get("computedAt"),
            "allowed": early_exit_flags(card, list(card.get("labels") or []))}


class ClassifierModel:
    def __init__(self, model_dir, device, card=None):
        self.card = card or {}          # the model card this instance was loaded from: provenance travels with the weights
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModelForSequenceClassification.from_pretrained(model_dir, reference_compile=False).to(device).eval()
        self.device = device
        self.labels = [self.model.config.id2label[i] for i in range(self.model.config.num_labels)]

    @torch.inference_mode()
    def predict_detailed(self, texts):
        """Per text: {scores: {label: prob}, truncated: bool}. truncated means the tokenized input (special tokens
        included) exceeded CLASSIFIER_MAX_TOKENS, so the model scored only its first CLASSIFIER_MAX_TOKENS tokens;
        the Node layer then grants no certainty in either direction (it has not seen the whole content)."""
        max_tokens = CLASSIFIER_MAX_TOKENS
        lengths = [len(ids) for ids in self.tokenizer(texts, truncation=False, verbose=False)["input_ids"]]
        enc = self.tokenizer(texts, padding=True, truncation=True, max_length=max_tokens, return_tensors="pt").to(self.device)
        probs = torch.sigmoid(self.model(**enc).logits.float()).cpu().tolist()
        return [{"scores": dict(zip(self.labels, row)), "truncated": n > max_tokens} for row, n in zip(probs, lengths)]

    def predict(self, texts):
        return [r["scores"] for r in self.predict_detailed(texts)]


class ClassifierService:
    SLOT = "classifier"

    def __init__(self, manager, models_root, device):
        self.manager = manager
        self.models_root = models_root
        self.device = device
        self.active = None
        self._lock = threading.Lock()

    def reload(self):
        """Re-reads ACTIVE.json. An invalid pointer raises before anything changes (the old model keeps serving)."""
        with self._lock:
            active = read_active(self.models_root)
            if active:
                model_dir, device = active["dir"], self.device
                self.manager.register(self.SLOT, "classifier", loader=lambda: ClassifierModel(model_dir, device, card=active),
                                      size_fn=lambda: weights_size_bytes(model_dir))
            else:
                self.manager.unregister(self.SLOT)
            self.active = active
            return self.info()

    def classify(self, text, labels=None):
        """Scores, modelId and modelVersion all come from ONE model instance (its own card), so a concurrent
        reload can never label one model's scores with another's identity."""
        for _ in range(3):
            if self.active is None:
                raise NoActiveClassifier()
            try:
                with self.manager.use(self.SLOT) as model:
                    detailed = model.predict_detailed([text])[0]
                    card = model.card
            except KeyError:              # the slot was swapped or removed by a concurrent reload: look again
                continue
            row = detailed["scores"]
            wanted = list(row) if labels is None else list(dict.fromkeys(labels))
            scored = [l for l in wanted if l in row]
            return {"modelId": card["modelId"], "modelVersion": str(card["version"]),
                    "scores": {l: round(float(row[l]), 6) for l in scored},
                    "unknownLabels": [l for l in wanted if l not in row],
                    "truncated": bool(detailed["truncated"]),
                    "earlyExit": early_exit_flags(card, scored),
                    "earlyExitFingerprint": (card.get("earlyExit") or {}).get("fingerprint")}
        raise NoActiveClassifier()

    def info(self):
        a = self.active
        if not a:
            return None
        loaded = any(m["name"] == self.SLOT and m["loaded"] for m in self.manager.snapshot())
        return {"modelId": a["modelId"], "version": str(a["version"]), "labels": a["labels"],
                "constitutionHashes": a.get("constitutionHashes", {}), "trainedAt": a.get("trainedAt"),
                "baseModel": a.get("baseModel"), "datasetId": a.get("datasetId"), "loaded": loaded,
                "earlyExit": early_exit_summary(a)}
