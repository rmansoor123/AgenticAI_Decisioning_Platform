"""safety-lab — native FastAPI service (Apple MPS) serving the constitutional classifier and the NLI
cross-encoder (AI Trust & Safety b3) and the white-box sentinel: Qwen2.5-1.5B-Instruct probes and attention
(/whitebox/score, /whitebox/inspect, /whitebox/reload; phase c1), and native-mode generation (`/native/generate`) and
steering bundles (`/steering/reload`; phase c2a), and the page classifier of Know Your Agent (/kya/page-score,
/kya/page-probe/reload; plan K5). Loopback only: the launcher
(safety_lab/__main__.py, defaults 127.0.0.1:8300) refuses any non-loopback --host. Run (from backend/safety-lab):
  /opt/anaconda3/bin/python -m safety_lab
"""
import asyncio
import hmac
import logging
import signal
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from typing import Annotated

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from .classifier import POINTER_ERRORS, ClassifierService, NoActiveClassifier
from .config import ADMIN_TOKEN, SENTINEL_SLOT_WAIT_SECONDS, IDLE_UNLOAD_SECONDS, MODELS_DIR, MPS_MEMORY_FRACTION, PAGE_SCORE_SECONDS, SENTINEL_KEY
from .models import resolve_model_dir
from .native import NATIVE_MAX_NEW_TOKENS, NativeService, mps_cap_bytes
from .nli import NliInputError, NliService, resolve_nli_dir
from .page_probe_service import PageProbeService, PageScoreError, local_page_model_dir, read_body, read_pages
from .probes import INSPECT_MAX_CHARS, PROBE_LABELS, AddedTokenInData, NoActiveProbes, WhiteboxService, bounded_reason
from .resources import (AdmissionRefused, LargeModelBusy, ModelManager, admit, apply_mps_memory_fraction,
                        available_memory_bytes, mps_memory, pick_device, total_memory_bytes)
from .sae import SaeService
from .sentinel import resolve_sentinel_dir
from .steering import STEERING_VECTORS, SteeringService

log = logging.getLogger("safety-lab")
ADMIN_ROUTES = ("POST /classifier/reload", "POST /whitebox/reload", "POST /whitebox/inspect", "POST /steering/reload", "POST /sae/reload",
                "POST /kya/page-probe/reload")


async def sweep_forever(manager, interval):
    """Idle-unload loop. A failing sweep is logged and retried on the next tick; it never ends the loop."""
    while True:
        await asyncio.sleep(interval)
        try:
            for name in await asyncio.to_thread(manager.unload_idle):
                log.info("[safety-lab] unloaded idle model %s", name)
        except Exception:  # noqa: BLE001 - the sweep must outlive any single failure
            log.exception("[safety-lab] idle-unload sweep failed; will retry")


@contextmanager
def on_shutdown_signal(callback):
    """Calls back at SIGTERM or SIGINT, ahead of the server's own handler: uvicorn ends the lifespan only after the last request is
    answered, which is too late to stop one. Without effect outside the main thread (tests)."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    before = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}

    def handler(signum, frame):
        callback()
        before[signum](signum, frame)

    installed = [sig for sig, old in before.items() if callable(old)]      # no server handler: the default must still end the process
    for sig in installed:
        signal.signal(sig, handler)
    try:
        yield
    finally:
        for sig in installed:
            signal.signal(sig, before[sig])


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


class WhiteboxScoreRequest(BaseModel):
    text: str = Field(min_length=1, max_length=20000)
    labels: list[Annotated[str, Field(max_length=64)]] | None = Field(default=None, max_length=len(PROBE_LABELS))


class WhiteboxInspectRequest(BaseModel):
    text: str = Field(min_length=1, max_length=INSPECT_MAX_CHARS)


class NativeGenerateRequest(BaseModel):
    agentId: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$")
    system: str = Field(default="", max_length=20000)
    user: str = Field(min_length=1, max_length=60000)
    model: str = Field(default=SENTINEL_KEY, max_length=32)
    maxTokens: int = Field(default=512, ge=1, le=NATIVE_MAX_NEW_TOKENS)
    temperature: float = Field(default=0.0, ge=0.0, le=2.0)
    steering: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=len(STEERING_VECTORS))


def create_app(*, models_root=MODELS_DIR, device=None, available_fn=available_memory_bytes, clock=time.monotonic,
               idle_seconds=IDLE_UNLOAD_SECONDS, mps_fraction=MPS_MEMORY_FRACTION, admin_token=ADMIN_TOKEN,
               nli_dir_fn=resolve_nli_dir, sentinel_dir_fn=resolve_sentinel_dir, native_dir_fn=resolve_model_dir,
               mps_cap_fn=mps_cap_bytes, page_dir_fn=local_page_model_dir, page_score_seconds=PAGE_SCORE_SECONDS,
               warm=True, background=True) -> FastAPI:
    if not admin_token:
        log.warning("[safety-lab] SAFETY_ADMIN_TOKEN is not set: %s are open to any local caller; "
                    "set it in the repo-root .env", ", ".join(ADMIN_ROUTES))
    device = device or pick_device()
    applied_fraction = apply_mps_memory_fraction(mps_fraction, device=device)
    page_probe = PageProbeService(models_root, device, available_fn=available_fn, dir_fn=page_dir_fn,
                                  budget_seconds=page_score_seconds, clock=clock)

    def free_for_loads():
        """Free memory without what a running page batch was admitted for. Bytes it already holds count twice: rather one load refused."""
        return int(available_fn()) - page_probe.pending_bytes

    manager = ModelManager(idle_seconds=idle_seconds, available_fn=free_for_loads, clock=clock)
    classifier = ClassifierService(manager, models_root, device)
    try:
        classifier.reload()
    except POINTER_ERRORS as e:
        log.warning("[safety-lab] ACTIVE.json ignored: %s", e)
    nli = NliService(manager, device, dir_fn=nli_dir_fn)
    whitebox = WhiteboxService(manager, models_root, device, dir_fn=sentinel_dir_fn)
    try:
        whitebox.reload()
    except RuntimeError as e:       # sentinel unresolvable: retried on the next /whitebox request (503 until then)
        log.warning("[safety-lab] white-box sentinel unavailable at startup: %s", bounded_reason(e))
    except Exception as e:  # noqa: BLE001 - a bad probe pointer/card never stops the lab: classifier and NLI serve on
        log.warning("[safety-lab] probes disabled: %s", bounded_reason(e))
    steering = SteeringService(manager, models_root, geometry_fn=whitebox._geometry)
    try:
        steering.reload()
    except Exception as e:  # noqa: BLE001 - a bad steering pointer never stops the lab
        log.warning("[safety-lab] steering disabled: %s", bounded_reason(e))
    sae = SaeService(manager, models_root, geometry_fn=whitebox._geometry)
    try:
        sae.reload()
    except Exception as e:  # noqa: BLE001 - a bad SAE pointer never stops the lab
        log.warning("[safety-lab] SAE disabled: %s", bounded_reason(e))
    whitebox.attach_sae(sae)
    native = NativeService(manager, whitebox, steering, device, dir_fn=native_dir_fn, mps_cap_fn=mps_cap_fn)
    try:
        page_probe.reload()
    except Exception:  # noqa: BLE001 - a bad page probe pointer never stops the lab
        log.warning("[safety-lab] page probe ignored: invalid_active_pointer")

    def warm_models():
        # The sentinel (~2.9 GiB) is warmed only when a probe bundle is active: without one the layer is a no-op.
        wb = [WhiteboxService.PROBES_SLOT, WhiteboxService.SENTINEL_SLOT] if whitebox.active else []
        for slot in ([ClassifierService.SLOT] if classifier.active else []) + [NliService.SLOT] + wb:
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
        with on_shutdown_signal(page_probe.stop):
            yield
        if task:
            task.cancel()

    app = FastAPI(title="safety-lab", version="1.0.0", lifespan=lifespan)
    app.state.manager = manager
    app.state.device = device
    app.state.classifier = classifier
    app.state.whitebox = whitebox
    app.state.steering = steering
    app.state.sae = sae
    app.state.native = native
    app.state.page_probe = page_probe

    def invalid_input(e, code=None):
        detail = {"error": "invalid_input", "message": str(e)[:200]}
        if code:
            detail["code"] = code
        return HTTPException(status_code=422, detail=detail)

    def unavailable(e):
        if isinstance(e, (AdmissionRefused, LargeModelBusy)):
            return HTTPException(status_code=503, detail=e.as_dict())
        log.warning("[safety-lab] model unavailable: %s", e)
        return HTTPException(status_code=503, detail={"error": "model_unavailable", "message": str(e)[:200]})

    @app.get("/health")
    def health():
        return {"status": "ok", "service": "safety-lab", "version": "1.0.0", "device": device,
                "mpsMemoryFraction": applied_fraction, "idleUnloadSeconds": int(idle_seconds),
                "memory": {"availableBytes": int(available_fn()), "totalBytes": total_memory_bytes(),
                           "mps": mps_memory() if device == "mps" else None},
                "models": manager.snapshot(), "classifier": classifier.info(), "nli": nli.info(),
                "steering": steering.info(), "sae": sae.info(), "native": native.info(),
                "pageProbe": page_probe.info(), **whitebox.info()}

    @app.post("/admission/check")
    def admission_check(req: AdmissionCheckRequest):
        """Dry run of the admission rule (spec §11.2 integration test); loads nothing."""
        try:
            return {"admitted": True, **admit("dry-run", req.sizeBytes, available_fn=free_for_loads)}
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

    def require_admin(given):
        """Constant-time compare; neither the configured nor the presented token is ever logged or echoed."""
        if admin_token and not hmac.compare_digest((given or "").encode("utf-8"), admin_token.encode("utf-8")):
            raise HTTPException(status_code=401, detail={"error": "admin_token_required"})

    @app.post("/whitebox/score")
    def whitebox_score(req: WhiteboxScoreRequest):
        try:
            return whitebox.score(req.text, req.labels)
        except NoActiveProbes:
            raise HTTPException(status_code=503, detail={"error": "no_model"})
        except AddedTokenInData as e:   # a refusal to score, not a model fault (no breaker failure)
            raise invalid_input(e, "added_token_in_data")
        except ValueError as e:          # text with no tokens
            raise invalid_input(e)
        except Exception as e:  # noqa: BLE001 - admission refusal, large model busy or a load fault (RuntimeError)
            raise unavailable(e)

    @app.post("/native/generate")
    def native_generate(req: NativeGenerateRequest):
        """Native mode (loopback only, like /whitebox/score): the agent's own call on a local Qwen, probed and gated-steered."""
        try:
            return native.generate(agent_id=req.agentId, system=req.system, user=req.user, model=req.model,
                                   max_tokens=req.maxTokens, temperature=req.temperature, steering=req.steering)
        except AddedTokenInData as e:
            raise invalid_input(e, "added_token_in_data")
        except ValueError as e:          # unknown model or vector, steering on a non-sentinel model, empty prompt
            raise invalid_input(e)
        except Exception as e:  # noqa: BLE001 - admission refusal, large model busy or a load fault
            raise unavailable(e)

    @app.post("/whitebox/inspect")
    def whitebox_inspect(req: WhiteboxInspectRequest, x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
        try:
            return whitebox.inspect(req.text)
        except AddedTokenInData as e:
            raise invalid_input(e, "added_token_in_data")
        except ValueError as e:
            raise invalid_input(e)
        except Exception as e:  # noqa: BLE001
            raise unavailable(e)

    @app.post("/whitebox/reload")
    def reload_whitebox(x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
        try:
            info = whitebox.reload()
        except POINTER_ERRORS as e:      # invalid pointer or bundle (ruling Q4/Q10): the previous bundle keeps serving
            raise HTTPException(status_code=409, detail={"error": "invalid_active_pointer", "message": str(e)[:200]})
        except RuntimeError as e:        # sentinel unresolvable
            raise unavailable(e)
        if info["probes"]:
            try:
                with manager.use(WhiteboxService.PROBES_SLOT):
                    with manager.use(WhiteboxService.SENTINEL_SLOT):
                        pass
            except Exception as e:  # noqa: BLE001
                raise unavailable(e)
        return whitebox.info()

    @app.post("/steering/reload")
    def reload_steering(x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
        try:
            steering.reload()
        except POINTER_ERRORS as e:      # invalid pointer or bundle: the previous bundle keeps serving
            raise HTTPException(status_code=409, detail={"error": "invalid_active_pointer", "message": str(e)[:200]})
        except RuntimeError as e:        # sentinel config unresolvable
            raise unavailable(e)
        return {"steering": steering.info()}

    @app.post("/sae/reload")
    def reload_sae(x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
        try:
            sae.reload()
        except POINTER_ERRORS as e:
            raise HTTPException(status_code=409, detail={"error": "invalid_active_pointer", "message": str(e)[:200]})
        except (RuntimeError, AdmissionRefused) as e:
            raise unavailable(e)
        return {"sae": sae.info()}

    def sae_bundle():
        if not sae.active:
            raise HTTPException(status_code=503, detail={"error": "no_model"})
        try:
            return sae.bundle(SENTINEL_SLOT_WAIT_SECONDS)
        except KeyError:
            raise HTTPException(status_code=503, detail={"error": "no_model"})
        except Exception as e:  # noqa: BLE001
            raise unavailable(e)

    @app.get("/sae/features")
    def sae_features(q: str = "", offset: int = 0, limit: int = 50):
        b = sae_bundle()
        return {"modelId": b.card["modelId"], **b.search(q[:80], max(0, offset), max(1, min(limit, 200)))}

    @app.get("/sae/features/{fid}")
    def sae_feature(fid: int):
        b = sae_bundle()
        f = b.feature(fid)
        if f is None:
            raise HTTPException(status_code=404, detail={"error": "unknown_feature"})
        return {"modelId": b.card["modelId"], **f}

    @app.post("/classifier/reload")
    def reload_classifier(x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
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

    @app.post("/kya/page-score")
    async def page_score(request: Request):
        """Scores web shop pages for attempts to steer an AI shopping agent. A batch takes seconds to minutes: outside the event loop."""
        try:
            body = await read_body(request.headers.get("content-type", ""), request.stream())
            return await run_in_threadpool(lambda: page_probe.score(read_pages(body)))
        except PageScoreError as e:
            raise HTTPException(status_code=e.status, detail=e.detail) from None

    @app.post("/kya/page-probe/reload")
    def reload_page_probe(x_safety_admin_token: str | None = Header(default=None)):
        require_admin(x_safety_admin_token)
        try:
            return {"pageProbe": page_probe.reload()}
        except POINTER_ERRORS:           # the previous head keeps serving
            raise HTTPException(status_code=409, detail={"error": "invalid_active_pointer"}) from None

    return app
