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


class NoActiveClassifier(Exception):
    pass


def classifier_root(models_root) -> Path:
    return Path(models_root) / CLASSIFIER_SUBDIR


def read_active(models_root):
    """The active model's card plus its absolute dir, or None when no ACTIVE.json exists."""
    root = classifier_root(models_root).resolve()
    pointer = root / ACTIVE_FILE
    if not pointer.is_file():
        return None
    active = json.loads(pointer.read_text())
    model_dir = (root / str(active["dir"])).resolve()
    if root not in model_dir.parents:
        raise ValueError("ACTIVE.json points outside the classifier directory")
    card = json.loads((model_dir / "model_card.json").read_text())
    if card.get("modelId") != active.get("modelId"):
        raise ValueError(f"ACTIVE.json names {active.get('modelId')} but the model card is {card.get('modelId')}")
    return {**card, "dir": str(model_dir)}


class ClassifierModel:
    def __init__(self, model_dir, device):
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModelForSequenceClassification.from_pretrained(model_dir, reference_compile=False).to(device).eval()
        self.device = device
        self.labels = [self.model.config.id2label[i] for i in range(self.model.config.num_labels)]

    @torch.inference_mode()
    def predict(self, texts):
        enc = self.tokenizer(texts, padding=True, truncation=True, max_length=CLASSIFIER_MAX_TOKENS, return_tensors="pt").to(self.device)
        probs = torch.sigmoid(self.model(**enc).logits.float()).cpu().tolist()
        return [dict(zip(self.labels, row)) for row in probs]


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
            self.manager.unregister(self.SLOT)
            self.active = active
            if active:
                model_dir, device = active["dir"], self.device
                self.manager.register(self.SLOT, "classifier", loader=lambda: ClassifierModel(model_dir, device),
                                      size_fn=lambda: weights_size_bytes(model_dir))
            return self.info()

    def classify(self, text, labels=None):
        active = self.active
        if active is None:
            raise NoActiveClassifier()
        try:
            with self.manager.use(self.SLOT) as model:
                row = model.predict([text])[0]
        except KeyError:                  # unregistered by a concurrent reload to "no model"
            raise NoActiveClassifier()
        wanted = list(row) if labels is None else list(dict.fromkeys(labels))
        return {"modelId": active["modelId"], "modelVersion": str(active["version"]),
                "scores": {l: round(float(row[l]), 6) for l in wanted if l in row},
                "unknownLabels": [l for l in wanted if l not in row]}

    def info(self):
        a = self.active
        if not a:
            return None
        loaded = any(m["name"] == self.SLOT and m["loaded"] for m in self.manager.snapshot())
        return {"modelId": a["modelId"], "version": str(a["version"]), "labels": a["labels"],
                "constitutionHashes": a.get("constitutionHashes", {}), "trainedAt": a.get("trainedAt"),
                "baseModel": a.get("baseModel"), "datasetId": a.get("datasetId"), "loaded": loaded}
