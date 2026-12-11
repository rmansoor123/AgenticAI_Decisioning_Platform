"""Shared reading of an active model bundle (steering vectors, the SAE): the pointer + card are validated, the bundle
must have been trained on the model this lab serves, and its tensors are loaded once to prove they fit the geometry."""
from .classifier import InvalidActivePointer, read_active
from .config import SENTINEL_KEY
from .models import model_spec
from .probes import bounded_reason, validate_probe_pointer


def read_active_bundle(models_root, subdir, *, what, validate_card, bundle_cls, model_key=SENTINEL_KEY, num_layers=None,
                       hidden_size=None, before_load=None):
    """The active bundle's card + dir under models/<subdir>/ACTIVE.json, or None. Raises InvalidActivePointer for
    anything that cannot be served (schema, another model or dtype, tensor shapes, layers outside the stack)."""
    spec = model_spec(model_key)
    try:
        active = read_active(models_root, subdir, validate_pointer=validate_probe_pointer, validate_card=validate_card)
    except InvalidActivePointer:
        raise
    except Exception as e:  # noqa: BLE001 - OSError, JSON errors: still a bad pointer, never a crash
        raise InvalidActivePointer(f"{what} ACTIVE.json unreadable: {bounded_reason(e)}") from e
    if active is None:
        return None
    m = active["model"]
    if (m["model"], m["revision"], m["dtype"]) != (spec["model"], spec["revision"], spec["dtype"]):
        raise InvalidActivePointer(f"{what} bundle {active['modelId']} was trained on {m['model']}@{m['revision']} ({m['dtype']}), "
                                   f"this lab serves {spec['model']}@{spec['revision']} ({spec['dtype']})")
    if before_load is not None:
        before_load(active)         # e.g. admission, before any tensor is read
    bundle_cls(active["dir"], active, hidden_size=hidden_size, num_layers=num_layers)
    return active
