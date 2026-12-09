"""Resource safety (spec §6.5): admission check before every load, idle unload, MPS memory-fraction cap."""
import gc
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
    model: Any = None
    size_bytes: int | None = None
    last_used: float | None = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    removed: bool = False       # set under `lock` by unregister: a use() holding a stale slot must not reload into it


class ModelManager:
    """Lazily loads registered models through the admission check; unloads models idle for idle_seconds.
    A model is used only inside `with manager.use(name) as model:` so an unload never races an inference."""

    def __init__(self, *, idle_seconds, available_fn=available_memory_bytes, clock=time.monotonic):
        self.idle_seconds = int(idle_seconds)
        self.available_fn = available_fn
        self.clock = clock
        self._slots: dict[str, _Slot] = {}
        self._guard = threading.Lock()
        self._load_lock = threading.Lock()      # admit + load is one critical section, manager-wide

    def register(self, name, kind, loader, size_fn):
        """Installs the slot, replacing any previous one in a single step (a concurrent use() never sees a gap)."""
        with self._guard:
            old = self._slots.get(name)
            self._slots[name] = _Slot(name=name, kind=kind, loader=loader, size_fn=size_fn)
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
                    size = int(slot.size_fn())
                    admit(name, size, available_fn=self.available_fn)
                    slot.model = slot.loader()
                    slot.size_bytes = size
            slot.last_used = self.clock()
            yield slot.model
            slot.last_used = self.clock()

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
                if slot.model is not None and slot.last_used is not None and now - slot.last_used >= self.idle_seconds:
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
        return [{"name": s.name, "kind": s.kind, "loaded": s.model is not None, "sizeBytes": s.size_bytes,
                 "idleSeconds": None if s.last_used is None else round(now - s.last_used, 1)}
                for s in slots]
