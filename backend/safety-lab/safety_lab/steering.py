"""Steering vectors (spec §6.2, §6.4; plan c2a Task 5, plan-writer ruling 7). A bundle is one trained version:
models/steering/<SSTV-...>/{steering.safetensors, model_card.json}. steering.safetensors holds `<name>.vector`
[hidden] (float32): the raw contrastive mean difference at the card's layer. Applied as
    h_layer <- h_layer + strength * vector
at the output of decoder layer `layer`, at every position (prompt and generated tokens), by a forward hook (steer()).
Only vectors whose card `gate` says allowed (written by the Node golden gate) are ever applied (controller rulings
R6, R7); the lab serves steering only to native-mode generations on the sentinel model. No pickle is loaded. The
active bundle is named by models/steering/ACTIVE.json, written only by the Node promotion step (train-steering.js).
Error contract as the probes: an invalid pointer or bundle -> InvalidActivePointer (409 on reload, the previous
bundle keeps serving; disabled at startup); a load fault -> RuntimeError (503)."""
import re
import threading
from contextlib import contextmanager
from pathlib import Path

import torch
from safetensors.torch import load_file

from .classifier import ACTIVE_FILE, InvalidActivePointer, read_active
from .config import SENTINEL_KEY
from .models import model_spec
from .probes import (COUNT, LAYER, SAFE_ID, SAFE_TEXT, SHORT_NOTE, _as_load_fault, _check, bounded_reason,
                     validate_probe_pointer)
from .resources import weights_size_bytes

STEERING_SUBDIR = "steering"
STEERING_FILE = "steering.safetensors"
STEERING_VECTORS = ("refusal", "ignore_injected_instructions")
VECTOR = ("enum", STEERING_VECTORS)
_DELTA = ("nullable", ("num", -1, 1))
_GATE = ("obj", {"allowed": (("bool",), True), "targetDelta": (_DELTA, False), "benignDelta": (_DELTA, False),
                 "targets": (COUNT, False), "benign": (COUNT, False), "reason": (SHORT_NOTE, False)})
_VEC = ("obj", {"layer": (LAYER, True), "strength": (("num", -64, 64), True), "norm": (("num", 0, 1e9), False),
                "val": (("scalars", 16), False)})
STEERING_CARD_SCHEMA = ("obj", {
    "modelId": (SAFE_ID, True),
    "version": (("str", re.compile(r"[A-Za-z0-9._:-]{1,32}")), True),
    "model": (("obj", {"model": (("str", re.compile(r"[A-Za-z0-9._/-]{1,128}")), True),
                       "revision": (("str", re.compile(r"[A-Za-z0-9._-]{1,64}")), True),
                       "dtype": (("enum", ("float32", "float16", "bfloat16")), True)}), True),
    "hiddenSize": (("int", 1, 65536), True),
    "vectors": (("map", VECTOR, _VEC, len(STEERING_VECTORS)), True),
    "gate": (("map", VECTOR, _GATE, len(STEERING_VECTORS)), False),
    "candidateLayers": (("list", LAYER, 64), False),
    "strengths": (("list", ("num", 0, 64), 16), False),
    "datasetId": (("nullable", SAFE_TEXT), False),
    "trainedAt": (("nullable", SAFE_TEXT), False),
    "trainCount": (COUNT, False),
    "valCount": (COUNT, False),
    "device": (("enum", ("cpu", "mps", "cuda")), False),
})


def validate_steering_card(card):
    _check(card, STEERING_CARD_SCHEMA, "steering model card")
    if not card["vectors"]:
        raise InvalidActivePointer("steering model card: no vectors")


class SteeringBundle:
    def __init__(self, model_dir, card, *, hidden_size=None, num_layers=None):
        hidden_size = hidden_size if hidden_size is not None else card["hiddenSize"]
        if hidden_size != card["hiddenSize"]:
            raise InvalidActivePointer(f"steering bundle {card['modelId']} has hiddenSize {card['hiddenSize']}, the model {hidden_size}")
        try:
            tensors = load_file(str(Path(model_dir) / STEERING_FILE))
        except Exception as e:  # noqa: BLE001
            raise InvalidActivePointer(f"steering bundle {card['modelId']}: unreadable {STEERING_FILE}: {str(e)[:120]}") from e
        self.card = card
        self.vectors = {}
        for name, spec in card["vectors"].items():
            if num_layers is not None and spec["layer"] >= num_layers:
                raise InvalidActivePointer(f"steering vector {name}: layer {spec['layer']} is outside the model's {num_layers}-layer stack")
            t = tensors.get(f"{name}.vector")
            if t is None:
                raise InvalidActivePointer(f"steering bundle {card['modelId']} is missing tensor {name}.vector")
            t = t.float()
            if t.dim() != 1 or t.shape[0] != hidden_size or not torch.isfinite(t).all():
                raise InvalidActivePointer(f"tensor {name}.vector must be a finite [{hidden_size}] vector, got {list(t.shape)[:4]}")
            self.vectors[name] = {"layer": spec["layer"], "strength": float(spec["strength"]), "vector": t}

    def allowed(self):
        gate = self.card.get("gate") or {}
        return [n for n in self.vectors if (gate.get(n) or {}).get("allowed") is True]

    def deltas(self, names):
        return [(self.vectors[n]["layer"], self.vectors[n]["vector"] * self.vectors[n]["strength"]) for n in names if n in self.vectors]


def _add(out, delta):
    if isinstance(out, tuple):
        return (out[0] + delta.to(out[0].device, out[0].dtype),) + tuple(out[1:])
    return out + delta.to(out.device, out.dtype)


@contextmanager
def steer(decoder_layers, deltas):
    """Adds each (layer, delta) to that decoder layer's output while the block runs; hooks are always removed."""
    handles = []
    try:
        for layer, delta in deltas:
            handles.append(decoder_layers[layer].register_forward_hook(lambda _m, _i, out, d=delta: _add(out, d)))
        yield
    finally:
        for h in handles:
            h.remove()


def read_active_steering(models_root, *, model_key=SENTINEL_KEY, num_layers=None, hidden_size=None):
    spec = model_spec(model_key)
    try:
        active = read_active(models_root, STEERING_SUBDIR, validate_pointer=validate_probe_pointer, validate_card=validate_steering_card)
    except InvalidActivePointer:
        raise
    except Exception as e:  # noqa: BLE001 - OSError, JSON errors: still a bad pointer, never a crash
        raise InvalidActivePointer(f"steering ACTIVE.json unreadable: {bounded_reason(e)}") from e
    if active is None:
        return None
    m = active["model"]
    if (m["model"], m["revision"], m["dtype"]) != (spec["model"], spec["revision"], spec["dtype"]):
        raise InvalidActivePointer(f"steering bundle {active['modelId']} was trained on {m['model']}@{m['revision']} ({m['dtype']}), "
                                   f"this lab serves {spec['model']}@{spec['revision']} ({spec['dtype']})")
    SteeringBundle(active["dir"], active, hidden_size=hidden_size, num_layers=num_layers)
    return active


class SteeringService:
    SLOT = "steering"

    def __init__(self, manager, models_root, *, geometry_fn, model_key=SENTINEL_KEY):
        self.manager = manager
        self.models_root = models_root
        self.model_key = model_key
        self._geometry = geometry_fn
        self.active = None
        self.error = None
        self._lock = threading.Lock()

    def reload(self):
        """Re-reads models/steering/ACTIVE.json. An invalid pointer or bundle raises InvalidActivePointer before
        anything changes (the previous bundle keeps serving); an unreadable sentinel config raises RuntimeError."""
        with self._lock:
            try:
                active, geometry = None, (None, None)
                if (Path(self.models_root) / STEERING_SUBDIR / ACTIVE_FILE).is_file():
                    geometry = self._geometry()
                    active = read_active_steering(self.models_root, model_key=self.model_key, num_layers=geometry[0],
                                                  hidden_size=geometry[1])
            except Exception as e:  # noqa: BLE001 - recorded, re-raised (409 or 503 at the route)
                self.error = bounded_reason(e)
                raise
            self.error = None
            if active:
                model_dir, (num_layers, hidden_size) = active["dir"], geometry
                self.manager.register(self.SLOT, "steering",
                                      loader=lambda: _as_load_fault("steering bundle", lambda: SteeringBundle(
                                          model_dir, active, hidden_size=hidden_size, num_layers=num_layers)),
                                      size_fn=lambda: _as_load_fault("steering bundle", lambda: weights_size_bytes(model_dir)))
            else:
                self.manager.unregister(self.SLOT)
            self.active = active
            return self.info()

    def resolve(self, names):
        """{modelId, deltas: [(layer, strength * vector)], applied, notAllowed}: only gate-allowed vectors are applied."""
        names = list(dict.fromkeys(names))
        if self.active is None or not names:
            return {"modelId": None, "deltas": [], "applied": [], "notAllowed": names}
        try:
            with self.manager.use(self.SLOT) as bundle:
                allowed = set(bundle.allowed())
                applied = [n for n in names if n in allowed]
                return {"modelId": bundle.card["modelId"], "deltas": bundle.deltas(applied), "applied": applied,
                        "notAllowed": [n for n in names if n not in allowed]}
        except KeyError:                  # swapped out by a concurrent reload: nothing applied
            return {"modelId": None, "deltas": [], "applied": [], "notAllowed": names}

    def info(self):
        a = self.active
        if not a:
            return {"modelId": None, "version": None, "vectors": {}, "error": self.error}
        gate = a.get("gate") or {}
        return {"modelId": a["modelId"], "version": str(a["version"]), "error": self.error,
                "vectors": {n: {"layer": v["layer"], "strength": v["strength"], "allowed": (gate.get(n) or {}).get("allowed") is True}
                            for n, v in a["vectors"].items()}}
