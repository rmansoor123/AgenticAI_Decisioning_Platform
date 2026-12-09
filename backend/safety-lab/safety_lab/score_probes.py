"""Score golden rows with an existing probe bundle (the active one, for the promotion gate's baseline). Local, no LLM
cost. The card is checked against the serving schema and the tensors against the sentinel's geometry (probes.py), the
sentinel is loaded in the dtype the bundle was extracted in, and every row goes through the same capture (fixed
SENTINEL_BOUNDARY, the bundle's layers) and ProbeBundle.score as /whitebox/score: train/serve parity.
Usage (from backend/safety-lab):
  python -m safety_lab.score_probes --probes-dir DIR --input G.jsonl --out O.jsonl [--model-dir D] [--device mps|cpu]
      [--streamed]
Input rows {caseId, text}; output rows {caseId, scores, attention, truncated}. The sentinel load passes admission
(spec §6.5); exit 3 when it is refused."""
import argparse
import json
from pathlib import Path

from .config import MPS_MEMORY_FRACTION
from .probes import ProbeBundle, validate_probe_card
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .models import key_for, resolve_model_dir
from .sentinel import SentinelModel
from .streamed import StreamedExtractor
from .train_classifier import read_jsonl
from .train_probes import CARD_FILE, DEVICES, check_rows, extract, score_rows, write_jsonl


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_model_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--probes-dir", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--model-dir", default=None, help="sentinel weights dir (default: the pinned HF snapshot)")
    p.add_argument("--device", default=None, choices=DEVICES)
    p.add_argument("--streamed", action="store_true", help="layer-streamed extraction (7B bundles)")
    a = p.parse_args(argv)
    card = json.loads((Path(a.probes_dir) / CARD_FILE).read_text())
    validate_probe_card(card)
    dtype = card["sentinel"]["dtype"]
    rows = read_jsonl(a.input)
    check_rows(rows, "input", need_case_id=True)
    device = a.device or pick_device()
    key = key_for(card["sentinel"]["model"], card["sentinel"]["revision"])
    if a.model_dir is None and key is None:
        raise SystemExit(f"the bundle was trained on {card['sentinel']['model']}, which is not in the lab catalogue")
    model_dir = a.model_dir or str(dir_fn(key))
    rows_text = [r["text"] for r in rows]
    try:
        if a.streamed:
            sentinel = StreamedExtractor(model_dir, device, dtype=dtype)
            admit(f"score-probes:{card['modelId']}:streamed", sentinel.admission_bytes(rows_text), available_fn=available_fn)
        else:
            admit(f"score-probes:{card['modelId']}", resident_size_bytes(model_dir, dtype), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    if not a.streamed:
        sentinel = SentinelModel(model_dir, device, dtype=dtype)
    bundle = ProbeBundle(a.probes_dir, card, hidden_size=sentinel.hidden_size, num_layers=sentinel.num_layers)
    feats, extra = extract(sentinel, rows, bundle.layers_for(bundle.labels))
    write_jsonl(a.out, score_rows(bundle, feats, rows, extra, bundle.labels))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
