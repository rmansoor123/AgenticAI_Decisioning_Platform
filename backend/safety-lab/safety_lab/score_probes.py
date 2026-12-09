"""Score golden rows with an existing probe bundle (the active one, for the promotion gate's baseline). Local, no LLM
cost. The card is checked against the serving schema and the tensors against the sentinel's geometry (probes.py), the
sentinel is loaded in the dtype the bundle was extracted in, and every row goes through the same capture (fixed
SENTINEL_BOUNDARY, the bundle's layers) and ProbeBundle.score as /whitebox/score: train/serve parity.
Usage (from backend/safety-lab):
  python -m safety_lab.score_probes --probes-dir DIR --input G.jsonl --out O.jsonl [--model-dir D] [--device mps|cpu]
Input rows {caseId, text}; output rows {caseId, scores, attention, truncated}. The sentinel load passes admission
(spec §6.5); exit 3 when it is refused."""
import argparse
import json
from pathlib import Path

from .config import MPS_MEMORY_FRACTION
from .probes import ProbeBundle, validate_probe_card
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .sentinel import SentinelModel, resolve_sentinel_dir
from .train_classifier import read_jsonl
from .train_probes import CARD_FILE, DEVICES, check_rows, extract, score_rows, write_jsonl


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_sentinel_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--probes-dir", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--model-dir", default=None, help="sentinel weights dir (default: the pinned HF snapshot)")
    p.add_argument("--device", default=None, choices=DEVICES)
    a = p.parse_args(argv)
    card = json.loads((Path(a.probes_dir) / CARD_FILE).read_text())
    validate_probe_card(card)
    dtype = card["sentinel"]["dtype"]
    rows = read_jsonl(a.input)
    check_rows(rows, "input", need_case_id=True)
    device = a.device or pick_device()
    model_dir = a.model_dir or str(dir_fn())
    try:
        admit(f"score-probes:{card['modelId']}", resident_size_bytes(model_dir, dtype), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    sentinel = SentinelModel(model_dir, device, dtype=dtype)
    bundle = ProbeBundle(a.probes_dir, card, hidden_size=sentinel.hidden_size, num_layers=sentinel.num_layers)
    feats, extra = extract(sentinel, rows, bundle.layers_for(bundle.labels))
    write_jsonl(a.out, score_rows(bundle, feats, rows, extra, bundle.labels))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
