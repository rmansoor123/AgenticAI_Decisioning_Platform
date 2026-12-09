"""Resource safety (spec §6.5): admission check before every load, idle unload (per slot), MPS memory-fraction cap,
and one large model at a time (phase c1)."""
import gc
import json
import math
import re
import struct
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import psutil
import torch

from .config import ADMISSION_HEADROOM_BYTES

WEIGHT_SUFFIXES = (".safetensors", ".bin")
MAX_SAFETENSORS_HEADER_BYTES = 100 * 1024 * 1024
DTYPE_BYTES = {"float32": 4, "float16": 2, "bfloat16": 2}


class AdmissionRefused(Exception):
    def __init__(self, name, required_bytes, available_bytes):
        super().__init__(f"admission refused for {name}: needs {required_bytes} bytes free "
                         f"(model + 4 GiB headroom), {available_bytes} available")
        self.name = name
        self.required_bytes = int(required_bytes)
        self.available_bytes = int(available_bytes)

    def as_dict(self):
        return {"error": "admission_refused", "model": self.name,
                "requiredBytes": self.required_bytes, "availableBytes": self.available_bytes}


class MalformedSafetensors(ValueError):
    """A .safetensors header that cannot be trusted for sizing (bad length, truncated, bad JSON or shapes)."""


class LargeModelBusy(Exception):
    """Spec §6.5 "one large model loaded at a time": another large model is loaded AND in use, so it cannot be evicted."""

    def __init__(self, name, loaded, message=None):
        super().__init__(message or f"cannot load {name}: large model {loaded} is loaded and in use (one large model at a time)")
        self.name = name
        self.loaded = loaded

    @classmethod
    def waiting(cls, name):
        """The slot itself is busy past the bounded wait (ModelManager.use timeout): no other large model is named."""
        return cls(name, None, f"model slot {name} is busy: another request held it past the wait bound")

    def as_dict(self):
        return {"error": "large_model_busy", "model": self.name, "loadedLarge": self.loaded}


def available_memory_bytes() -> int:
    return int(psutil.virtual_memory().available)


def total_memory_bytes() -> int:
    return int(psutil.virtual_memory().total)


def weights_size_bytes(model_dir) -> int:
    """Resident size estimate: the weight files (fp32 on disk = fp32 in memory). HF snapshot symlinks are followed."""
    root = Path(model_dir)
    files = [p for p in root.rglob("*") if p.suffix in WEIGHT_SUFFIXES and p.is_file()] if root.is_dir() else []
    if not files:
        raise FileNotFoundError(f"no weight files under {root}")
    return sum(p.stat().st_size for p in files)


def safetensors_shapes(model_dir) -> dict:
    """{tensor name: shape} from the safetensors headers (8-byte little-endian length + JSON); no tensor is read."""
    files = sorted(p for p in Path(model_dir).rglob("*.safetensors") if p.is_file()) if Path(model_dir).is_dir() else []
    if not files:
        raise FileNotFoundError(f"no .safetensors files under {model_dir}")
    shapes = {}
    for f in files:
        try:
            size = f.stat().st_size
            with open(f, "rb") as fh:
                head = fh.read(8)
                if len(head) != 8:
                    raise ValueError("file shorter than the 8-byte length prefix")
                (n,) = struct.unpack("<Q", head)
                if n > min(size - 8, MAX_SAFETENSORS_HEADER_BYTES):
                    raise ValueError(f"header length {n} exceeds the file ({size} bytes) or the {MAX_SAFETENSORS_HEADER_BYTES} cap")
                raw = fh.read(n)
                if len(raw) != n:
                    raise ValueError("truncated header")
            header = json.loads(raw)
            if not isinstance(header, dict):
                raise ValueError("header is not a JSON object")
            for k, t in header.items():
                if k == "__metadata__":
                    continue
                shape = t.get("shape") if isinstance(t, dict) else None
                if not isinstance(shape, list) or any(type(d) is not int or d < 0 for d in shape):
                    raise ValueError(f"tensor {k!r} has no valid shape")
                shapes[k] = shape
        except (ValueError, OSError, struct.error, OverflowError) as e:   # JSONDecodeError is a ValueError
            raise MalformedSafetensors(f"malformed safetensors header: {f.name}: {e}") from e
    return shapes


def safetensors_param_count(model_dir) -> int:
    """Parameter count from the safetensors headers; no tensor is read."""
    return sum(math.prod(s) for s in safetensors_shapes(model_dir).values())


_LAYER_TENSOR = re.compile(r"model\.layers\.(\d+)\.")


def streamed_weight_bytes(model_dir, dtype) -> int:
    """Weight bytes resident during a layer-streamed pass: the embedding table plus the largest decoder layer."""
    if dtype not in DTYPE_BYTES:
        raise ValueError(f"unknown dtype {dtype!r}; one of {sorted(DTYPE_BYTES)}")
    shapes = safetensors_shapes(model_dir)
    per_layer = {}
    for name, shape in shapes.items():
        m = _LAYER_TENSOR.match(name)
        if m:
            per_layer[int(m.group(1))] = per_layer.get(int(m.group(1)), 0) + math.prod(shape)
    if "model.embed_tokens.weight" not in shapes or not per_layer:
        raise MalformedSafetensors("not a decoder-only checkpoint: no model.embed_tokens.weight or no model.layers.*")
    return (math.prod(shapes["model.embed_tokens.weight"]) + max(per_layer.values())) * DTYPE_BYTES[dtype]


def resident_size_bytes(model_dir, dtype=None) -> int:
    """Resident size of a model loaded in `dtype`: parameter count x dtype bytes (an LLM stored in bf16 and loaded in
    fp16 is 2 bytes per parameter, whatever its files weigh). dtype None = loaded as stored: the weight files' size."""
    if dtype is None:
        return weights_size_bytes(model_dir)
    if dtype not in DTYPE_BYTES:
        raise ValueError(f"unknown dtype {dtype!r}; one of {sorted(DTYPE_BYTES)}")
    return safetensors_param_count(model_dir) * DTYPE_BYTES[dtype]


def admit(name, size_bytes, *, available_fn=available_memory_bytes, headroom=ADMISSION_HEADROOM_BYTES):
    required = int(size_bytes) + int(headroom)
    available = int(available_fn())
    if available < required:
        raise AdmissionRefused(name, required, available)
    return {"model": name, "requiredBytes": required, "availableBytes": available}


def pick_device(prefer="mps"):
    return "mps" if prefer == "mps" and torch.backends.mps.is_available() else "cpu"


def apply_mps_memory_fraction(fraction, *, device):
    if device != "mps":
        return None
    torch.mps.set_per_process_memory_fraction(float(fraction))
    return float(fraction)


def mps_memory():
    if not torch.backends.mps.is_available():
        return None
    return {"allocatedBytes": int(torch.mps.current_allocated_memory()),
            "driverAllocatedBytes": int(torch.mps.driver_allocated_memory())}


def _release_memory():
    gc.collect()
    if torch.backends.mps.is_available():
        torch.mps.empty_cache()


@dataclass
class _Slot:
    name: str
    kind: str
    loader: Callable[[], Any]
    size_fn: Callable[[], int]
    large: bool = False             # spec §6.5: at most one large slot is loaded at any time
    idle_seconds: int | None = None  # None = the manager default
    model: Any = None
    users: int = 0                  # active use() blocks (counts re-entrant use from the same thread too)
    size_bytes: int | None = None
    last_used: float | None = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    removed: bool = False       # set under `lock` by unregister: a use() holding a stale slot must not reload into it


class ModelManager:
    """Lazily loads registered models through the admission check; unloads models idle for their idle time (per slot,
    default idle_seconds). A model is used only inside `with manager.use(name) as model:` so an unload never races an
    inference. Large slots (LLMs): loading one first evicts any other loaded large slot that is not in use, and
    refuses (LargeModelBusy) when that slot is in use; eviction happens before admission, so admission sees the
    memory the evicted model released."""

    def __init__(self, *, idle_seconds, available_fn=available_memory_bytes, clock=time.monotonic):
        self.idle_seconds = int(idle_seconds)
        self.available_fn = available_fn
        self.clock = clock
        self._slots: dict[str, _Slot] = {}
        self._guard = threading.Lock()
        self._load_lock = threading.Lock()      # admit + load is one critical section, manager-wide

    def register(self, name, kind, loader, size_fn, *, large=False, idle_seconds=None):
        """Installs the slot, replacing any previous one in a single step (a concurrent use() never sees a gap)."""
        with self._guard:
            old = self._slots.get(name)
            self._slots[name] = _Slot(name=name, kind=kind, loader=loader, size_fn=size_fn, large=bool(large),
                                      idle_seconds=None if idle_seconds is None else int(idle_seconds))
        if old is not None:
            self._retire(old)

    def unregister(self, name):
        with self._guard:
            slot = self._slots.pop(name, None)
        if slot is not None:
            self._retire(slot)

    @staticmethod
    def _retire(slot):
        with slot.lock:
            slot.removed = True
            if slot.model is not None:
                slot.model = None
                _release_memory()

    @contextmanager
    def use(self, name, *, timeout=None):
        """timeout (seconds) bounds the wait for a slot another caller is using: past it, LargeModelBusy
        (503 large_model_busy); None waits forever (the c1 behaviour)."""
        with self._guard:
            slot = self._slots.get(name)
        if slot is None:
            raise KeyError(name)
        if not slot.lock.acquire(timeout=-1 if timeout is None else max(0.0, float(timeout))):
            raise LargeModelBusy.waiting(name)
        try:
            if slot.removed:            # unregistered after we fetched the slot
                raise KeyError(name)
            if slot.model is None:
                with self._load_lock:   # two cold loads must not both pass admission against the same free memory
                    size = int(slot.size_fn())      # sized first: a sizing failure must not cost a loaded model
                    if slot.large:
                        self._admit_large(slot, size)
                    else:
                        admit(name, size, available_fn=self.available_fn)
                    slot.model = slot.loader()
                    slot.size_bytes = size
            slot.last_used = self.clock()
            slot.users += 1
            try:
                yield slot.model
            finally:
                slot.users -= 1
                slot.last_used = self.clock()
        finally:
            slot.lock.release()

    def _admit_large(self, slot, size):
        """Called under _load_lock. Refuses (LargeModelBusy) if any other loaded large slot is in use; admits the load
        against the memory as it would be once the idle ones are evicted, and evicts only after admission passes."""
        with self._guard:
            others = [s for s in self._slots.values() if s is not slot and s.large and s.model is not None]
        held = []
        try:
            for other in others:
                if not other.lock.acquire(blocking=False):
                    raise LargeModelBusy(slot.name, other.name)
                held.append(other)
                if other.users:          # held re-entrantly by this very thread: still in use
                    raise LargeModelBusy(slot.name, other.name)
            freed = sum(o.size_bytes or 0 for o in held)
            admit(slot.name, size, available_fn=lambda: int(self.available_fn()) + freed)
            for other in held:
                other.model = None
        finally:
            for other in held:
                other.lock.release()
        if held:
            _release_memory()

    def unload(self, name):
        with self._guard:
            slot = self._slots.get(name)
        if slot is None:
            return False
        with slot.lock:
            if slot.model is None:
                return False
            slot.model = None
        _release_memory()
        return True

    def unload_idle(self):
        now = self.clock()
        unloaded = []
        with self._guard:
            slots = list(self._slots.values())
        for slot in slots:
            if not slot.lock.acquire(blocking=False):    # in use right now: not idle
                continue
            try:
                idle = self.idle_seconds if slot.idle_seconds is None else slot.idle_seconds
                if slot.model is not None and not slot.users and slot.last_used is not None and now - slot.last_used >= idle:
                    slot.model = None
                    unloaded.append(slot.name)
            finally:
                slot.lock.release()
        if unloaded:
            _release_memory()
        return unloaded

    def snapshot(self):
        now = self.clock()
        with self._guard:
            slots = list(self._slots.values())
        return [{"name": s.name, "kind": s.kind, "large": s.large, "loaded": s.model is not None, "sizeBytes": s.size_bytes,
                 "idleSeconds": None if s.last_used is None else round(now - s.last_used, 1),
                 "idleUnloadSeconds": self.idle_seconds if s.idle_seconds is None else s.idle_seconds}
                for s in slots]
