"""Scores pages with a trained page probe (page_probe.py), streamed layer by layer.
Usage (from backend/safety-lab):
  python -m safety_lab.score_page_probe --model DIR --input IN.jsonl --output OUT.jsonl [--device mps|cpu]
Input rows {id, text}, further fields ignored. --output must be a new file; it gets rows {id, score, windows, truncated} when all
pages are scored.
Exit 3: admission refused."""
import argparse
import json
from pathlib import Path

from .classifier import _read_json
from .config import MPS_MEMORY_FRACTION
from .page_probe import PageHead, open_extractor, score_pages, validate_page_card
from .resources import AdmissionRefused, apply_mps_memory_fraction, available_memory_bytes, pick_device
from .train_page_probe import read_rows


def main(argv=None, *, available_fn=available_memory_bytes):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", required=True, help="folder of a trained head")
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--device", choices=("mps", "cpu"), default=None)
    args = p.parse_args(argv)
    out = Path(args.output)
    if out.exists() or not out.parent.is_dir():          # the input exists, so it cannot be the output either
        raise SystemExit("--output must be a new file in a folder that exists")
    card = _read_json(Path(args.model) / "model_card.json")
    validate_page_card(card)
    rows = read_rows(args.input)
    device = args.device or pick_device()
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    extractor = open_extractor(device)
    head = PageHead(args.model, card, hidden_size=extractor.hidden_size, num_layers=extractor.num_layers)
    try:
        results = score_pages(extractor, head, [r["text"] for r in rows], available_fn=available_fn, log_every=100)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    with open(out, "x", encoding="utf-8") as f:
        f.writelines(json.dumps({"id": row["id"], **result}) + "\n" for row, result in zip(rows, results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
