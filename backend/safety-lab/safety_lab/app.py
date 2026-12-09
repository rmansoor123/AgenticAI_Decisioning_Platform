"""safety-lab — native FastAPI service (Apple MPS) serving the constitutional classifier and the NLI
cross-encoder (AI Trust & Safety b3; white-box methods arrive in phase c). Loopback only: the launcher
(safety_lab/__main__.py, defaults 127.0.0.1:8300) refuses any non-loopback --host. Run (from backend/safety-lab):
  /opt/anaconda3/bin/python -m safety_lab
"""
import asyncio
import hmac
import json
import logging
import time
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from .classifier import ClassifierService, NoActiveClassifier
from .config import ADMIN_TOKEN, IDLE_UNLOAD_SECONDS, MODELS_DIR, MPS_MEMORY_FRACTION
from .nli import NliInputError, NliService, resolve_nli_dir
from .resources import (AdmissionRefused, ModelManager, admit, apply_mps_memory_fraction, available_memory_bytes,
                        mps_memory, pick_device, total_memory_bytes)

log = logging.getLogger("safety-lab")
POINTER_ERRORS = (ValueError, OSError, KeyError, json.JSONDecodeError)


async def sweep_forever(manager, interval):
    """Idle-unload loop. A failing sweep is logged and retried on the next tick; it never ends the loop."""
    while True:
        await asyncio.sleep(interval)
        try:
            for name in await asyncio.to_thread(manager.unload_idle):
                log.info("[safety-lab] unloaded idle model %s", name)
        except Exception:  # noqa: BLE001 - the sweep must outlive any single failure
            log.exception("[safety-lab] idle-unload sweep failed; will retry")


class AdmissionCheckRequest(BaseModel):
    sizeBytes: int = Field(gt=0)


class ClassifyRequest(BaseModel):
    text: str = Field(min_length=1, max_length=20000)
    labels: list[Annotated[str, Field(max_length=200)]] | None = Field(default=None, max_length=64)


class NliPair(BaseModel):
    premise: str = Field(min_length=1, max_length=20000)
    hypothesis: str = Field(min_length=1, max_length=2000)


class NliBatch(BaseModel):
    pairs: list[NliPair] = Field(min_length=1, max_length=32)


def create_app(*, models_root=MODELS_DIR, device=None, available_fn=available_memory_bytes, clock=time.monotonic,
               idle_seconds=IDLE_UNLOAD_SECONDS, mps_fraction=MPS_MEMORY_FRACTION, admin_token=ADMIN_TOKEN,
               nli_dir_fn=resolve_nli_dir, warm=True, background=True) -> FastAPI:
    if not admin_token:
        log.warning("[safety-lab] SAFETY_ADMIN_TOKEN is not set: POST /classifier/reload is open to any local caller; "
                    "set it in the repo-root .env")
    device = device or pick_device()
    applied_fraction = apply_mps_memory_fraction(mps_fraction, device=device)
    manager = ModelManager(idle_seconds=idle_seconds, available_fn=available_fn, clock=clock)
    classifier = ClassifierService(manager, models_root, device)
    try:
        classifier.reload()
    except POINTER_ERRORS as e:
        log.warning("[safety-lab] ACTIVE.json ignored: %s", e)
    nli = NliService(manager, device, dir_fn=nli_dir_fn)

    def warm_models():
        for slot in ([ClassifierService.SLOT] if classifier.active else []) + [NliService.SLOT]:
            try:
                with manager.use(slot):
                    pass
            except Exception as e:  # noqa: BLE001 - warm-up is best effort; the next request retries the load
                log.warning("[safety-lab] warm-up of %s failed: %s", slot, e)

    @asynccontextmanager
    async def lifespan(app):
        task = None
        if background:
            interval = max(5, min(60, int(idle_seconds) // 4))

            task = asyncio.create_task(sweep_forever(manager, interval))
        if warm:
            await asyncio.to_thread(warm_models)
        yield
        if task:
            task.cancel()

    app = FastAPI(title="safety-lab", version="1.0.0", lifespan=lifespan)
    app.state.manager = manager
    app.state.device = device
    app.state.classifier = classifier

    def invalid_input(e):
        return HTTPException(status_code=422, detail={"error": "invalid_input", "message": str(e)[:200]})

    def unavailable(e):
        if isinstance(e, AdmissionRefused):
            return HTTPException(status_code=503, detail=e.as_dict())
        log.warning("[safety-lab] model unavailable: %s", e)
        return HTTPException(status_code=503, detail={"error": "model_unavailable", "message": str(e)[:200]})

    @app.get("/health")
    def health():
        return {"status": "ok", "service": "safety-lab", "version": "1.0.0", "device": device,
                "mpsMemoryFraction": applied_fraction, "idleUnloadSeconds": int(idle_seconds),
                "memory": {"availableBytes": int(available_fn()), "totalBytes": total_memory_bytes(),
                           "mps": mps_memory() if device == "mps" else None},
                "models": manager.snapshot(), "classifier": classifier.info(), "nli": nli.info()}

    @app.post("/admission/check")
    def admission_check(req: AdmissionCheckRequest):
        """Dry run of the admission rule (spec §11.2 integration test); loads nothing."""
        try:
            return {"admitted": True, **admit("dry-run", req.sizeBytes, available_fn=available_fn)}
        except AdmissionRefused as e:
            return {"admitted": False, **e.as_dict()}

    @app.post("/classify")
    def classify(req: ClassifyRequest):
        try:
            return classifier.classify(req.text, req.labels)
        except NoActiveClassifier:
            raise HTTPException(status_code=503, detail={"error": "no_model"})
        except Exception as e:  # noqa: BLE001 - admission refusal or a load failure: the caller records degraded
            raise unavailable(e)

    @app.post("/nli/classify")
    def nli_classify(req: NliPair):
        try:
            return nli.classify([(req.premise, req.hypothesis)])[0]
        except NliInputError as e:
            raise invalid_input(e)
        except Exception as e:  # noqa: BLE001
            raise unavailable(e)

    @app.post("/nli/classify/batch")
    def nli_classify_batch(req: NliBatch):
        try:
            return {"results": nli.classify([(p.premise, p.hypothesis) for p in req.pairs])}
        except NliInputError as e:
            raise invalid_input(e)
        except Exception as e:  # noqa: BLE001
            raise unavailable(e)

    @app.post("/classifier/reload")
    def reload_classifier(x_safety_admin_token: str | None = Header(default=None)):
        if admin_token and not hmac.compare_digest((x_safety_admin_token or "").encode("utf-8"), admin_token.encode("utf-8")):
            raise HTTPException(status_code=401, detail={"error": "admin_token_required"})
        try:
            info = classifier.reload()
        except POINTER_ERRORS as e:
            raise HTTPException(status_code=409, detail={"error": "invalid_active_pointer", "message": str(e)[:200]})
        if info:
            try:
                with manager.use(ClassifierService.SLOT):
                    pass
            except Exception as e:  # noqa: BLE001
                raise unavailable(e)
        return {"classifier": classifier.info()}

    return app
