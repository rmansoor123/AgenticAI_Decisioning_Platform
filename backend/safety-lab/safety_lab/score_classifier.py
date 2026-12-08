"""Score golden texts with a trained classifier (local, no LLM cost) for the promotion gate (spec §5.3).
Input rows {caseId, text}; output rows {caseId, scores: {label: prob}}. The load passes admission (§6.5)."""
import argparse
import json
from pathlib import Path

from .classifier import ClassifierModel
from .config import MPS_MEMORY_FRACTION
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, weights_size_bytes


def main(argv=None, *, available_fn=available_memory_bytes):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model-dir", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--device", default=None)
    a = p.parse_args(argv)
    device = a.device or pick_device()
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    try:
        admit(f"score:{a.model_dir}", weights_size_bytes(a.model_dir), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    model = ClassifierModel(a.model_dir, device)
    rows = [json.loads(line) for line in Path(a.input).read_text().splitlines() if line.strip()]
    with open(a.out, "w") as f:
        for s in range(0, len(rows), a.batch_size):
            chunk = rows[s:s + a.batch_size]
            for row, scores in zip(chunk, model.predict([r["text"] for r in chunk])):
                f.write(json.dumps({"caseId": row["caseId"], "scores": {k: round(float(v), 6) for k, v in scores.items()}}) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
