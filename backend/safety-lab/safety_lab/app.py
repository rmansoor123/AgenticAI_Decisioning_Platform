"""safety-lab — native FastAPI service (Apple MPS) serving the constitutional classifier and the NLI
cross-encoder (AI Trust & Safety b3; white-box methods arrive in phase c). Bind to 127.0.0.1 only.
Run (from backend/safety-lab):
  /opt/anaconda3/bin/python -m uvicorn --factory safety_lab.app:create_app --host 127.0.0.1 --port 8300
"""
import asyncio
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from pydantic import BaseModel, Field

from .config import IDLE_UNLOAD_SECONDS, MODELS_DIR, MPS_MEMORY_FRACTION
from .resources import (AdmissionRefused, ModelManager, admit, apply_mps_memory_fraction, available_memory_bytes,
                        mps_memory, pick_device, total_memory_bytes)

log = logging.getLogger("safety-lab")


async def sweep_forever(manager, interval):
    """Idle-unload loop. A failing sweep is logged and retried on the next tick; it never ends the loop."""
    while True:
        await asyncio.sleep(interval)
        try:
            for name in await asyncio.to_thread(manager.unload_idle):
                log.warning("[safety-lab] unloaded idle model %s", name)
        except Exception:  # noqa: BLE001 - the sweep must outlive any single failure
            log.exception("[safety-lab] idle-unload sweep failed; will retry")


class AdmissionCheckRequest(BaseModel):
    sizeBytes: int = Field(gt=0)


def create_app(*, models_root=MODELS_DIR, device=None, available_fn=available_memory_bytes, clock=time.monotonic,
               idle_seconds=IDLE_UNLOAD_SECONDS, mps_fraction=MPS_MEMORY_FRACTION, warm=True, background=True) -> FastAPI:
    device = device or pick_device()
    applied_fraction = apply_mps_memory_fraction(mps_fraction, device=device)
    manager = ModelManager(idle_seconds=idle_seconds, available_fn=available_fn, clock=clock)

    @asynccontextmanager
    async def lifespan(app):
        task = None
        if background:
            interval = max(5, min(60, int(idle_seconds) // 4))

            task = asyncio.create_task(sweep_forever(manager, interval))
        if warm:
            await asyncio.to_thread(app.state.warm)
        yield
        if task:
            task.cancel()

    app = FastAPI(title="safety-lab", version="1.0.0", lifespan=lifespan)
    app.state.manager = manager
    app.state.device = device
    app.state.warm = lambda: None
    app.state.extra_health = lambda: {}

    @app.get("/health")
    def health():
        return {"status": "ok", "service": "safety-lab", "version": "1.0.0", "device": device,
                "mpsMemoryFraction": applied_fraction, "idleUnloadSeconds": int(idle_seconds),
                "memory": {"availableBytes": int(available_fn()), "totalBytes": total_memory_bytes(),
                           "mps": mps_memory() if device == "mps" else None},
                "models": manager.snapshot(), **app.state.extra_health()}

    @app.post("/admission/check")
    def admission_check(req: AdmissionCheckRequest):
        """Dry run of the admission rule (spec §11.2 integration test); loads nothing."""
        try:
            return {"admitted": True, **admit("dry-run", req.sizeBytes, available_fn=available_fn)}
        except AdmissionRefused as e:
            return {"admitted": False, **e.as_dict()}

    return app
