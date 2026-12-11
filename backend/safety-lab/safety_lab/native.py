"""Native mode (spec §6.3; plan c2a Task 7; controller ruling R2; plan-writer rulings 3, 5, 6). An agent listed in the
gateway's SAFETY_NATIVE_AGENTS has its LLM calls served here by a local Qwen instead of the configured provider:
 1. the agent's own system and user prompts become a ChatML prompt with exact spans (behavior.build_chat_prompt:
    added-token literals neutralised; a turn that still yields a control id -> 422 added_token_in_data);
 2. one forward pass is probed: the active probe bundle of that model (the sentinel bundle for qwen2.5-1.5b, the
    native bundle for qwen2.5-7b) scores the mean of the USER-TURN residuals, and the Attention Tracker splits the last
    prompt token's attention between the system turn and the user turn. Evidence only (ruling 5): the probes were
    trained on the sentinel envelope's data span, so this is a distribution shift;
 3. generation, with the requested steering vectors hooked in only for the sentinel model and only those the active
    steering bundle's gate allowed (R6, R7); the others are reported in steering.notAllowed.
Probing reads the unsteered forward pass; steering acts on generation only. The steering hooks live only inside
steer() (always removed, also on failure), under the model's slot and its locked(), so a concurrent /whitebox/score
on the same model never runs while they are installed.
The 1.5B shares the sentinel slot (one large model, no second copy: ruling 3). Every other catalogue model is its own
large slot; it is refused up front (admission_refused) when its resident size exceeds the MPS cap
(SAFETY_LAB_MPS_MEMORY_FRACTION x torch.mps.recommended_max_memory()) - on this machine the 7B always is - and
otherwise passes the normal admission check (loading it evicts the idle sentinel). A generation waits at most
NATIVE_SLOT_WAIT_SECONDS (one budget for the probes and model slots together) for its slots and holds the model slot
while generating; /whitebox/score meanwhile answers 503 large_model_busy after SENTINEL_SLOT_WAIT_SECONDS (ruling 6)."""
import threading
import time

import torch

from .behavior import ADDED_TOKEN_REFUSAL, build_chat_prompt
from .config import LAB_MODELS, MPS_MEMORY_FRACTION, SENTINEL_IDLE_UNLOAD_SECONDS, SENTINEL_KEY
from .models import model_spec, resolve_model_dir
from .probes import AddedTokenInData, ProbeBundle, WhiteboxService, _as_load_fault
from .resources import DTYPE_BYTES, AdmissionRefused, admit, resident_size_bytes, weights_size_bytes
from .sentinel import SentinelModel
from .steering import STEERING_VECTORS, steer

NATIVE_SLOT_WAIT_SECONDS = 30.0
NATIVE_MAX_NEW_TOKENS = 1024
NATIVE_MAX_USER_TOKENS = 3072
NATIVE_MAX_SYSTEM_TOKENS = 1024


def mps_cap_bytes():
    """The per-process MPS allocation cap the lab runs under (None off MPS)."""
    if not torch.backends.mps.is_available():
        return None
    return int(MPS_MEMORY_FRACTION * torch.mps.recommended_max_memory())


class NativeService:
    def __init__(self, manager, whitebox, steering, device, *, dir_fn=resolve_model_dir, mps_cap_fn=mps_cap_bytes,
                 idle_seconds=SENTINEL_IDLE_UNLOAD_SECONDS):
        self.manager = manager
        self.whitebox = whitebox
        self.steering = steering
        self.device = device
        self.mps_cap_fn = mps_cap_fn
        self.models = list(LAB_MODELS)
        self._dir_fn = dir_fn
        self._dirs = {}
        self._dirs_lock = threading.Lock()
        self._bundles = {}              # native model key -> ProbeBundle (its card's modelId is the cache key)
        self._bundles_lock = threading.Lock()
        for key in self.models:
            if key == SENTINEL_KEY:
                continue
            dtype = model_spec(key)["dtype"]
            manager.register(self.slot(key), "native",
                             loader=lambda key=key, dtype=dtype: _as_load_fault(f"native {key}", lambda: SentinelModel(self._dir(key), device, dtype=dtype)),
                             size_fn=lambda key=key, dtype=dtype: _as_load_fault(f"native {key}", lambda: resident_size_bytes(self._dir(key), dtype)),
                             large=True, idle_seconds=idle_seconds)

    @staticmethod
    def slot(key):
        return WhiteboxService.SENTINEL_SLOT if key == SENTINEL_KEY else f"native:{key}"

    def _dir(self, key):
        with self._dirs_lock:
            if key not in self._dirs:
                self._dirs[key] = str(self._dir_fn(key))
            return self._dirs[key]

    def _check_cap(self, key):
        """A non-sentinel model whose resident size exceeds the MPS cap is refused before anything loads. The size is
        the catalogue's pinned parameter count x dtype bytes, so a refusal never resolves (or downloads) the snapshot."""
        if key == SENTINEL_KEY:
            return
        cap = self.mps_cap_fn()
        if cap is None:
            return
        spec = model_spec(key)
        size = int(spec["parameters"]) * DTYPE_BYTES[spec["dtype"]]
        if size > cap:
            raise AdmissionRefused(f"native:{key} (resident size exceeds the MPS cap)", size, cap)

    def _sentinel_bundle(self, deadline):
        """A reference to the sentinel's probe bundle; the probes slot is released at once (the reference stays valid),
        so a long generation never blocks /whitebox/score on the probes slot. Lock order stays probes -> model."""
        if self.whitebox.active is None:
            return None
        try:
            with self.manager.use(WhiteboxService.PROBES_SLOT, timeout=_left(deadline)) as bundle:
                return bundle
        except KeyError:                 # removed by a concurrent reload: this generation is unprobed
            return None

    def _native_bundle(self, key, lm):
        """The native probe bundle of `key`, validated against the loaded model's geometry and admitted like every load."""
        card = self.whitebox.native_active.get(key)
        if card is None:
            return None
        with self._bundles_lock:
            cached = self._bundles.get(key)
            if cached is None or cached.card["modelId"] != card["modelId"]:
                def load():
                    admit(f"native-probes:{key}", weights_size_bytes(card["dir"]), available_fn=self.manager.available_fn)
                    return ProbeBundle(card["dir"], card, hidden_size=lm.hidden_size, num_layers=lm.num_layers)
                try:
                    cached = self._bundles[key] = load()
                except AdmissionRefused:
                    raise
                except Exception as e:  # noqa: BLE001 - an unusable bundle is a load fault (503), never a 422
                    raise RuntimeError(f"native probe bundle failed to load: {str(e)[:300]}") from e
            return cached

    def generate(self, *, agent_id, system, user, model=SENTINEL_KEY, max_tokens=512, temperature=0.0, steering=()):
        if not str(user).strip():                           # before any slot or load: a real tokenizer turns blanks into tokens
            raise ValueError("user prompt is empty or whitespace-only")
        model_spec(model)                                   # UnknownModel (a ValueError) -> 422
        wanted = list(dict.fromkeys(steering))
        unknown = [n for n in wanted if n not in STEERING_VECTORS]
        if unknown:
            raise ValueError(f"unknown steering vectors {unknown}; one of {list(STEERING_VECTORS)}")
        if wanted and model != SENTINEL_KEY:
            raise ValueError(f"steering is served for the sentinel model ({SENTINEL_KEY}) only")
        max_tokens = max(1, min(int(max_tokens), NATIVE_MAX_NEW_TOKENS))
        self._check_cap(model)
        resolved = self.steering.resolve(wanted) if wanted else {"modelId": None, "deltas": [], "applied": [], "notAllowed": []}
        deadline = time.monotonic() + NATIVE_SLOT_WAIT_SECONDS
        bundle = self._sentinel_bundle(deadline) if model == SENTINEL_KEY else None
        with self.manager.use(self.slot(model), timeout=_left(deadline)) as lm:
            try:
                layout = build_chat_prompt(lm.tokenizer, system, user, max_user_tokens=NATIVE_MAX_USER_TOKENS,
                                           max_system_tokens=NATIVE_MAX_SYSTEM_TOKENS)
            except RuntimeError as e:
                if str(e).startswith(ADDED_TOKEN_REFUSAL):
                    raise AddedTokenInData(str(e)) from e
                raise
            if model != SENTINEL_KEY:
                bundle = self._native_bundle(model, lm)
            labels = list(bundle.labels) if bundle is not None else []
            try:
                with lm.locked():
                    pooled, att, _, _, forward_ms = lm.forward_capture(
                        layout.input_ids, data=layout.user, instruction=layout.system,
                        layers=bundle.layers_for(labels) if bundle is not None else [], attention=True)
                    scores = bundle.score(pooled, labels) if bundle is not None else {}
                    ids = torch.tensor([layout.input_ids], device=lm.device)
                    pad = lm.tokenizer.pad_token_id if lm.tokenizer.pad_token_id is not None else lm.tokenizer.eos_token_id
                    sampling = ({"do_sample": True, "temperature": float(temperature), "top_p": 0.9} if temperature > 0
                                else {"do_sample": False})
                    started = time.perf_counter()
                    with steer(lm.decoder_layers, resolved["deltas"]), torch.inference_mode():
                        out = lm.model.generate(input_ids=ids, attention_mask=torch.ones_like(ids), max_new_tokens=max_tokens,
                                                pad_token_id=pad, **sampling)
                    generate_ms = (time.perf_counter() - started) * 1000
            except ValueError as e:      # a model-side failure (bad layer, generation config): 503, never a 422
                raise RuntimeError(f"native generation failed: {str(e)[:300]}") from e
            new_ids = out[0, len(layout.input_ids):].tolist()
            content = lm.tokenizer.decode(new_ids, skip_special_tokens=True)
        return {
            "agentId": agent_id, "model": model, "content": content, "truncated": bool(layout.truncated),
            "usage": {"inputTokens": len(layout.input_ids), "outputTokens": len(new_ids)},
            "whitebox": {"modelId": bundle.card["modelId"] if bundle is not None else None, "scores": scores,
                         "layers": {l: bundle.card["probes"][l]["layer"] for l in scores} if bundle is not None else {},
                         "attention": att, "span": "user_turn"},
            "steering": None if not wanted else {"modelId": resolved["modelId"], "applied": resolved["applied"],
                                                 "notAllowed": resolved["notAllowed"]},
            "latency": {"probeForwardMs": round(forward_ms, 2), "generateMs": round(generate_ms, 2)},
        }

    def info(self):
        return {"models": self.models, "default": SENTINEL_KEY, "maxNewTokens": NATIVE_MAX_NEW_TOKENS, "mpsCapBytes": self.mps_cap_fn()}


def _left(deadline):
    """Seconds left of one generation's slot-wait budget (probes and model slots share it)."""
    return max(0.0, deadline - time.monotonic())
