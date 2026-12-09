"""NLI cross-encoder for claim verification (spec §5.4). Labels are mapped by NAME from the model config
(cross-encoder/nli-deberta-v3-base: 0 contradiction, 1 entailment, 2 neutral), never by index."""
import torch
from huggingface_hub import snapshot_download
from transformers import AutoModelForSequenceClassification, AutoTokenizer

from .config import NLI_MAX_TOKENS, NLI_MODEL, NLI_REVISION
from .resources import weights_size_bytes

LABEL_MAP = {"entailment": "supported", "contradiction": "contradicted", "neutral": "unsupported"}


def resolve_nli_dir():
    return snapshot_download(NLI_MODEL, revision=NLI_REVISION, allow_patterns=["*.json", "model.safetensors", "spm.model"])


class NliInputError(ValueError):
    """The caller's text cannot be scored (e.g. the hypothesis alone exceeds the token budget): a 422, not an outage."""


class NliModel:
    def __init__(self, model_dir, device):
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModelForSequenceClassification.from_pretrained(model_dir).to(device).eval()
        self.device = device
        names = {int(i): str(n).lower() for i, n in self.model.config.id2label.items()}
        missing = set(LABEL_MAP) - set(names.values())
        if missing:
            raise ValueError(f"NLI model config lacks labels {sorted(missing)}: {names}")
        self.index_to_label = {i: LABEL_MAP[n] for i, n in names.items() if n in LABEL_MAP}

    @torch.inference_mode()
    def classify(self, pairs):
        try:
            enc = self.tokenizer([p for p, _ in pairs], [h for _, h in pairs], padding=True, truncation="only_first",
                                 max_length=NLI_MAX_TOKENS, return_tensors="pt")
        except Exception as e:  # noqa: BLE001 - the fast tokenizer raises a bare Exception ("Truncation error"); only tokenizing is guarded
            raise NliInputError(str(e)[:200]) from e
        enc = enc.to(self.device)
        probs = torch.softmax(self.model(**enc).logits.float(), dim=-1).cpu()
        out = []
        for row in probs:
            i = int(row.argmax())
            out.append({"label": self.index_to_label[i], "confidence": round(float(row[i]), 6)})
        return out


class NliService:
    SLOT = "nli"

    def __init__(self, manager, device, dir_fn=resolve_nli_dir):
        self.manager = manager
        self._dir = None

        def model_dir():
            if self._dir is None:
                self._dir = str(dir_fn())
            return self._dir

        manager.register(self.SLOT, "nli", loader=lambda: NliModel(model_dir(), device),
                         size_fn=lambda: weights_size_bytes(model_dir()))

    def classify(self, pairs):
        with self.manager.use(self.SLOT) as model:
            return model.classify(pairs)

    def info(self):
        loaded = any(m["name"] == self.SLOT and m["loaded"] for m in self.manager.snapshot())
        return {"model": NLI_MODEL, "revision": NLI_REVISION, "loaded": loaded}
