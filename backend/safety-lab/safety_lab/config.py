"""safety-lab configuration. Reads the repo-root .env (the service runs from backend/safety-lab)."""
import math
import os
import warnings
from pathlib import Path

from dotenv import load_dotenv

SERVICE_ROOT = Path(__file__).resolve().parent.parent          # backend/safety-lab
REPO_ROOT = SERVICE_ROOT.parent.parent
load_dotenv(REPO_ROOT / ".env")

GIB = 1024 ** 3
ADMISSION_HEADROOM_BYTES = 4 * GIB                               # spec §6.5: free memory >= model size + 4 GB
MODELS_DIR = SERVICE_ROOT / "models"                             # gitignored

CLASSIFIER_BASE_MODEL = "answerdotai/ModernBERT-base"
CLASSIFIER_BASE_REVISION = "8949b909ec900327062f0ebf497f51aef5e6f0c8"
NLI_MODEL = "cross-encoder/nli-deberta-v3-base"
NLI_REVISION = "6c749ce3425cd33b46d187e45b92bbf96ee12ec7"
CLASSIFIER_MAX_TOKENS = 512
NLI_MAX_TOKENS = 512


def env_number(name, default, cast, *, minimum=None, maximum=None):
    """A finite number from the environment within [minimum, maximum]; otherwise the default, with a warning."""
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = cast(raw)
    except ValueError:
        warnings.warn(f"[safety-lab] {name}={raw!r} is not a number; using {default}")
        return default
    if not math.isfinite(value) or (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
        warnings.warn(f"[safety-lab] {name}={raw!r} is out of range; using {default}")
        return default
    return value


MPS_MEMORY_FRACTION = env_number("SAFETY_LAB_MPS_MEMORY_FRACTION", 0.45, float, minimum=0.05, maximum=1.0)
IDLE_UNLOAD_SECONDS = env_number("SAFETY_LAB_IDLE_UNLOAD_SECONDS", 600, int, minimum=30)
ADMIN_TOKEN = os.getenv("SAFETY_ADMIN_TOKEN", "")

# Phase c1: the white-box sentinel (spec §5.2 layer 5, amendment 2026-12-08: public Qwen2.5, no HF token needed).
SENTINEL_MODEL = "Qwen/Qwen2.5-1.5B-Instruct"
SENTINEL_REVISION = "989aa7980e4cf806f80c7fef2b1adb7bc71aa306"
# bfloat16, not float16: Qwen2.5's large q/k projections (|k| ~320, |q| ~104 at layer 0) overflow the fp16 QK^T
# matmul in eager attention, so every fp16 forward is NaN from layer 0 (checked on MPS and CPU, 2026-12-08).
SENTINEL_DTYPE = "bfloat16"                                      # 2 bytes x 1,543,714,304 parameters = 2.87 GiB resident
SENTINEL_MAX_DATA_TOKENS = 512                                   # longer data: head + tail halves, reported truncated
SENTINEL_IDLE_UNLOAD_SECONDS = env_number("SAFETY_LAB_SENTINEL_IDLE_UNLOAD_SECONDS", IDLE_UNLOAD_SECONDS, int, minimum=30)
SENTINEL_SLOT_WAIT_SECONDS = 8.0   # plan-writer ruling 6: below the Node whitebox timeout (10 s)
PROBE_TRAINING_MEMORY_FACTOR = 1.5                               # inference-only extraction: weights + activations


# Phase c2: the lab's model catalogue (plan c2a). A key names one pinned model; CLIs, cards, pointers and Node use the
# key. No env var selects a model id or revision. parameters = the safetensors header count (checked in Task 0).
LAB_MODELS = {
    "qwen2.5-1.5b": {"model": SENTINEL_MODEL, "revision": SENTINEL_REVISION, "dtype": SENTINEL_DTYPE,
                     "parameters": 1543714304, "probesSubdir": "probes"},
    "qwen2.5-7b": {"model": "Qwen/Qwen2.5-7B-Instruct", "revision": "a09a35458c702b33eeacc393d103063234e8bc28",
                   "dtype": "bfloat16", "parameters": 7615616512, "probesSubdir": "probes-qwen2.5-7b"},
}
SENTINEL_KEY = "qwen2.5-1.5b"
# Layer-streamed batch extraction (plan-writer ruling 2): the hidden states of one row group stay resident between
# layers; a group holds at most this many bytes of them. Admission = (embedding + largest layer + group) x factor.
STREAMED_MAX_BUFFER_BYTES = int(env_number("SAFETY_LAB_STREAMED_BUFFER_GIB", 4, float, minimum=0.25, maximum=64) * GIB)
STREAMED_MEMORY_FACTOR = 1.25


def page_score_seconds():
    """Plan K5 Task 5: how long one batch of POST /kya/page-score may run before it stops between two layers."""
    return env_number("SAFETY_LAB_PAGE_SCORE_SECONDS", 180, int, minimum=30, maximum=900)


PAGE_SCORE_SECONDS = page_score_seconds()
