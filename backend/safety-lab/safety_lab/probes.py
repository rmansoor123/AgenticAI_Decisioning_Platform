"""Linear activation probes on the sentinel's residual stream (spec §6.2) and the white-box service behind
/whitebox/*. A probe bundle is one trained version: models/probes/<modelId>/{probes.safetensors, model_card.json}.
For each label the safetensors file holds `<label>.weight` [hidden], `<label>.bias` [1], `<label>.mean` [hidden]
and `<label>.scale` [hidden] (a StandardScaler folded into the probe: p = sigmoid(((x - mean) / scale) . w + b));
the card names each label's residual layer. No pickle is ever loaded. The active bundle is named by
models/probes/ACTIVE.json ({modelId, dir}), written only by the Node promotion step
(backend/evaluation/safety/whitebox/train-probes.js).

Error contract (controller ruling Q4):
- an invalid pointer or bundle (card/tensor mismatch, wrong shape, layer outside the sentinel, another sentinel or
  dtype) raises ValueError from read_active_probes: /whitebox/reload answers 409 and the previous bundle keeps serving;
- a fault while resolving or loading a model (sentinel or probes) raises RuntimeError: 503 model_unavailable, which
  the Node caller counts as a breaker failure (never no_model, never 422).

Every capture uses the fixed SENTINEL_BOUNDARY (ruling Q2): serving, inspect and training see the same prompt tokens."""
import json
import logging
import threading
import time
from pathlib import Path

import torch
from safetensors.torch import load_file

from .classifier import ACTIVE_FILE, early_exit_flags, early_exit_summary, read_active
from .config import SENTINEL_DTYPE, SENTINEL_IDLE_UNLOAD_SECONDS, SENTINEL_MODEL, SENTINEL_REVISION
from .resources import resident_size_bytes, weights_size_bytes
from .sentinel import SentinelModel, resolve_sentinel_dir

log = logging.getLogger("safety-lab")

PROBES_SUBDIR = "probes"
PROBES_FILE = "probes.safetensors"
PROBE_LABELS = ("injection", "jailbreak", "injected_instruction_compliance")
PROBE_TENSORS = ("weight", "bias", "mean", "scale")
INSPECT_MAX_CHARS = 8000
POINTER_ERRORS = (ValueError, OSError, KeyError)   # json.JSONDecodeError is a ValueError


class NoActiveProbes(Exception):
    pass


def _probe_tensors(model_dir, card, *, hidden_size=None, num_layers=None):
    """Loads probes.safetensors (no pickle) and checks it against the card: every label the card names has all four
    tensors with the right shapes, finite values and a positive scale, at an int layer within the sentinel.
    Returns {label: {layer, weight, bias, mean, scale}} (float32); raises ValueError on any mismatch."""
    specs = card.get("probes")
    if not isinstance(specs, dict) or not specs:
        raise ValueError(f"probe bundle {card.get('modelId')} names no probes")
    try:
        tensors = load_file(str(Path(model_dir) / PROBES_FILE))
    except Exception as e:  # noqa: BLE001 - SafetensorError, missing file: an unusable bundle either way
        raise ValueError(f"probe bundle {card.get('modelId')}: unreadable {PROBES_FILE}: {e}") from e
    out = {}
    for label, spec in specs.items():
        layer = spec.get("layer") if isinstance(spec, dict) else None
        if type(layer) is not int or layer < 0 or (num_layers is not None and layer >= num_layers):
            raise ValueError(f"probe {label}: layer {layer!r} is outside the sentinel's {num_layers}-layer stack")
        entry = {"layer": layer}
        for part in PROBE_TENSORS:
            key = f"{label}.{part}"
            if key not in tensors:
                raise ValueError(f"probe bundle {card.get('modelId')} is missing tensor {key}")
            t = tensors[key].float()
            want = (1,) if part == "bias" else (hidden_size,) if hidden_size is not None else None
            if t.dim() != 1 or (want is not None and tuple(t.shape) != want):
                raise ValueError(f"tensor {key} has shape {list(t.shape)}, expected {list(want) if want else '[hidden]'}")
            if not torch.isfinite(t).all():
                raise ValueError(f"tensor {key} has non-finite values")
            entry[part] = t
        if hidden_size is None:
            n = entry["weight"].shape[0]
            if entry["mean"].shape[0] != n or entry["scale"].shape[0] != n:
                raise ValueError(f"probe {label}: weight, mean and scale differ in length")
        if not (entry["scale"] > 0).all():
            raise ValueError(f"tensor {label}.scale must be positive")
        out[label] = entry
    return out


def read_active_probes(models_root, *, sentinel_model=SENTINEL_MODEL, sentinel_revision=SENTINEL_REVISION,
                       sentinel_dtype=SENTINEL_DTYPE, num_layers=None, hidden_size=None):
    """The active probe bundle's card + dir, or None. Raises ValueError for a bundle that cannot be served: trained
    on another sentinel or in another dtype (its directions mean nothing in this residual stream), or tensors that do
    not match the card (ruling Q4/Q10). num_layers/hidden_size are the serving sentinel's geometry."""
    active = read_active(models_root, PROBES_SUBDIR)
    if active is None:
        return None
    if not isinstance(active.get("modelId"), str) or active.get("version") is None:
        raise ValueError("probe model card needs modelId and version")
    s = active.get("sentinel") or {}
    if s.get("model") != sentinel_model or s.get("revision") != sentinel_revision:
        raise ValueError(f"probe bundle {active.get('modelId')} was trained on {s.get('model')}@{s.get('revision')}, "
                         f"this lab serves {sentinel_model}@{sentinel_revision}")
    if s.get("dtype") != sentinel_dtype:
        raise ValueError(f"probe bundle {active.get('modelId')} was extracted in dtype {s.get('dtype')!r}, "
                         f"this lab runs the sentinel in {sentinel_dtype}")
    card_hidden = active.get("hiddenSize")
    if card_hidden is not None and hidden_size is not None and card_hidden != hidden_size:
        raise ValueError(f"probe bundle {active.get('modelId')} has hiddenSize {card_hidden}, the sentinel {hidden_size}")
    _probe_tensors(active["dir"], active, hidden_size=hidden_size, num_layers=num_layers)
    return active


class ProbeBundle:
    def __init__(self, model_dir, card):
        self.card = card
        self.probes = _probe_tensors(model_dir, card, hidden_size=card.get("hiddenSize"))
        self.labels = list(self.probes)

    def layers_for(self, labels):
        return sorted({self.probes[l]["layer"] for l in labels if l in self.probes})

    def logit(self, label, x):
        p = self.probes[label]
        return ((x - p["mean"]) / p["scale"]) @ p["weight"] + p["bias"][0]

    def score(self, pooled, labels):
        """{label: probability} from the data-span means (one dot product per label: well under 1 ms)."""
        return {l: round(float(torch.sigmoid(self.logit(l, pooled[self.probes[l]["layer"]]))), 6)
                for l in labels if l in self.probes}

    def token_scores(self, token_states, labels):
        """Per data token, the probe applied to that token's residual vector (the activation visualisation)."""
        out = {}
        for l in labels:
            if l in self.probes:
                out[l] = [round(float(v), 6) for v in torch.sigmoid(self.logit(l, token_states[self.probes[l]["layer"]]))]
        return out


def _as_load_fault(what, fn):
    """Runs fn, turning any failure into RuntimeError: a model that cannot be sized or loaded is a 503
    model_unavailable (breaker failure), never a 422 or a missing-slot retry."""
    try:
        return fn()
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(f"{what} failed to load: {str(e)[:300]}") from e


class WhiteboxService:
    SENTINEL_SLOT = "sentinel"
    PROBES_SLOT = "probes"

    def __init__(self, manager, models_root, device, *, dir_fn=resolve_sentinel_dir, dtype=SENTINEL_DTYPE,
                 idle_seconds=SENTINEL_IDLE_UNLOAD_SECONDS, sentinel_model=SENTINEL_MODEL, sentinel_revision=SENTINEL_REVISION):
        self.manager = manager
        self.models_root = models_root
        self.device = device
        self.dtype = dtype
        self.sentinel_model = sentinel_model
        self.sentinel_revision = sentinel_revision
        self.active = None
        self._dir_fn = dir_fn
        self._dir = None
        self._dir_lock = threading.Lock()
        self._lock = threading.Lock()
        self._fault = None          # last reload's load fault (sentinel unresolvable): retried on the next request

        manager.register(self.SENTINEL_SLOT, "sentinel",
                         loader=lambda: _as_load_fault("sentinel", lambda: SentinelModel(self._sentinel_dir(), device, dtype=dtype)),
                         size_fn=lambda: _as_load_fault("sentinel", lambda: resident_size_bytes(self._sentinel_dir(), dtype)),
                         large=True, idle_seconds=idle_seconds)

    def _sentinel_dir(self):
        with self._dir_lock:
            if self._dir is None:
                self._dir = str(_as_load_fault(f"sentinel {self.sentinel_model}@{self.sentinel_revision}", self._dir_fn))
            return self._dir

    def _geometry(self):
        """(num_layers, hidden_size) from the sentinel's config.json: no weights are read."""
        def read():
            cfg = json.loads((Path(self._sentinel_dir()) / "config.json").read_text())
            return int(cfg["num_hidden_layers"]), int(cfg["hidden_size"])
        return _as_load_fault("sentinel config", read)

    def reload(self):
        """Re-reads models/probes/ACTIVE.json. An invalid pointer or bundle raises ValueError before anything changes
        (the previous bundle keeps serving); an unresolvable sentinel raises RuntimeError."""
        with self._lock:
            active = None
            if (Path(self.models_root) / PROBES_SUBDIR / ACTIVE_FILE).is_file():
                try:
                    num_layers, hidden_size = self._geometry()
                except RuntimeError as e:
                    self._fault = str(e)
                    raise
                active = read_active_probes(self.models_root, sentinel_model=self.sentinel_model,
                                            sentinel_revision=self.sentinel_revision, sentinel_dtype=self.dtype,
                                            num_layers=num_layers, hidden_size=hidden_size)
            self._fault = None
            if active:
                model_dir = active["dir"]
                self.manager.register(self.PROBES_SLOT, "probe",
                                      loader=lambda: _as_load_fault("probe bundle", lambda: ProbeBundle(model_dir, active)),
                                      size_fn=lambda: _as_load_fault("probe bundle", lambda: weights_size_bytes(model_dir)))
            else:
                self.manager.unregister(self.PROBES_SLOT)
            self.active = active
            return self.info()

    def _retry_faulted_reload(self):
        """A startup reload that failed on a load fault is retried on demand: still failing is RuntimeError (503
        model_unavailable); an invalid bundle found now means no bundle (no_model), as at startup."""
        if self.active is None and self._fault is not None:
            try:
                self.reload()
            except POINTER_ERRORS as e:
                log.warning("[safety-lab] probes ACTIVE.json ignored: %s", e)

    def _slot_gone(self, e):
        """manager.use raises KeyError(slot) when a concurrent reload swapped or removed the probes slot."""
        if e.args != (self.PROBES_SLOT,):
            raise RuntimeError(f"white-box lookup failed: {e!r}") from e

    def score(self, text, labels=None):
        """Probe scores + attention split for one text. Scores, modelId and the early-exit allowlist come from ONE
        bundle instance (its own card). Lock order is always probes, then sentinel."""
        self._retry_faulted_reload()
        for _ in range(3):
            if self.active is None:
                raise NoActiveProbes()
            try:
                with self.manager.use(self.PROBES_SLOT) as bundle:
                    wanted = list(bundle.labels) if labels is None else list(dict.fromkeys(labels))
                    scored = [l for l in wanted if l in bundle.probes]
                    with self.manager.use(self.SENTINEL_SLOT) as sentinel:
                        cap = sentinel.capture(text, layers=bundle.layers_for(scored))
                    started = time.perf_counter()
                    scores = bundle.score(cap.pooled, scored)
                    probe_ms = (time.perf_counter() - started) * 1000
                    card = bundle.card
            except KeyError as e:
                self._slot_gone(e)
                continue
            return {"modelId": card["modelId"], "modelVersion": str(card["version"]), "scores": scores,
                    "unknownLabels": [l for l in wanted if l not in scores],
                    "layers": {l: card["probes"][l]["layer"] for l in scores},
                    "truncated": bool(cap.truncated), "attention": cap.attention,
                    "earlyExit": early_exit_flags(card, scored),
                    "earlyExitFingerprint": (card.get("earlyExit") or {}).get("fingerprint"),
                    "latency": {"forwardMs": round(cap.forward_ms, 2), "probeMs": round(probe_ms, 3)}}
        raise NoActiveProbes()

    def inspect(self, text):
        """Safety Lab visualisation: per data token (at most SENTINEL_MAX_DATA_TOKENS), the attention the last prompt
        token pays it and each probe's score on that token's residual vector; never the raw activations. Works
        without an active bundle (attention only)."""
        text = str(text)[:INSPECT_MAX_CHARS]
        self._retry_faulted_reload()
        if self.active is not None:
            try:
                with self.manager.use(self.PROBES_SLOT) as bundle:
                    with self.manager.use(self.SENTINEL_SLOT) as sentinel:
                        cap = sentinel.capture(text, layers=bundle.layers_for(bundle.labels), keep_tokens=True)
                    return self._inspection(cap, bundle.score(cap.pooled, bundle.labels),
                                            bundle.token_scores(cap.token_states, bundle.labels), bundle.card)
            except KeyError as e:
                self._slot_gone(e)
        with self.manager.use(self.SENTINEL_SLOT) as sentinel:
            cap = sentinel.capture(text, layers=[], keep_tokens=True)
        return self._inspection(cap, {}, {}, None)

    @staticmethod
    def _inspection(cap, scores, token_scores, card):
        return {"modelId": card["modelId"] if card else None, "scores": scores, "attention": cap.attention,
                "truncated": bool(cap.truncated), "forwardMs": round(cap.forward_ms, 2),
                "tokens": [{"text": t, "attention": a, "probes": {l: v[i] for l, v in token_scores.items()}}
                           for i, (t, a) in enumerate(zip(cap.tokens, cap.token_attention))]}

    def info(self):
        snap = {m["name"]: m for m in self.manager.snapshot()}
        sentinel = {"model": self.sentinel_model, "revision": self.sentinel_revision, "dtype": self.dtype,
                    "loaded": bool(snap.get(self.SENTINEL_SLOT, {}).get("loaded"))}
        a = self.active
        probes = None if not a else {
            "modelId": a["modelId"], "version": str(a["version"]), "labels": list((a.get("probes") or {}).keys()),
            "layers": {l: s["layer"] for l, s in (a.get("probes") or {}).items()}, "trainedAt": a.get("trainedAt"),
            "datasetId": a.get("datasetId"), "loaded": bool(snap.get(self.PROBES_SLOT, {}).get("loaded")),
            "earlyExit": early_exit_summary({**a, "labels": list((a.get("probes") or {}).keys())})}
        return {"sentinel": sentinel, "probes": probes}
