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
