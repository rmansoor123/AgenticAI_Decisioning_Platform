"""Resource safety (spec §6.5): admission check before every load, idle unload (per slot), MPS memory-fraction cap,
and one large model at a time (phase c1)."""
import gc
import json
import math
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


class LargeModelBusy(Exception):
    """Spec §6.5 "one large model loaded at a time": another large model is loaded AND in use, so it cannot be evicted."""

    def __init__(self, name, loaded):
        super().__init__(f"cannot load {name}: large model {loaded} is loaded and in use (one large model at a time)")
        self.name = name
        self.loaded = loaded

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


def safetensors_param_count(model_dir) -> int:
    """Parameter count from the safetensors headers (8-byte little-endian length + JSON); no tensor is read."""
    files = sorted(p for p in Path(model_dir).rglob("*.safetensors") if p.is_file()) if Path(model_dir).is_dir() else []
    if not files:
        raise FileNotFoundError(f"no .safetensors files under {model_dir}")
    total = 0
    for f in files:
        with open(f, "rb") as fh:
            (n,) = struct.unpack("<Q", fh.read(8))
            header = json.loads(fh.read(n))
        total += sum(math.prod(t["shape"]) for k, t in header.items() if k != "__metadata__")
    return total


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
    def use(self, name):
        with self._guard:
            slot = self._slots.get(name)
        if slot is None:
            raise KeyError(name)
        with slot.lock:
            if slot.removed:            # unregistered after we fetched the slot
                raise KeyError(name)
            if slot.model is None:
                with self._load_lock:   # two cold loads must not both pass admission against the same free memory
                    if slot.large:
                        self._evict_other_large(slot)
                    size = int(slot.size_fn())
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

    def _evict_other_large(self, slot):
        """Called under _load_lock. Unloads every other loaded large slot; one held by another use() is busy."""
        with self._guard:
            others = [s for s in self._slots.values() if s is not slot and s.large and s.model is not None]
        for other in others:
            if not other.lock.acquire(blocking=False):
                raise LargeModelBusy(slot.name, other.name)
            try:
                if other.users:          # held re-entrantly by this very thread: still in use
                    raise LargeModelBusy(slot.name, other.name)
                other.model = None
            finally:
                other.lock.release()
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
                if slot.model is not None and slot.last_used is not None and now - slot.last_used >= idle:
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
