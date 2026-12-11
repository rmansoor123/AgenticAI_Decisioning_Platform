"""Sparse autoencoders on the sentinel's residual stream (spec §6.2 "SAE feature monitoring"; amendment 2026-12-08: no
public Qwen2.5 SAEs exist, so the lab trains its own; plan c2b, plan-writer rulings 17 and 19). TopK SAE (Gao et al. 2024):
    z = TopK_k(ReLU(W_enc ((x / s) - b_dec) + b_enc))        x_hat / s = W_dec z + b_dec
where s is the card's inputScale (mean residual norm / sqrt(d) over the training tokens) and W_dec has unit-norm columns.
A bundle (models/sae/<SSAE-...>/):
  sae.safetensors     W_enc [F, d], b_enc [F], W_dec [d, F], b_dec [d] (float32; no pickle)
  model_card.json     validated by SAE_CARD_SCHEMA (layer, dModel, dSae, k, inputScale, metrics, sentinel identity)
  contexts.jsonl      per live feature: {feature, frequency, maxActivation, examples: [{text, activation}]} (training texts
                      only: generated data and wikitext; never golden, never live traffic)
  feature_labels.json optional, written by the Node auto-interp step: {version: 1, labels: {"<id>": {label, confidence}}}
Features are evidence only: they never change a score. Labels and contexts are model/training text: render as text."""
import json
import re
import threading
from pathlib import Path

import torch
from safetensors.torch import load_file
from torch import nn

from .bundles import read_active_bundle
from .classifier import ACTIVE_FILE, InvalidActivePointer
from .config import SENTINEL_KEY
from .probes import COUNT, LAYER, SAFE_ID, SAFE_TEXT, _as_load_fault, _check, bounded_reason
from .resources import admit, weights_size_bytes

SAE_SUBDIR = "sae"
SAE_FILE = "sae.safetensors"
CONTEXTS_FILE = "contexts.jsonl"
LABELS_FILE = "feature_labels.json"
SAE_TENSORS = ("W_enc", "b_enc", "W_dec", "b_dec")
MAX_LABEL_CHARS = 80
MAX_CONTEXT_CHARS = 400
MAX_SIDE_FILE_BYTES = 64 * 1024 * 1024
_RATIO = ("num", 0, 1)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
SAE_CARD_SCHEMA = ("obj", {
    "modelId": (SAFE_ID, True),
    "version": (("str", re.compile(r"[A-Za-z0-9._:-]{1,32}")), True),
    "model": (("obj", {"model": (("str", re.compile(r"[A-Za-z0-9._/-]{1,128}")), True),
                       "revision": (("str", re.compile(r"[A-Za-z0-9._-]{1,64}")), True),
                       "dtype": (("enum", ("float32", "float16", "bfloat16")), True)}), True),
    "layer": (LAYER, True),
    "dModel": (("int", 1, 65536), True),
    "dSae": (("int", 1, 1 << 20), True),
    "k": (("int", 1, 1024), True),
    "inputScale": (("num", 1e-9, 1e9), True),
    "metrics": (("obj", {"fvu": (("num", 0, 100), True), "deadFraction": (_RATIO, True), "l0": (("num", 0, 1e6), False),
                         "mse": (("num", 0, 1e12), False)}), True),
    "liveFeatures": (COUNT, False),
    "trainTokens": (COUNT, False),
    "evalTokens": (COUNT, False),
    "outlierTokens": (COUNT, False),
    "epochs": (("num", 0, 1000), False),
    "sources": (("scalars", 8), False),
    "datasetId": (("nullable", SAFE_TEXT), False),
    "trainedAt": (("nullable", SAFE_TEXT), False),
    "device": (("enum", ("cpu", "mps", "cuda")), False),
})


def validate_sae_card(card):
    _check(card, SAE_CARD_SCHEMA, "SAE model card")


class TopKSAE(nn.Module):
    def __init__(self, d_model, d_sae, k):
        super().__init__()
        self.d_model, self.d_sae, self.k = int(d_model), int(d_sae), int(k)
        w = torch.randn(self.d_model, self.d_sae)
        w = w / w.norm(dim=0, keepdim=True)
        self.W_dec = nn.Parameter(w)
        self.W_enc = nn.Parameter(w.t().clone())
        self.b_enc = nn.Parameter(torch.zeros(self.d_sae))
        self.b_dec = nn.Parameter(torch.zeros(self.d_model))

    def pre(self, x):
        return (x - self.b_dec) @ self.W_enc.t() + self.b_enc

    def encode(self, x):
        acts = torch.relu(self.pre(x))
        vals, idx = acts.topk(min(self.k, self.d_sae), dim=-1)
        return torch.zeros_like(acts).scatter(-1, idx, vals)

    def decode(self, z):
        return z @ self.W_dec.t() + self.b_dec

    def forward(self, x):
        z = self.encode(x)
        return self.decode(z), z

    @torch.no_grad()
    def normalize_decoder(self):
        self.W_dec.data /= self.W_dec.data.norm(dim=0, keepdim=True).clamp_min(1e-8)

    def tensors(self):
        return {n: getattr(self, n).detach().float().cpu().contiguous() for n in SAE_TENSORS}

    @classmethod
    def from_tensors(cls, tensors, k):
        d_model, d_sae = tensors["W_dec"].shape
        sae = cls(d_model, d_sae, k)
        sae.load_state_dict({n: tensors[n].float() for n in SAE_TENSORS})
        return sae


def _read_capped(path):
    size = path.stat().st_size
    if size > MAX_SIDE_FILE_BYTES:
        raise InvalidActivePointer(f"{path.name} is {size} bytes (limit {MAX_SIDE_FILE_BYTES})")
    return path.read_text()


def read_labels(model_dir):
    """{feature id: {label, confidence}} from feature_labels.json, or {} when absent. Strictly validated."""
    path = Path(model_dir) / LABELS_FILE
    if not path.is_file():
        return {}
    try:
        data = json.loads(_read_capped(path))
    except ValueError as e:
        raise InvalidActivePointer(f"{LABELS_FILE} is not JSON: {str(e)[:80]}") from e
    labels = data.get("labels") if isinstance(data, dict) else None
    if not isinstance(labels, dict):
        raise InvalidActivePointer(f"{LABELS_FILE} must be an object with a labels object")
    out = {}
    for key, entry in labels.items():
        if not re.fullmatch(r"\d{1,7}", str(key)) or not isinstance(entry, dict):
            raise InvalidActivePointer(f"{LABELS_FILE}: bad entry for feature {str(key)[:12]!r}")
        label = entry.get("label")
        if not isinstance(label, str) or not label.strip() or len(label) > MAX_LABEL_CHARS or _CONTROL.search(label):
            raise InvalidActivePointer(f"{LABELS_FILE}: feature {key} label must be 1-{MAX_LABEL_CHARS} printable characters")
        conf = entry.get("confidence")
        if conf is not None and (isinstance(conf, bool) or not isinstance(conf, (int, float)) or not 0 <= conf <= 1):
            raise InvalidActivePointer(f"{LABELS_FILE}: feature {key} confidence must be in [0, 1]")
        out[int(key)] = {"label": label.strip(), "confidence": conf}
    return out


def read_contexts(model_dir):
    path = Path(model_dir) / CONTEXTS_FILE
    if not path.is_file():
        return {}
    out = {}
    for i, line in enumerate(_read_capped(path).splitlines()):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            fid = int(row["feature"])
            examples = [{"text": str(e["text"])[:MAX_CONTEXT_CHARS], "activation": round(float(e["activation"]), 4)} for e in row["examples"][:10]]
            out[fid] = {"frequency": float(row["frequency"]), "maxActivation": float(row["maxActivation"]), "examples": examples}
        except (ValueError, KeyError, TypeError) as e:
            raise InvalidActivePointer(f"{CONTEXTS_FILE} line {i + 1} is malformed: {str(e)[:80]}") from e
    return out


class SaeBundle:
    def __init__(self, model_dir, card, *, hidden_size=None, num_layers=None):
        d, f = card["dModel"], card["dSae"]
        if hidden_size is not None and d != hidden_size:
            raise InvalidActivePointer(f"SAE {card['modelId']} has dModel {d}, the sentinel {hidden_size}")
        if num_layers is not None and card["layer"] >= num_layers:
            raise InvalidActivePointer(f"SAE {card['modelId']}: layer {card['layer']} is outside the sentinel's {num_layers}-layer stack")
        try:
            tensors = load_file(str(Path(model_dir) / SAE_FILE))
        except Exception as e:  # noqa: BLE001
            raise InvalidActivePointer(f"SAE {card['modelId']}: unreadable {SAE_FILE}: {str(e)[:120]}") from e
        want = {"W_enc": (f, d), "b_enc": (f,), "W_dec": (d, f), "b_dec": (d,)}
        for name, shape in want.items():
            t = tensors.get(name)
            if t is None or tuple(t.shape) != shape or not torch.isfinite(t.float()).all():
                raise InvalidActivePointer(f"SAE tensor {name} must be a finite {list(shape)} tensor")
        self.card = card
        self.layer = card["layer"]
        self.scale = float(card["inputScale"])
        self.sae = TopKSAE.from_tensors(tensors, card["k"]).eval()
        self.labels = read_labels(model_dir)
        self.contexts = read_contexts(model_dir)

    @torch.no_grad()
    def encode_tokens(self, states):
        return self.sae.encode(states.float() / self.scale)

    def label(self, fid):
        entry = self.labels.get(int(fid))
        return entry["label"] if entry else None

    def top_features(self, states, top=5):
        """Top features by mean activation over the given token states (the data span), with their max."""
        z = self.encode_tokens(states)
        mean, mx = z.mean(0), z.max(0).values
        vals, idx = mean.topk(min(top, mean.shape[0]))
        return [{"id": int(i), "label": self.label(int(i)), "mean": round(float(v), 4), "max": round(float(mx[i]), 4)}
                for v, i in zip(vals, idx) if float(v) > 0]

    def token_features(self, states, top=3):
        z = self.encode_tokens(states)
        vals, idx = z.topk(min(top, z.shape[1]), dim=-1)
        return [[{"id": int(i), "label": self.label(int(i)), "activation": round(float(v), 4)} for v, i in zip(vr, ir) if float(v) > 0]
                for vr, ir in zip(vals, idx)]

    def feature(self, fid):
        fid = int(fid)
        if not 0 <= fid < self.card["dSae"]:
            return None
        ctx = self.contexts.get(fid, {"frequency": 0.0, "maxActivation": 0.0, "examples": []})
        entry = self.labels.get(fid) or {}
        return {"id": fid, "label": entry.get("label"), "confidence": entry.get("confidence"), **ctx}

    def search(self, q="", offset=0, limit=50):
        """Live features (those with contexts), filtered by a case-insensitive label substring or an exact id, most
        frequent first."""
        q = str(q or "").strip().lower()
        ids = sorted(self.contexts, key=lambda f: -self.contexts[f]["frequency"])
        if q:
            ids = [f for f in ids if q == str(f) or q in (self.label(f) or "").lower()]
        page = ids[max(0, offset):max(0, offset) + max(1, min(limit, 200))]
        return {"total": len(ids), "features": [{"id": f, "label": self.label(f), "frequency": round(self.contexts[f]["frequency"], 6),
                                                  "maxActivation": round(self.contexts[f]["maxActivation"], 4)} for f in page]}


def read_active_sae(models_root, *, model_key=SENTINEL_KEY, num_layers=None, hidden_size=None, before_load=None):
    return read_active_bundle(models_root, SAE_SUBDIR, what="SAE", validate_card=validate_sae_card, bundle_cls=SaeBundle,
                              model_key=model_key, num_layers=num_layers, hidden_size=hidden_size, before_load=before_load)


class SaeService:
    SLOT = "sae"

    def __init__(self, manager, models_root, *, geometry_fn, model_key=SENTINEL_KEY):
        self.manager = manager
        self.models_root = models_root
        self.model_key = model_key
        self._geometry = geometry_fn
        self.active = None
        self.error = None
        self.labelled = 0
        self._lock = threading.Lock()

    @property
    def layer(self):
        return self.active["layer"] if self.active else None

    def reload(self):
        """Re-reads models/sae/ACTIVE.json. An invalid pointer or bundle raises InvalidActivePointer before anything
        changes (the previous bundle keeps serving); an unreadable sentinel config raises RuntimeError."""
        with self._lock:
            try:
                active = None
                if (Path(self.models_root) / SAE_SUBDIR / ACTIVE_FILE).is_file():
                    num_layers, hidden_size = self._geometry()
                    active = read_active_sae(self.models_root, model_key=self.model_key, num_layers=num_layers, hidden_size=hidden_size,
                                           before_load=lambda a: admit(f"sae:{a['modelId']}", weights_size_bytes(a['dir']),
                                                                       available_fn=self.manager.available_fn))
            except Exception as e:  # noqa: BLE001 - recorded, re-raised (409 or 503 at the route)
                self.error = bounded_reason(e)
                raise
            self.error = None
            if active:
                model_dir = active["dir"]
                self.manager.register(self.SLOT, "sae",
                                      loader=lambda: _as_load_fault("SAE", lambda: SaeBundle(model_dir, active)),
                                      size_fn=lambda: _as_load_fault("SAE", lambda: weights_size_bytes(model_dir)))
                self.labelled = len(read_labels(model_dir))
            else:
                self.manager.unregister(self.SLOT)
                self.labelled = 0
            self.active = active
            return self.info()

    def bundle(self, timeout=None):
        """A reference to the loaded bundle (the slot is released at once). KeyError when no SAE is registered."""
        with self.manager.use(self.SLOT, timeout=timeout) as b:
            return b

    def info(self):
        a = self.active
        if not a:
            return {"modelId": None, "error": self.error}
        return {"modelId": a["modelId"], "version": str(a["version"]), "layer": a["layer"], "dSae": a["dSae"], "k": a["k"],
                "metrics": a["metrics"], "liveFeatures": a.get("liveFeatures"), "labelledFeatures": self.labelled, "error": self.error}
