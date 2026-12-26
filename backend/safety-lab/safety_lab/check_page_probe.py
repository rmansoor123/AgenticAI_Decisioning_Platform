"""Is a trained page probe usable? Card and tensors are read as serving reads them; the base model is not loaded.
Usage (from backend/safety-lab), called by the Node commands kya:hijack-calibrate and kya:hijack-activate:
  python -m safety_lab.check_page_probe --model DIR
  python -m safety_lab.check_page_probe --active MODELS_ROOT --expect MODEL_ID     (through models/kya-page-probe/ACTIVE.json)
Exit 0: usable. Anything else ends with an error."""
import argparse
from pathlib import Path

from .classifier import _read_json
from .page_probe import PageHead, read_active_page_probe, validate_page_card


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    which = p.add_mutually_exclusive_group(required=True)
    which.add_argument("--model", help="folder of a trained head")
    which.add_argument("--active", help="the folder that holds kya-page-probe/")
    p.add_argument("--expect", default=None, help="with --active: the model id that must be active")
    args = p.parse_args(argv)
    if args.model:
        model_dir = Path(args.model).resolve()
        card = _read_json(model_dir / "model_card.json")
        validate_page_card(card)
        if card["modelId"] != model_dir.name:
            raise SystemExit("the card belongs to another folder")
        PageHead(model_dir, card)
        return 0
    active = read_active_page_probe(args.active)
    found = active["modelId"] if active else "none"
    if found != args.expect:
        raise SystemExit(f"active page probe: {found}, expected {args.expect}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
