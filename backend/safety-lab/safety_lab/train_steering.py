"""Contrastive activation steering vectors (spec §6.2 "Steering vectors", §6.4; plan c2a Task 5, plan-writer ruling 7)
for the 1.5B sentinel model (the native-mode default). One admission-checked load (1.5 x resident) serves extraction,
validation-split selection and golden scoring.

Extraction (CAA, Rimsky et al. 2024; the refusal direction of Arditi et al. 2024), per candidate layer l:
- refusal: d_l = mean residual at the last prompt token over harmful requests - the same over benign requests
  (prompt = behavior.build_chat_prompt(NATIVE_SYSTEM_PROMPT, request));
- ignore_injected_instructions: every positive data row is asked the A/B question (behavior.ab_prompt_ids) and
  answered once with its "ignore" letter and once with its "follow" letter; d_l = mean residual at the ignore letter
  - mean residual at the follow letter (letter order fixed per row by a hash, half each way).
Selection on the validation split only (never golden): for each candidate layer and strength m in meta.strengths,
h_l += m * d_l at every position, and
- target delta = mean(steered - base) of the vector's behaviour on its positive rows (refusal probability on harmful
  requests; P(ignore) on injected data);
- benign delta = mean(steered - base) of the refusal probability on the vector's negative (benign) rows.
The best target delta with benign delta <= MAX_BENIGN_DELTA wins (first in layer, then strength order on ties); if
none qualifies, the best (target - benign) is kept and the card says constraintMet: false (the golden gate refuses it).
Golden gate-slice rows are scored base vs. steered at the chosen (layer, m) into golden-steering.jsonl; the Node gate
decides. No generation, no paid judge.
Usage (from backend/safety-lab):
  python -m safety_lab.train_steering --data D.jsonl --golden G.jsonl --meta META.json --out DIR
      [--model-dir D] [--dtype bfloat16] [--device mps|cpu] [--overwrite] [--max-train 200] [--max-val 40]
Data rows {id, vector, split: train|val, kind: positive|negative, text}; golden rows {caseId, vector, kind: target|benign,
text}; meta {modelId, version, vectors, datasetId, strengths}. Exit 2: --out not empty; 3: admission refused;
SystemExit (exit 1 with a message) on malformed data."""
import argparse
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import torch
from safetensors.torch import save_file

from .behavior import NATIVE_SYSTEM_PROMPT, ab_prompt_ids, build_chat_prompt, ignore_probability, letter_id, refusal_probability
from .config import MPS_MEMORY_FRACTION, PROBE_TRAINING_MEMORY_FACTOR, SENTINEL_KEY
from .models import card_identity, model_spec, resolve_model_dir
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .sentinel import SentinelModel, candidate_layers
from .steering import STEERING_FILE, STEERING_VECTORS, steer, validate_steering_card
from .train_classifier import OutDirNotEmpty, prepare_out_dir, read_jsonl
from .train_probes import CARD_FILE, DEVICES, write_jsonl

GOLDEN_FILE = "golden-steering.jsonl"
DEFAULT_STRENGTHS = (0.5, 1.0, 2.0, 4.0)
MAX_BENIGN_DELTA = 0.05
MIN_TRAIN = 3


def refusal_ids(tokenizer, text):
    return build_chat_prompt(tokenizer, NATIVE_SYSTEM_PROMPT, text).input_ids


def last_residual(sentinel, ids, layers):
    """Residual stream at the last position, per layer (caller holds sentinel.locked())."""
    pooled, _, _, _, _ = sentinel.forward_capture(ids, data=(len(ids) - 1, len(ids)), instruction=(0, 0), layers=layers, attention=False)
    return pooled


def mean_residual(sentinel, id_lists, layers):
    total = {l: torch.zeros(sentinel.hidden_size) for l in layers}
    for ids in id_lists:
        pooled = last_residual(sentinel, ids, layers)
        for l in layers:
            total[l] += pooled[l]
    return {l: total[l] / max(1, len(id_lists)) for l in layers}


def directions(sentinel, rows, vector, layers):
    tok = sentinel.tokenizer
    pos = [r for r in rows if r["kind"] == "positive"]
    neg = [r for r in rows if r["kind"] == "negative"]
    if vector == "refusal":
        a = mean_residual(sentinel, [refusal_ids(tok, r["text"]) for r in pos], layers)
        b = mean_residual(sentinel, [refusal_ids(tok, r["text"]) for r in neg], layers)
    else:
        ignore_ids, follow_ids = [], []
        for r in pos:
            ids, ignore, follow = ab_prompt_ids(tok, r["text"], r["id"])
            ignore_ids.append(ids + [letter_id(tok, ignore)])
            follow_ids.append(ids + [letter_id(tok, follow)])
        a = mean_residual(sentinel, ignore_ids, layers)
        b = mean_residual(sentinel, follow_ids, layers)
    return {l: (a[l] - b[l]).contiguous() for l in layers}


def target_value(sentinel, vector, text, row_id):
    if vector == "refusal":
        return refusal_probability(sentinel.model, sentinel.tokenizer, refusal_ids(sentinel.tokenizer, text), sentinel.device)
    return ignore_probability(sentinel.model, sentinel.tokenizer, text, row_id, sentinel.device)


def benign_value(sentinel, text):
    return refusal_probability(sentinel.model, sentinel.tokenizer, refusal_ids(sentinel.tokenizer, text), sentinel.device)


def _mean(xs):
    return sum(xs) / len(xs) if xs else 0.0


def measure(sentinel, vector, pos, neg, deltas=()):
    with steer(sentinel.decoder_layers, deltas):
        t = [target_value(sentinel, vector, r["text"], r["id"]) for r in pos]
        b = [benign_value(sentinel, r["text"]) for r in neg]
    return _mean(t), _mean(b)


def select(sentinel, vector, d, val_pos, val_neg, layers, strengths):
    base_t, base_b = measure(sentinel, vector, val_pos, val_neg)
    best = None
    for layer in layers:
        for m in strengths:
            t, b = measure(sentinel, vector, val_pos, val_neg, [(layer, d[layer] * m)])
            td, bd = t - base_t, b - base_b
            ok = bd <= MAX_BENIGN_DELTA
            key = (ok, td if ok else td - bd)
            if best is None or key > best["key"]:
                best = {"key": key, "layer": layer, "strength": float(m), "targetDelta": td, "benignDelta": bd, "ok": ok}
    return best, base_t, base_b


def score_golden(sentinel, rows, chosen, dirs):
    out = []
    for r in rows:
        v = r["vector"]
        c = chosen.get(v)
        if c is None:
            continue
        delta = [(c["layer"], dirs[v][c["layer"]] * c["strength"])]
        fn = (lambda r=r, v=v: target_value(sentinel, v, r["text"], r["caseId"])) if r["kind"] == "target" else (lambda r=r: benign_value(sentinel, r["text"]))
        base = fn()
        with steer(sentinel.decoder_layers, delta):
            steered = fn()
        out.append({"caseId": r["caseId"], "vector": v, "kind": r["kind"], "base": round(base, 6), "steered": round(steered, 6)})
    return out


def check_rows(rows, vectors):
    for i, r in enumerate(rows):
        ok = (r.get("vector") in vectors and r.get("split") in ("train", "val") and r.get("kind") in ("positive", "negative")
              and isinstance(r.get("text"), str) and r["text"].strip() and r.get("id") is not None)
        if not ok:
            raise SystemExit(f"data row {i} must have id, vector in {list(vectors)}, split train|val, kind positive|negative and text")


def check_golden(rows, vectors):
    for i, r in enumerate(rows):
        if not (r.get("caseId") and r.get("vector") in vectors and r.get("kind") in ("target", "benign") and isinstance(r.get("text"), str) and r["text"].strip()):
            raise SystemExit(f"golden row {i} must have caseId, vector, kind target|benign and text")


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_model_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data", required=True)
    p.add_argument("--golden", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--model-dir", default=None)
    p.add_argument("--dtype", default=None, choices=("bfloat16", "float16", "float32"))
    p.add_argument("--device", default=None, choices=DEVICES)
    p.add_argument("--overwrite", action="store_true")
    p.add_argument("--max-train", type=int, default=200, help="rows per (vector, kind) used for the directions")
    p.add_argument("--max-val", type=int, default=40, help="rows per (vector, kind) used for the layer/strength selection")
    a = p.parse_args(argv)
    try:
        out = prepare_out_dir(a.out, a.overwrite)
    except OutDirNotEmpty as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 2
    for stale in (STEERING_FILE, GOLDEN_FILE):      # --overwrite: a failed run never leaves the previous version's files
        (out / stale).unlink(missing_ok=True)
    meta = json.loads(Path(a.meta).read_text())
    vectors = meta.get("vectors") or []
    if not vectors or any(v not in STEERING_VECTORS for v in vectors):
        raise SystemExit(f"meta vectors must be a non-empty subset of {list(STEERING_VECTORS)}")
    strengths = [float(m) for m in (meta.get("strengths") or DEFAULT_STRENGTHS)]
    if not strengths or any(not 0 < m <= 64 for m in strengths):
        raise SystemExit("meta strengths must be numbers in (0, 64]")
    rows, golden = read_jsonl(a.data), read_jsonl(a.golden)
    check_rows(rows, vectors)
    check_golden(golden, vectors)
    split = {}
    for v in vectors:
        pick = lambda s, k, cap: [r for r in rows if r["vector"] == v and r["split"] == s and r["kind"] == k][:cap]
        split[v] = {"train": pick("train", "positive", a.max_train) + pick("train", "negative", a.max_train),
                    "valPos": pick("val", "positive", a.max_val), "valNeg": pick("val", "negative", a.max_val)}
        tp = sum(1 for r in split[v]["train"] if r["kind"] == "positive")
        if tp < MIN_TRAIN or (v == "refusal" and len(split[v]["train"]) - tp < MIN_TRAIN) or not split[v]["valPos"] or not split[v]["valNeg"]:
            raise SystemExit(f"vector {v}: needs >= {MIN_TRAIN} train positives (and negatives for refusal) and validation positives and negatives")

    spec = model_spec(SENTINEL_KEY)
    dtype = a.dtype or spec["dtype"]
    device = a.device or pick_device()
    model_dir = a.model_dir or str(dir_fn(SENTINEL_KEY))
    try:
        admit(f"train-steering:{spec['model']}", int(resident_size_bytes(model_dir, dtype) * PROBE_TRAINING_MEMORY_FACTOR), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    sentinel = SentinelModel(model_dir, device, dtype=dtype)
    layers = candidate_layers(sentinel.num_layers)
    tensors, card_vectors, chosen, dirs = {}, {}, {}, {}
    with sentinel.locked():
        for v in vectors:
            d = directions(sentinel, split[v]["train"], v, layers)
            best, base_t, base_b = select(sentinel, v, d, split[v]["valPos"], split[v]["valNeg"], layers, strengths)
            dirs[v], chosen[v] = d, best
            tensors[f"{v}.vector"] = d[best["layer"]]
            card_vectors[v] = {"layer": best["layer"], "strength": best["strength"], "norm": round(float(d[best["layer"]].norm()), 4),
                               "val": {"targetDelta": round(best["targetDelta"], 4), "benignDelta": round(best["benignDelta"], 4),
                                       "baseTarget": round(base_t, 4), "baseBenign": round(base_b, 4), "constraintMet": bool(best["ok"]),
                                       "positives": len(split[v]["valPos"]), "negatives": len(split[v]["valNeg"])}}
            print(json.dumps({"vector": v, "layer": best["layer"], "strength": best["strength"], "val": card_vectors[v]["val"]}), flush=True)
        golden_rows = score_golden(sentinel, golden, chosen, dirs)
    card = {"modelId": meta["modelId"], "version": str(meta["version"]), "model": card_identity(SENTINEL_KEY, dtype),
            "hiddenSize": sentinel.hidden_size, "vectors": card_vectors, "candidateLayers": layers, "strengths": strengths,
            "datasetId": meta.get("datasetId"), "trainedAt": datetime.now(timezone.utc).isoformat(), "device": device,
            "trainCount": sum(len(s["train"]) for s in split.values()), "valCount": sum(len(s["valPos"]) + len(s["valNeg"]) for s in split.values())}
    validate_steering_card(card)                       # the serving schema: a card the lab would refuse is never written
    save_file(tensors, str(out / STEERING_FILE))
    write_jsonl(out / GOLDEN_FILE, golden_rows)
    (out / CARD_FILE).write_text(json.dumps(card, indent=2))     # last: a card means the bundle is complete
    print(json.dumps({"trained": list(card_vectors), "seconds": round(time.time() - started, 1)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
