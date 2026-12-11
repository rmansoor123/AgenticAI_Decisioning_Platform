"""Train linear activation probes on the sentinel's residual stream (spec §6.2, §6.4) and score the golden rows.
One sentinel load (admission-checked at PROBE_TRAINING_MEMORY_FACTOR x its resident size in --dtype) serves three
passes: train, val and golden. Each text goes through SentinelModel.capture, the function /whitebox/score calls, with
the fixed SENTINEL_BOUNDARY (ruling Q2: never a per-row or random boundary), so training, golden scoring and serving
see the same prompt tokens, the same data-span mean pooling and therefore the same features for the same text.

For each label and each candidate layer, a StandardScaler + LogisticRegression (class_weight=balanced,
max_iter=2000) is fit for each C in C_GRID; the (layer, C) with the best validation average precision wins. A label
needs >= MIN_CLASS_ROWS positives and negatives in train and both classes in val, else it is listed in the card's
`skipped` with the reason. The scaler is folded into the stored tensors (probes.py format), so serving needs no
sklearn and loads no pickle. Golden rows are scored with ProbeBundle.score on the bundle just written: the serving
arithmetic.

Memory: capture() runs one unpadded sequence per forward, exactly as serving does. Padding to bucketed lengths (b3's
classifier-training fix, a7c9e64) would change the prompt the probes are trained on versus the one /whitebox/score
reads, so it is not done here; the MPS allocator cache is instead released every MPS_EMPTY_CACHE_EVERY rows, which
bounds the per-shape buffer growth that OOMed the b3 training run. There are no gradients (inference_mode).

Usage (from backend/safety-lab):
  python -m safety_lab.train_probes --train T.jsonl --val V.jsonl --golden G.jsonl --meta META.json --out DIR
      [--model qwen2.5-1.5b|qwen2.5-7b] [--streamed] [--model-dir D] [--dtype ...] [--device mps|cpu] [--overwrite]
Rows: {id|caseId, text, labels: {label: true|false|null}}; meta: {modelId, version, labels, datasetId}.
Output DIR: probes.safetensors, model_card.json, golden-scores.jsonl ({caseId, scores, attention, truncated}).
--out must be missing or empty unless --overwrite (exit 2). Exit 3: admission refused. SystemExit (exit 1 with a
message) when the data is malformed or no label is trainable."""
import argparse
import contextlib
import gc
import json
import math
import time
import warnings
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import torch
from safetensors.torch import save_file
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, f1_score, roc_auc_score
from sklearn.preprocessing import StandardScaler

from .config import LAB_MODELS, MPS_MEMORY_FRACTION, PROBE_TRAINING_MEMORY_FACTOR, SENTINEL_KEY
from .probes import PROBE_LABELS, PROBES_FILE, ProbeBundle, validate_probe_card
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .models import card_identity, model_spec, resolve_model_dir
from .sentinel import SentinelModel, candidate_layers
from .streamed import StreamedExtractor
from .train_classifier import OutDirNotEmpty, prepare_out_dir, read_jsonl

C_GRID = (0.001, 0.01, 0.1, 1.0)  # final review M9: c1's three probes all chose 0.01, the old lower edge
MIN_CLASS_ROWS = 5          # a label needs >= 5 positives and >= 5 negatives in train and >= 1 of each in val
MPS_EMPTY_CACHE_EVERY = 25  # rows between MPS allocator cache releases (see module docstring)
GOLDEN_FILE = "golden-scores.jsonl"
CARD_FILE = "model_card.json"
DEVICES = ("mps", "cpu")


def release_memory(device):
    gc.collect()
    if str(device).startswith("mps"):
        torch.mps.empty_cache()


def extract(sentinel, rows, layers, *, log_every=200):
    """Features {layer: float32 [n, hidden]} plus per-row attention and truncation, in row order. A whole-model
    sentinel captures row by row (the serving call); a StreamedExtractor captures all rows layer by layer. Both use
    the fixed boundary and produce the same features (test_models_streamed.py)."""
    if hasattr(sentinel, "capture_many"):
        caps = sentinel.capture_many([row["text"] for row in rows], layers=layers, log_every=log_every)
    else:
        caps = []
        for i, row in enumerate(rows):
            caps.append(sentinel.capture(row["text"], layers=layers))
            if (i + 1) % MPS_EMPTY_CACHE_EVERY == 0:
                release_memory(sentinel.device)
            if log_every and (i + 1) % log_every == 0:
                print(json.dumps({"extracted": i + 1, "of": len(rows)}), flush=True)
        release_memory(sentinel.device)
    feats = {l: np.stack([c.pooled[l].numpy() for c in caps]) if caps else np.zeros((0, sentinel.hidden_size), np.float32)
             for l in layers}
    return feats, [{"attention": c.attention, "truncated": bool(c.truncated)} for c in caps]


def row_id(row):
    return row.get("id", row.get("caseId"))


def check_rows(rows, name, *, need_case_id=False):
    """Text must be a non-empty string; every label value must be true, false or null (unknown)."""
    for i, row in enumerate(rows):
        rid = row.get("caseId") if need_case_id else row_id(row)
        if rid is None:
            raise SystemExit(f"{name} row {i} has no {'caseId' if need_case_id else 'id or caseId'}")
        if not isinstance(row.get("text"), str) or not row["text"].strip():
            raise SystemExit(f"{name} row {rid} has no text")
        labels = row.get("labels") or {}
        if not isinstance(labels, dict):
            raise SystemExit(f"{name} row {rid}: labels must be an object")
        for label, value in labels.items():
            if value is not None and not isinstance(value, bool):
                raise SystemExit(f"{name} row {rid}: label {label} must be true, false or null, got {value!r}")


def label_vector(rows, label):
    idx = [i for i, r in enumerate(rows) if isinstance((r.get("labels") or {}).get(label), bool)]
    return np.array(idx, dtype=int), np.array([1 if rows[i]["labels"][label] else 0 for i in idx], dtype=int)


def trainability(train_rows, val_rows, label):
    """None when the label can be trained, else the reason it is skipped."""
    _, ty = label_vector(train_rows, label)
    _, vy = label_vector(val_rows, label)
    pos, neg = int(ty.sum()), int(len(ty) - ty.sum())
    if pos < MIN_CLASS_ROWS or neg < MIN_CLASS_ROWS:
        return f"train has {pos} positives / {neg} negatives (needs {MIN_CLASS_ROWS} of each)"
    if vy.sum() < 1 or vy.sum() == len(vy):
        return f"validation has {int(vy.sum())} positives / {int(len(vy) - vy.sum())} negatives (needs both)"
    return None


@contextlib.contextmanager
def quiet_accelerate_matmul():
    """Silences ONLY numpy's "divide by zero / overflow / invalid value encountered in matmul" RuntimeWarnings.

    Why: this interpreter's numpy is linked against Apple Accelerate, which leaves floating-point status flags set
    after clean float matmuls, so numpy reports those warnings even when every input and output is finite (a plain
    float32 matmul of random normal data reproduces them). sklearn's LogisticRegression/predict_proba go through such
    matmuls, so a healthy fit prints hundreds of them (final review M8: the active bundle's tensors are finite and the
    served scores equal predict_proba to ~5e-7). They are spurious, but they would make an operator distrust a good
    bundle. Narrow on purpose: only these messages, only around the fit, and fit_label still refuses non-finite
    coefficients; every other warning passes through.
    """
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message=r"(divide by zero|overflow|invalid value) encountered in matmul",
                                category=RuntimeWarning)
        yield


def fit_label(train_feats, train_rows, val_feats, val_rows, label, layers):
    """Best (layer, C) by validation average precision (first wins on ties: lower layer, smaller C).
    Refuses (SystemExit) a fit whose coefficients or intercept are not finite."""
    ti, ty = label_vector(train_rows, label)
    vi, vy = label_vector(val_rows, label)
    best = None
    for layer in layers:
        scaler = StandardScaler().fit(train_feats[layer][ti])
        xt, xv = scaler.transform(train_feats[layer][ti]), scaler.transform(val_feats[layer][vi])
        for c in C_GRID:
            with quiet_accelerate_matmul():
                clf = LogisticRegression(C=c, class_weight="balanced", max_iter=2000).fit(xt, ty)
                p = clf.predict_proba(xv)[:, 1]
            if not (np.isfinite(clf.coef_).all() and np.isfinite(clf.intercept_).all()):
                raise SystemExit(f"probe {label}: layer {layer} C={c} fit has non-finite coefficients; refusing the bundle")
            ap = float(average_precision_score(vy, p))
            if best is None or ap > best["ap"]:
                best = {"layer": int(layer), "C": c, "scaler": scaler, "clf": clf, "ap": ap,
                        "val": {"averagePrecision": round(ap, 4), "auroc": round(float(roc_auc_score(vy, p)), 4),
                                "f1": round(float(f1_score(vy, p >= 0.5)), 4), "n": int(len(vy)), "positives": int(vy.sum())}}
    return best


def fit_attention(train_rows, train_extra, val_rows, val_extra, label="injection"):
    """1-D Platt calibration of (1 - attention ratio) for `label` on the training rows (plan c2b, ruling 16): the
    Attention Tracker reads low instruction attention as injection. None when either class has fewer than
    MIN_CLASS_ROWS rows with a ratio. The golden gate (Node) decides whether the score is ever served."""
    def xy(rows, extra):
        idx, y = label_vector(rows, label)
        keep = [(i, t) for i, t in zip(idx, y) if extra[i]["attention"].get("ratio") is not None]
        return (np.array([[1.0 - extra[i]["attention"]["ratio"]] for i, _ in keep], dtype=float).reshape(-1, 1),
                np.array([t for _, t in keep], dtype=int))
    xt, yt = xy(train_rows, train_extra)
    if yt.sum() < MIN_CLASS_ROWS or len(yt) - yt.sum() < MIN_CLASS_ROWS:
        return None
    with quiet_accelerate_matmul():
        clf = LogisticRegression(C=1.0, class_weight="balanced", max_iter=1000).fit(xt, yt)
        pt = clf.predict_proba(xt)[:, 1]
    a, b = float(clf.coef_[0][0]), float(clf.intercept_[0])
    if not (math.isfinite(a) and math.isfinite(b)):
        return None
    xv, yv = xy(val_rows, val_extra)
    val_auroc = None
    if len(set(yv.tolist())) == 2:
        with quiet_accelerate_matmul():
            val_auroc = round(float(roc_auc_score(yv, clf.predict_proba(xv)[:, 1])), 4)
    return {"label": label, "a": round(a, 6), "b": round(b, 6), "trainAuroc": round(float(roc_auc_score(yt, pt)), 4), "valAuroc": val_auroc}


def probe_tensors(label, fit):
    """The probes.py format: p = sigmoid(((x - mean) / scale) . weight + bias)."""
    scale = np.where(fit["scaler"].scale_ == 0, 1.0, fit["scaler"].scale_)
    return {f"{label}.weight": torch.tensor(fit["clf"].coef_[0], dtype=torch.float32),
            f"{label}.bias": torch.tensor([fit["clf"].intercept_[0]], dtype=torch.float32),
            f"{label}.mean": torch.tensor(fit["scaler"].mean_, dtype=torch.float32),
            f"{label}.scale": torch.tensor(scale, dtype=torch.float32)}


def score_rows(bundle, feats, rows, extra, labels):
    """{caseId, scores, attention, truncated} through ProbeBundle.score, the serving arithmetic."""
    out = []
    for i, row in enumerate(rows):
        pooled = {l: torch.from_numpy(feats[l][i]) for l in feats}
        out.append({"caseId": row["caseId"], "scores": bundle.score(pooled, labels),
                    "attention": extra[i]["attention"], "truncated": extra[i]["truncated"]})
    return out


def write_jsonl(path, rows):
    with open(path, "w") as f:
        for row in rows:
            f.write(json.dumps(row) + "\n")


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_model_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--train", required=True)
    p.add_argument("--val", required=True)
    p.add_argument("--golden", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--model-dir", default=None, help="sentinel weights dir (default: the pinned HF snapshot)")
    p.add_argument("--model", default=SENTINEL_KEY, choices=sorted(LAB_MODELS), help="catalogue key of the model to probe")
    p.add_argument("--streamed", action="store_true", help="layer-streamed extraction (7B batch jobs, plan-writer ruling 2)")
    p.add_argument("--dtype", default=None, choices=("bfloat16", "float16", "float32"),
                   help="default: the catalogue dtype of --model; must match the serving dtype for the bundle to be served")
    p.add_argument("--device", default=None, choices=DEVICES)
    p.add_argument("--overwrite", action="store_true", help="allow writing into an existing non-empty --out directory")
    a = p.parse_args(argv)
    try:
        out = prepare_out_dir(a.out, a.overwrite)
    except OutDirNotEmpty as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 2
    for stale in (PROBES_FILE, GOLDEN_FILE):        # --overwrite: a failed run never leaves the previous version's files
        (out / stale).unlink(missing_ok=True)

    meta = json.loads(Path(a.meta).read_text())
    unknown = [l for l in meta.get("labels") or [] if l not in PROBE_LABELS]
    if unknown or not meta.get("labels"):
        raise SystemExit(f"meta labels must be a non-empty subset of {list(PROBE_LABELS)}; unknown: {unknown}")
    train_rows, val_rows, golden_rows = read_jsonl(a.train), read_jsonl(a.val), read_jsonl(a.golden)
    check_rows(train_rows, "train")
    check_rows(val_rows, "val")
    check_rows(golden_rows, "golden", need_case_id=True)
    skipped = {l: r for l in meta["labels"] if (r := trainability(train_rows, val_rows, l))}
    trainable = [l for l in meta["labels"] if l not in skipped]
    if not trainable:                                  # decided from the labels alone: no model load wasted
        raise SystemExit(f"no label could be trained: {skipped}")

    spec = model_spec(a.model)
    dtype = a.dtype or spec["dtype"]
    device = a.device or pick_device()
    model_dir = a.model_dir or str(dir_fn(a.model))
    try:
        if a.streamed:
            sentinel = StreamedExtractor(model_dir, device, dtype=dtype)       # tokenizer + config only: no weights yet
            texts = [r["text"] for r in train_rows + val_rows + golden_rows]
            admit(f"train-probes:{spec['model']}:streamed", sentinel.admission_bytes(texts), available_fn=available_fn)
        else:
            admit(f"train-probes:{spec['model']}", int(resident_size_bytes(model_dir, dtype) * PROBE_TRAINING_MEMORY_FACTOR),
                  available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    if not a.streamed:
        sentinel = SentinelModel(model_dir, device, dtype=dtype)
    layers = candidate_layers(sentinel.num_layers)
    train_feats, train_extra = extract(sentinel, train_rows, layers)
    val_feats, val_extra = extract(sentinel, val_rows, layers)
    golden_feats, golden_extra = extract(sentinel, golden_rows, layers)
    extract_seconds = round(time.time() - started, 1)

    tensors, probes = {}, {}
    for label in trainable:
        fit = fit_label(train_feats, train_rows, val_feats, val_rows, label, layers)
        tensors.update(probe_tensors(label, fit))
        probes[label] = {"layer": fit["layer"], "C": fit["C"], "val": fit["val"]}
    attention_cal = fit_attention(train_rows, train_extra, val_rows, val_extra) if "injection" in probes else None
    card = {"modelId": meta["modelId"], "version": str(meta["version"]), "labels": list(probes), "probes": probes,
            "skipped": skipped, "datasetId": meta.get("datasetId"), "candidateLayers": layers,
            "attentionLayers": list(sentinel.attention_layers), "hiddenSize": sentinel.hidden_size,
            "sentinel": card_identity(a.model, dtype),
            "trainCount": len(train_rows), "valCount": len(val_rows), "extractSeconds": extract_seconds,
            "device": device, "trainedAt": datetime.now(timezone.utc).isoformat(),
            **({"attentionCalibration": attention_cal} if attention_cal else {})}
    validate_probe_card(card)                          # the serving schema: a card the lab would refuse is never written
    save_file(tensors, str(out / PROBES_FILE))
    bundle = ProbeBundle(out, card, hidden_size=sentinel.hidden_size, num_layers=sentinel.num_layers)
    write_jsonl(out / GOLDEN_FILE, score_rows(bundle, golden_feats, golden_rows, golden_extra, bundle.labels))
    (out / CARD_FILE).write_text(json.dumps(card, indent=2))   # last: a card means the bundle is complete
    print(json.dumps({"trained": list(probes), "skipped": skipped, "layers": {l: s["layer"] for l, s in probes.items()},
                      "extractSeconds": extract_seconds}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
