"""Linear activation probes on the sentinel's residual stream (spec §6.2) and the white-box service behind
/whitebox/*. A probe bundle is one trained version: models/probes/<modelId>/{probes.safetensors, model_card.json}.
For each label the safetensors file holds `<label>.weight` [hidden], `<label>.bias` [1], `<label>.mean` [hidden]
and `<label>.scale` [hidden] (a StandardScaler folded into the probe: p = sigmoid(((x - mean) / scale) . w + b));
the card names each label's residual layer. No pickle is ever loaded. The active bundle is named by
models/probes/ACTIVE.json ({modelId, dir, activatedAt}), written only by the Node promotion step
(backend/evaluation/safety/whitebox/train-probes.js).

ACTIVE.json and model_card.json are untrusted files: both are checked against one schema (PROBE_POINTER_SCHEMA,
PROBE_CARD_SCHEMA: allowed keys, types, bounded strings on a safe charset, finite numbers in range) before any field
is used, so a malformed promotion write is refused (InvalidActivePointer), never a lab crash.

Error contract (controller rulings Q4/Q10):
- an invalid pointer or bundle (schema, card/tensor mismatch, wrong shape, layer outside the sentinel, another
  sentinel or dtype) raises InvalidActivePointer (a ValueError): /whitebox/reload answers 409 and the previous bundle
  keeps serving; at startup the white-box layer starts with probes disabled and /health reports the bounded reason;
- a fault while resolving or loading a model (sentinel or probes) raises RuntimeError: 503 model_unavailable, which
  the Node caller counts as a breaker failure (never no_model, never 422);
- untrusted data the sentinel refuses to tokenise (an added-token id survived neutralisation) raises AddedTokenInData:
  422 invalid_input / added_token_in_data, a refusal to score, not a breaker failure.

Every capture uses the fixed SENTINEL_BOUNDARY (ruling Q2): serving, inspect and training see the same prompt tokens.
The white-box early-exit allowlist is positive-only: a card's negative direction is never passed on.
Deception (c2a) is an evidence-only label: never in the allowlist; its own gate result is served as evidenceGate."""
import json
import logging
import math
import re
import threading
import time
from pathlib import Path

import torch
from safetensors.torch import load_file

from .classifier import (ACTIVE_FILE, POINTER_ERRORS, InvalidActivePointer, early_exit_flags, early_exit_summary,
                         read_active)
from .config import (LAB_MODELS, SENTINEL_KEY, SENTINEL_DTYPE, SENTINEL_IDLE_UNLOAD_SECONDS, SENTINEL_MODEL, SENTINEL_REVISION,
                     SENTINEL_SLOT_WAIT_SECONDS)
from .models import model_spec
from .resources import resident_size_bytes, weights_size_bytes
from .sentinel import ADDED_TOKEN_REFUSAL, SentinelModel, resolve_sentinel_dir

log = logging.getLogger("safety-lab")

PROBES_SUBDIR = "probes"
PROBES_FILE = "probes.safetensors"
# Native-mode probe bundles (plan c2a Task 3): one pointer directory per non-sentinel catalogue model
# (models/<probesSubdir>/ACTIVE.json), trained by the 7B batch job and read by the native generation route.
NATIVE_PROBE_KEYS = tuple(k for k in LAB_MODELS if k != SENTINEL_KEY)
PROBE_LABELS = ("injection", "jailbreak", "injected_instruction_compliance", "deception")
PROBE_TENSORS = ("weight", "bias", "mean", "scale")
EARLY_EXIT_DIRECTIONS = ("positive", "negative")
INSPECT_MAX_CHARS = 8000
REASON_MAX_CHARS = 200
MAX_LAYER = 1023


class NoActiveProbes(Exception):
    pass


class AddedTokenInData(ValueError):
    """The sentinel refused the text: an added-token id would have entered the data span."""


def _show(value, limit=40):
    """A bounded repr of an untrusted value for error messages."""
    r = repr(value)
    return r if len(r) <= limit else r[:limit] + "..."


def bounded_reason(e):
    return f"{type(e).__name__}: {e}"[:REASON_MAX_CHARS]


# --- schema ---------------------------------------------------------------------------------------------------------
# Field specs: ("str", regex) | ("int", lo, hi) | ("num", lo, hi) | ("bool",) | ("enum", values) | ("list", item, max)
# | ("obj", {key: (spec, required)}) | ("map", key_spec, value_spec, max) | ("nullable", spec) | ("scalars", max)
SAFE_ID = ("str", re.compile(r"[A-Za-z0-9._:-]{1,64}"))
SAFE_TEXT = ("str", re.compile(r"[A-Za-z0-9._:+-]{1,64}"))
SAFE_DIR = ("str", re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"))
SHORT_NOTE = ("str", re.compile(r"[^\x00-\x1f\x7f]{0,300}"))
LABEL = ("enum", PROBE_LABELS)
LAYER = ("int", 0, MAX_LAYER)
FINITE = ("num", -1e9, 1e9)
COUNT = ("int", 0, 10 ** 9)

PROBE_POINTER_SCHEMA = ("obj", {"modelId": (SAFE_ID, True), "dir": (SAFE_DIR, True), "activatedAt": (("nullable", SAFE_TEXT), False)})

_DIRECTION = ("obj", {"allowed": (("bool",), True), "disabled": (("bool",), False), "cases": (COUNT, False),
                      "atRisk": (COUNT, False), "errors": (COUNT, False), "errorRate": (("nullable", ("num", 0, 1)), False),
                      "positives": (COUNT, False), "negatives": (COUNT, False), "reason": (SHORT_NOTE, False)})
_EARLY_EXIT = ("obj", {"fingerprint": (SAFE_ID, True), "source": (SAFE_TEXT, False),
                       "computedAt": (("nullable", SAFE_TEXT), False), "criteria": (("scalars", 32), False),
                       "labels": (("map", LABEL, ("map", ("enum", EARLY_EXIT_DIRECTIONS), _DIRECTION, 2), len(PROBE_LABELS)), True)})
_VAL = ("obj", {"averagePrecision": (("num", 0, 1), False), "auroc": (("num", 0, 1), False), "f1": (("num", 0, 1), False),
                "n": (COUNT, False), "positives": (COUNT, False)})
_EVIDENCE_GATE = ("obj", {"passed": (("bool",), True), "f1": (("nullable", ("num", 0, 1)), False),
                          "auroc": (("nullable", ("num", 0, 1)), False), "positives": (COUNT, False),
                          "negatives": (COUNT, False), "reason": (SHORT_NOTE, False)})
_NULL_RATIO = ("nullable", ("num", 0, 1))
_ATT_CAL = ("obj", {"label": (LABEL, True), "a": (FINITE, True), "b": (FINITE, True), "trainAuroc": (_NULL_RATIO, False), "valAuroc": (_NULL_RATIO, False)})
_ATT_SCORE = ("obj", {"label": (LABEL, True), "a": (FINITE, True), "b": (FINITE, True), "allowed": (("bool",), True), "auroc": (_NULL_RATIO, False),
                      "probeF1": (_NULL_RATIO, False), "fusedF1": (_NULL_RATIO, False), "positives": (COUNT, False), "negatives": (COUNT, False),
                      "reason": (SHORT_NOTE, False), "fingerprint": (SAFE_ID, False)})
PROBE_CARD_SCHEMA = ("obj", {
    "modelId": (SAFE_ID, True),
    "version": (("str", re.compile(r"[A-Za-z0-9._:-]{1,32}")), True),
    "labels": (("list", LABEL, len(PROBE_LABELS)), True),
    "probes": (("map", LABEL, ("obj", {"layer": (LAYER, True), "C": (("num", 1e-9, 1e9), False), "val": (_VAL, False)}),
                len(PROBE_LABELS)), True),
    "skipped": (("map", LABEL, SHORT_NOTE, len(PROBE_LABELS)), False),
    "sentinel": (("obj", {"model": (("str", re.compile(r"[A-Za-z0-9._/-]{1,128}")), True),
                          "revision": (("str", re.compile(r"[A-Za-z0-9._-]{1,64}")), True),
                          "dtype": (("enum", ("float32", "float16", "bfloat16")), True)}), True),
    "candidateLayers": (("list", LAYER, 64), False),
    "attentionLayers": (("list", LAYER, 256), False),
    "hiddenSize": (("int", 1, 65536), False),
    "datasetId": (("nullable", SAFE_TEXT), False),
    "trainedAt": (("nullable", SAFE_TEXT), False),
    "trainCount": (COUNT, False),
    "valCount": (COUNT, False),
    "extractSeconds": (("num", 0, 1e7), False),
    "device": (("enum", ("cpu", "mps", "cuda")), False),
    "earlyExit": (_EARLY_EXIT, False),
    "evidenceGate": (("map", LABEL, _EVIDENCE_GATE, len(PROBE_LABELS)), False),
    "attentionCalibration": (_ATT_CAL, False),
    "attentionScore": (_ATT_SCORE, False),
})


def _check(value, spec, where):
    kind = spec[0]
    bad = lambda what: InvalidActivePointer(f"{where}: {what}")
    if kind == "nullable":
        if value is not None:
            _check(value, spec[1], where)
    elif kind == "str":
        if not isinstance(value, str) or not spec[1].fullmatch(value):
            raise bad(f"must be a string matching {spec[1].pattern}, got {_show(value)}")
    elif kind in ("int", "num"):
        is_num = isinstance(value, int) if kind == "int" else isinstance(value, (int, float))
        if isinstance(value, bool) or not is_num or not math.isfinite(value) or not spec[1] <= value <= spec[2]:
            raise bad(f"must be a finite {kind} in [{spec[1]}, {spec[2]}], got {_show(value)}")
    elif kind == "bool":
        if not isinstance(value, bool):
            raise bad(f"must be a boolean, got {_show(value)}")
    elif kind == "enum":
        if not isinstance(value, str) or value not in spec[1]:
            raise bad(f"must be one of {list(spec[1])}, got {_show(value)}")
    elif kind == "list":
        if not isinstance(value, list) or len(value) > spec[2]:
            raise bad(f"must be a list of at most {spec[2]} items")
        for i, item in enumerate(value):
            _check(item, spec[1], f"{where}[{i}]")
        if len({json.dumps(v) for v in value}) != len(value):
            raise bad("has duplicate items")
    elif kind == "map":
        if not isinstance(value, dict) or len(value) > spec[3]:
            raise bad(f"must be an object of at most {spec[3]} entries")
        for k, v in value.items():
            _check(k, spec[1], f"{where} key")
            _check(v, spec[2], f"{where}.{k}")
    elif kind == "obj":
        if not isinstance(value, dict):
            raise bad(f"must be an object, got {type(value).__name__}")
        unknown = [k for k in value if k not in spec[1]]
        if unknown:
            raise bad(f"unknown key {_show(unknown[0])}")
        for key, (sub, required) in spec[1].items():
            if key in value:
                _check(value[key], sub, f"{where}.{key}")
            elif required:
                raise bad(f"missing {key}")
    elif kind == "scalars":       # a small flat object of finite numbers, booleans, short strings or lists of them
        if not isinstance(value, dict) or len(value) > spec[1]:
            raise bad(f"must be an object of at most {spec[1]} entries")
        for k, v in value.items():
            _check(k, ("str", re.compile(r"[A-Za-z0-9_]{1,64}")), f"{where} key")
            for item in (v if isinstance(v, list) and len(v) <= 16 else [v]):
                if not (item is None or isinstance(item, bool) or (isinstance(item, (int, float)) and math.isfinite(item))
                        or (isinstance(item, str) and len(item) <= 64)):
                    raise bad(f"{k} must be a finite number, boolean or short string")
    else:  # pragma: no cover - schema programming error
        raise AssertionError(kind)


def validate_probe_pointer(pointer):
    _check(pointer, PROBE_POINTER_SCHEMA, "probes ACTIVE.json")


def validate_probe_card(card):
    _check(card, PROBE_CARD_SCHEMA, "probe model card")
    if set(card["labels"]) != set(card["probes"]) or not card["probes"]:
        raise InvalidActivePointer("probe model card: labels must name exactly the trained probes (at least one)")


# --- tensors --------------------------------------------------------------------------------------------------------
def _probe_tensors(model_dir, card, *, hidden_size=None, num_layers=None):
    """Loads probes.safetensors (no pickle) and checks it against a schema-valid card: every probe has all four tensors
    with the right shapes, finite values and a positive scale, at a layer within the sentinel. Returns
    {label: {layer, weight, bias, mean, scale}} (float32); raises InvalidActivePointer on any mismatch."""
    hidden_size = hidden_size if hidden_size is not None else card.get("hiddenSize")
    try:
        tensors = load_file(str(Path(model_dir) / PROBES_FILE))
    except Exception as e:  # noqa: BLE001 - SafetensorError, missing file: an unusable bundle either way
        raise InvalidActivePointer(f"probe bundle {card['modelId']}: unreadable {PROBES_FILE}: {str(e)[:120]}") from e
    out = {}
    for label, spec in card["probes"].items():
        layer = spec["layer"]
        if num_layers is not None and layer >= num_layers:
            raise InvalidActivePointer(f"probe {label}: layer {layer} is outside the sentinel's {num_layers}-layer stack")
        entry = {"layer": layer}
        for part in PROBE_TENSORS:
            key = f"{label}.{part}"
            if key not in tensors:
                raise InvalidActivePointer(f"probe bundle {card['modelId']} is missing tensor {key}")
            t = tensors[key].float()
            want = (1,) if part == "bias" else (hidden_size,) if hidden_size is not None else None
            if t.dim() != 1 or (want is not None and tuple(t.shape) != want):
                raise InvalidActivePointer(f"tensor {key} has shape {list(t.shape)[:4]}, "
                                           f"expected {list(want) if want else '[hidden]'}")
            if not torch.isfinite(t).all():
                raise InvalidActivePointer(f"tensor {key} has non-finite values")
            entry[part] = t
        if entry["mean"].shape != entry["weight"].shape or entry["scale"].shape != entry["weight"].shape:
            raise InvalidActivePointer(f"probe {label}: weight, mean and scale differ in length")
        if not (entry["scale"] > 0).all():
            raise InvalidActivePointer(f"tensor {label}.scale must be positive")
        out[label] = entry
    return out


def read_active_probes(models_root, *, subdir=PROBES_SUBDIR, sentinel_model=SENTINEL_MODEL, sentinel_revision=SENTINEL_REVISION,
                       sentinel_dtype=SENTINEL_DTYPE, num_layers=None, hidden_size=None):
    """The active probe bundle's card + dir, or None. Raises InvalidActivePointer for a bundle that cannot be served:
    a pointer or card outside the schema, trained on another sentinel or in another dtype (its directions mean nothing
    in this residual stream), or tensors that do not match the card (rulings Q4/Q10). num_layers/hidden_size are the
    serving sentinel's geometry. Any other failure reading the files is reported as InvalidActivePointer too."""
    try:
        active = read_active(models_root, subdir, validate_pointer=validate_probe_pointer,
                             validate_card=validate_probe_card)
    except InvalidActivePointer:
        raise
    except Exception as e:  # noqa: BLE001 - OSError, JSON errors: still a bad pointer, never a crash
        raise InvalidActivePointer(f"probes ACTIVE.json unreadable: {bounded_reason(e)}") from e
    if active is None:
        return None
    s = active["sentinel"]
    if s["model"] != sentinel_model or s["revision"] != sentinel_revision:
        raise InvalidActivePointer(f"probe bundle {active['modelId']} was trained on {s['model']}@{s['revision']}, "
                                   f"this lab serves {sentinel_model}@{sentinel_revision}")
    if s["dtype"] != sentinel_dtype:
        raise InvalidActivePointer(f"probe bundle {active['modelId']} was extracted in dtype {s['dtype']!r}, "
                                   f"this lab runs the sentinel in {sentinel_dtype}")
    card_hidden = active.get("hiddenSize")
    if card_hidden is not None and hidden_size is not None and card_hidden != hidden_size:
        raise InvalidActivePointer(f"probe bundle {active['modelId']} has hiddenSize {card_hidden}, the sentinel {hidden_size}")
    _probe_tensors(active["dir"], active, hidden_size=hidden_size, num_layers=num_layers)
    return active


def positive_only(flags):
    """The white-box allowlist grants only the certain-violation exit: a card's negative direction is never passed on."""
    return {l: {"positive": bool(d.get("positive")), "negative": False} for l, d in flags.items()}


class ProbeBundle:
    def __init__(self, model_dir, card, *, hidden_size=None, num_layers=None):
        """Re-validates the tensors against the same card and sentinel geometry the reload checked, so a file rewritten
        after the reload can never be served under the snapshotted card."""
        self.card = card
        self.probes = _probe_tensors(model_dir, card, hidden_size=hidden_size, num_layers=num_layers)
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


_monotonic = time.monotonic        # module-level so tests can drive the slot-wait clock


def _slot_wait(deadline):
    """Seconds left of a request's ONE slot-wait budget (controller ruling F7): probes then sentinel together wait at
    most SENTINEL_SLOT_WAIT_SECONDS, under the Node whitebox timeout (10 s)."""
    return max(0.0, deadline - _monotonic())


def _capture(sentinel, text, **kw):
    """sentinel.capture, with the added-token refusal typed as AddedTokenInData (422), not a model fault."""
    try:
        return sentinel.capture(text, **kw)
    except RuntimeError as e:
        if str(e).startswith(ADDED_TOKEN_REFUSAL):
            raise AddedTokenInData(str(e)) from e
        raise


def attention_score(card, attention, scored):
    """The gated attention score (plan c2b, ruling 16): only when the card's golden gate allowed it, the label was scored
    and a ratio exists. p = sigmoid(a * (1 - ratio) + b)."""
    gate = card.get("attentionScore") or {}
    ratio = (attention or {}).get("ratio")
    if gate.get("allowed") is not True or ratio is None or gate.get("label") not in scored:
        return None
    x = gate["a"] * (1.0 - ratio) + gate["b"]
    # overflow-safe sigmoid: never exponentiate a large positive argument
    p = 1.0 / (1.0 + math.exp(-x)) if x >= 0 else math.exp(x) / (1.0 + math.exp(x))
    return {"label": gate["label"], "probability": round(p, 6), "fingerprint": gate.get("fingerprint")}


def attention_gate_fingerprint(card):
    """Per-card (request-independent) fingerprint of an allowed attention gate, else None: the layer's cache-tag part."""
    gate = card.get("attentionScore") or {}
    return gate.get("fingerprint") if gate.get("allowed") is True else None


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
        self.sae = None
        self.active = None
        self.native_active = {k: None for k in NATIVE_PROBE_KEYS}
        self.native_errors = {}
        self.error = None           # bounded reason the last reload refused the pointer or could not run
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

    def _reload_native(self):
        """Native-mode probe pointers, validated like the sentinel's (schema, the catalogue model's id/revision/dtype,
        tensors). Never raises: a bad pointer disables that model's native probes and is reported in /health
        nativeProbesErrors; the sentinel bundle is unaffected."""
        active, errors = {}, {}
        for key in NATIVE_PROBE_KEYS:
            spec = model_spec(key)
            try:
                active[key] = read_active_probes(self.models_root, subdir=spec["probesSubdir"], sentinel_model=spec["model"],
                                                 sentinel_revision=spec["revision"], sentinel_dtype=spec["dtype"])
            except POINTER_ERRORS as e:
                active[key] = None
                errors[key] = bounded_reason(e)
        self.native_active, self.native_errors = active, errors

    def reload(self):
        """Re-reads models/probes/ACTIVE.json. An invalid pointer or bundle raises InvalidActivePointer before anything
        changes (the previous bundle keeps serving); an unresolvable sentinel raises RuntimeError. Either way the
        bounded reason is kept in self.error for /health."""
        with self._lock:
            self._reload_native()
            try:
                active, geometry = None, None
                if (Path(self.models_root) / PROBES_SUBDIR / ACTIVE_FILE).is_file():
                    try:
                        geometry = self._geometry()
                    except RuntimeError as e:
                        self._fault = str(e)
                        raise
                    active = read_active_probes(self.models_root, sentinel_model=self.sentinel_model,
                                                sentinel_revision=self.sentinel_revision, sentinel_dtype=self.dtype,
                                                num_layers=geometry[0], hidden_size=geometry[1])
            except Exception as e:  # noqa: BLE001 - record and re-raise (409 or 503 at the route)
                self.error = bounded_reason(e)
                raise
            self._fault = None
            self.error = None
            if active:
                model_dir, (num_layers, hidden_size) = active["dir"], geometry
                self.manager.register(self.PROBES_SLOT, "probe",
                                      loader=lambda: _as_load_fault("probe bundle", lambda: ProbeBundle(
                                          model_dir, active, hidden_size=hidden_size, num_layers=num_layers)),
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
                log.warning("[safety-lab] probes disabled: %s", bounded_reason(e))

    def _slot_gone(self, e):
        """manager.use raises KeyError(slot) when a concurrent reload swapped or removed the probes slot."""
        if e.args != (self.PROBES_SLOT,):
            raise RuntimeError(f"white-box lookup failed: {e!r}"[:300]) from e

    def attach_sae(self, sae):
        """The SaeService whose features join every score (evidence only; plan c2b)."""
        self.sae = sae

    def _sae_layer(self):
        return self.sae.layer if self.sae is not None and self.sae.active else None

    def _sae(self, cap, layer, *, deadline, per_token=False):
        """(top features, per-token features, SAE modelId); any SAE failure -> empty (a score never fails on it)."""
        if layer is None or layer not in cap.token_states:
            return [], [], None
        try:
            b = self.sae.bundle(_slot_wait(deadline))
            states = cap.token_states[layer]
            return b.top_features(states), (b.token_features(states) if per_token else []), b.card["modelId"]
        except Exception as e:  # noqa: BLE001 - evidence only
            log.warning("[safety-lab] SAE features skipped: %s", bounded_reason(e))
            return [], [], None

    def score(self, text, labels=None):
        """Probe scores + attention split for one text. Scores, modelId and the early-exit allowlist come from ONE
        bundle instance (its own card). Lock order is always probes, then sentinel."""
        self._retry_faulted_reload()
        deadline = _monotonic() + SENTINEL_SLOT_WAIT_SECONDS
        sae_layer = self._sae_layer()
        for _ in range(3):
            if self.active is None:
                raise NoActiveProbes()
            try:
                with self.manager.use(self.PROBES_SLOT, timeout=_slot_wait(deadline)) as bundle:
                    wanted = list(bundle.labels) if labels is None else list(dict.fromkeys(labels))
                    scored = [l for l in wanted if l in bundle.probes]
                    with self.manager.use(self.SENTINEL_SLOT, timeout=_slot_wait(deadline)) as sentinel:
                        cap = _capture(sentinel, text, layers=bundle.layers_for(scored),
                                       token_layers=[sae_layer] if sae_layer is not None else [])
                    started = time.perf_counter()
                    scores = bundle.score(cap.pooled, scored)
                    probe_ms = (time.perf_counter() - started) * 1000
                    card = bundle.card
            except KeyError as e:
                self._slot_gone(e)
                continue
            sae_features, _, sae_model = self._sae(cap, sae_layer, deadline=deadline)
            return {"modelId": card["modelId"], "modelVersion": str(card["version"]), "scores": scores,
                    "unknownLabels": [l for l in wanted if l not in scores],
                    "layers": {l: card["probes"][l]["layer"] for l in scores},
                    "truncated": bool(cap.truncated), "attention": cap.attention,
                    "earlyExit": positive_only(early_exit_flags(card, scored)),
                    "earlyExitFingerprint": (card.get("earlyExit") or {}).get("fingerprint"),
                    "evidenceGate": card.get("evidenceGate") or {},
                    "attentionScore": attention_score(card, cap.attention, scored),
                    "attentionGateFingerprint": attention_gate_fingerprint(card),
                    "saeFeatures": sae_features, "saeModelId": sae_model,
                    "latency": {"forwardMs": round(cap.forward_ms, 2), "probeMs": round(probe_ms, 3)}}
        raise NoActiveProbes()

    def inspect(self, text):
        """Safety Lab visualisation: per data token (at most SENTINEL_MAX_DATA_TOKENS), the attention the last prompt
        token pays it and each probe's score on that token's residual vector; never the raw activations. Works
        without an active bundle (attention only)."""
        text = str(text)
        if len(text) > INSPECT_MAX_CHARS:
            raise ValueError(f"inspect text is limited to {INSPECT_MAX_CHARS} characters")
        self._retry_faulted_reload()
        deadline = _monotonic() + SENTINEL_SLOT_WAIT_SECONDS
        sae_layer = self._sae_layer()
        token_layers = [sae_layer] if sae_layer is not None else []
        for _ in range(2):          # one retry when a concurrent reload swaps the probes slot
            if self.active is None:
                break
            try:
                with self.manager.use(self.PROBES_SLOT, timeout=_slot_wait(deadline)) as bundle:
                    with self.manager.use(self.SENTINEL_SLOT, timeout=_slot_wait(deadline)) as sentinel:
                        cap = _capture(sentinel, text, layers=bundle.layers_for(bundle.labels), keep_tokens=True,
                                       token_layers=token_layers)
                    return self._inspection(cap, bundle.score(cap.pooled, bundle.labels),
                                            bundle.token_scores(cap.token_states, bundle.labels), bundle.card,
                                            sae_layer, deadline)
            except KeyError as e:
                self._slot_gone(e)
        with self.manager.use(self.SENTINEL_SLOT, timeout=_slot_wait(deadline)) as sentinel:
            cap = _capture(sentinel, text, layers=[], keep_tokens=True, token_layers=token_layers)
        return self._inspection(cap, {}, {}, None, sae_layer, deadline)

    def _inspection(self, cap, scores, token_scores, card, sae_layer=None, deadline=None):
        deadline = deadline if deadline is not None else _monotonic() + SENTINEL_SLOT_WAIT_SECONDS
        sae_features, per_token, sae_model = self._sae(cap, sae_layer, deadline=deadline, per_token=True)
        return {"modelId": card["modelId"] if card else None, "scores": scores, "attention": cap.attention,
                "truncated": bool(cap.truncated), "forwardMs": round(cap.forward_ms, 2),
                "saeFeatures": sae_features, "saeModelId": sae_model,
                "tokens": [{"text": t, "attention": a, "probes": {l: v[i] for l, v in token_scores.items()},
                            "sae": per_token[i] if i < len(per_token) else []}
                           for i, (t, a) in enumerate(zip(cap.tokens, cap.token_attention))]}

    def info(self):
        snap = {m["name"]: m for m in self.manager.snapshot()}
        sentinel = {"model": self.sentinel_model, "revision": self.sentinel_revision, "dtype": self.dtype,
                    "loaded": bool(snap.get(self.SENTINEL_SLOT, {}).get("loaded"))}
        a = self.active
        probes = None
        if a:
            summary = early_exit_summary({**a, "labels": list(a["probes"])})
            if summary:
                summary["allowed"] = positive_only(summary["allowed"])
            probes = {"modelId": a["modelId"], "version": str(a["version"]), "labels": list(a["probes"]),
                      "layers": {l: s["layer"] for l, s in a["probes"].items()}, "trainedAt": a.get("trainedAt"),
                      "datasetId": a.get("datasetId"), "loaded": bool(snap.get(self.PROBES_SLOT, {}).get("loaded")),
                      "earlyExit": summary,
                      "attentionScore": ({"allowed": a["attentionScore"]["allowed"], "fingerprint": a["attentionScore"].get("fingerprint")}
                                         if a.get("attentionScore") else None)}
        native = {k: None if a is None else {"modelId": a["modelId"], "version": str(a["version"]), "labels": list(a["probes"]),
                                             "layers": {l: s["layer"] for l, s in a["probes"].items()}}
                  for k, a in self.native_active.items()}
        return {"sentinel": sentinel, "probes": probes, "probesError": self.error,
                "nativeProbes": native, "nativeProbesErrors": dict(self.native_errors)}
