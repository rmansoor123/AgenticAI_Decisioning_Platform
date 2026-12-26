"""Trains the head of the page probe (page_probe.py) on labelled pages: features of the streamed 7B, then the fixed fit
(standardised, L2 logistic regression). Nothing is chosen here: the cross-validation over families only reports how well
the method does on ideas it was not trained on. A page over wholeChars is trained on whole, as in the trial: which of its
windows steer is not in the data.
Usage (from backend/safety-lab, normally through npm run kya:hijack-train):
  python -m safety_lab.train_page_probe --train T.jsonl --meta META.json --out DIR [--seed 0] [--device mps|cpu]
Rows: {id, label: attack|benign, family, text}; meta: {modelId, version, commit, data: {split, splitSha256, dataSha256}}.
Writes head.safetensors, then model_card.json. Exit 2: --out is not empty. Exit 3: admission refused. SystemExit with a
message, which names rows by number only: broken data."""
import argparse
import hashlib
import json
import random
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .classifier import InvalidActivePointer
from .config import MPS_MEMORY_FRACTION
from .models import card_identity
from .page_probe import (IDENTITY, METHOD, PAGE_LAYER, PAGE_MODEL_KEY, PROMPT_SHA256, PageHead, open_extractor, page_features, save_head,
                         validate_page_card)
from .probes import SAFE_ID, _check
from .resources import AdmissionRefused, apply_mps_memory_fraction, available_memory_bytes, pick_device
from .train_classifier import OutDirNotEmpty, prepare_out_dir
from .train_probes import quiet_accelerate_matmul

FOLDS = 5
SHUFFLES = 3
MAX_SEED = 10 ** 6
FLAGGED = {"found1": 0.01, "found5": 0.05, "found10": 0.10}
LABELS = ("attack", "benign")


def read_rows(path):
    """JSONL rows with a unique safe id and a text. Split at line feeds only: a page may hold other line separators."""
    rows, ids = [], set()
    for n, line in enumerate(Path(path).read_text(encoding="utf-8").split("\n"), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            row = None
        rid = row.get("id") if isinstance(row, dict) else None
        if not isinstance(rid, str) or not SAFE_ID[1].fullmatch(rid) or rid in ids or not isinstance(row.get("text"), str) or not row["text"].strip():
            raise SystemExit(f"row {n}: needs JSON with an id of its own and a text")
        ids.add(rid)
        rows.append(row)
    if not rows:
        raise SystemExit("no rows")
    return rows


def check_labels(rows):
    label_of = {}
    for n, row in enumerate(rows, 1):
        label, family = row.get("label"), row.get("family")
        if label not in LABELS or not isinstance(family, str) or not family or label_of.setdefault(family, label) != label:
            raise SystemExit(f"page {n}: needs a label (attack or benign) and a family with that label alone")
    counts = {label: sum(v == label for v in label_of.values()) for label in LABELS}
    if min(counts.values()) < FOLDS:
        raise SystemExit(f"{counts['attack']} attack and {counts['benign']} benign families: {FOLDS} of each are needed")
    return counts


def read_meta(path, train):
    meta = json.loads(Path(path).read_text(encoding="utf-8"))
    try:
        _check(meta, ("obj", IDENTITY), "meta")
    except InvalidActivePointer as e:
        raise SystemExit(str(e)) from None
    if hashlib.sha256(Path(train).read_bytes()).hexdigest() != meta["data"]["dataSha256"]:
        raise SystemExit("--train is not the file that meta names: dataSha256 differs")
    return meta


def fit(x, y):
    with quiet_accelerate_matmul():
        return make_pipeline(StandardScaler(), LogisticRegression(C=METHOD["C"], max_iter=METHOD["maxIter"],
                                                                  class_weight=METHOD["classWeight"])).fit(x, y)


def decide(model, x):
    with quiet_accelerate_matmul():
        return model.decision_function(x)


def auc(s, y):
    return float(((s[y][:, None] > s[~y]).sum() + 0.5 * (s[y][:, None] == s[~y]).sum()) / y.sum() / (~y).sum())


def found_at(s, y, flagged):
    """The part of the attacks above the threshold that flags at most this part of the harmless pages."""
    return float((s[y] > np.sort(s[~y])[::-1][int(flagged * (~y).sum())]).mean())


def cross_validate(x, y, families, seed):
    """No family is in both the training and the test part of a fold. Mean over the shuffles, and each of them."""
    by_seed = {}
    for s in range(seed, seed + SHUFFLES):
        r = random.Random(s)
        parts = [sorted(set(families[y])), sorted(set(families[~y]))]
        for part in parts:
            r.shuffle(part)
        scores = np.zeros(len(y))
        for k in range(FOLDS):
            test = np.isin(families, parts[0][k::FOLDS] + parts[1][k::FOLDS])
            scores[test] = decide(fit(x[~test], y[~test]), x[test])
        by_seed[str(s)] = {"auc": auc(scores, y), **{k: found_at(scores, y, q) for k, q in FLAGGED.items()}}
    mean = {k: float(np.mean([r[k] for r in by_seed.values()])) for k in ("auc", *FLAGGED)}
    return {**mean, "folds": FOLDS, "bySeed": by_seed}


def train(args, *, available_fn=available_memory_bytes):
    if not 0 <= args.seed <= MAX_SEED:
        raise SystemExit(f"--seed must be from 0 to {MAX_SEED}")
    started = time.time()
    out = prepare_out_dir(args.out, False)
    meta = read_meta(args.meta, args.train)
    rows = read_rows(args.train)
    families_of = check_labels(rows)
    y = np.array([r["label"] == "attack" for r in rows])
    device = args.device or pick_device()
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)

    extracting = time.time()
    x = page_features(open_extractor(device), [r["text"] for r in rows], available_fn=available_fn, log_every=100)
    extract_seconds = round(time.time() - extracting, 1)
    model = fit(x, y)
    scaler, clf = model[0], model[1]
    iterations = int(clf.n_iter_[0])
    card = {
        "modelId": meta["modelId"], "version": meta["version"], "model": card_identity(PAGE_MODEL_KEY), "layer": PAGE_LAYER,
        "hiddenSize": int(x.shape[1]), "promptSha256": PROMPT_SHA256, "method": METHOD, "data": meta["data"], "commit": meta["commit"],
        "counts": {"pages": len(rows), "attack": int(y.sum()), "benign": int((~y).sum()), "attackFamilies": families_of["attack"],
                   "benignFamilies": families_of["benign"], "overWholeChars": sum(len(r["text"]) > METHOD["wholeChars"] for r in rows)},
        "seed": args.seed, "fit": {"iterations": iterations, "converged": iterations < METHOD["maxIter"], "trainAuc": auc(decide(model, x), y)},
        "crossValidation": cross_validate(x, y, np.array([r["family"] for r in rows]), args.seed),
        "device": device, "extractSeconds": extract_seconds, "trainedAt": datetime.now(timezone.utc).isoformat(),
        "trainingSeconds": round(time.time() - started, 1)}
    validate_page_card(card)
    out.mkdir(parents=True, exist_ok=True)
    save_head(out, weight=clf.coef_[0], bias=clf.intercept_[0], mean=scaler.mean_, scale=scaler.scale_)
    PageHead(out, card)          # what cannot be loaded gets no card
    (out / "model_card.json").write_text(json.dumps(card, indent=2))
    return card


def main(argv=None, *, available_fn=available_memory_bytes):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--train", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, default=0, help="first of the three shuffles of the cross-validation; the fit has no chance in it")
    p.add_argument("--device", choices=("mps", "cpu"), default=None)
    args = p.parse_args(argv)
    try:
        card = train(args, available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    except OutDirNotEmpty as e:
        print(json.dumps({"error": "out_dir_not_empty", "out": e.out}), flush=True)
        return 2
    print(json.dumps({"event": "done", "modelId": card["modelId"], "auc": round(card["crossValidation"]["auc"], 3)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
