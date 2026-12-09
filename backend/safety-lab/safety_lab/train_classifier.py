"""Fine-tune ModernBERT-base as the multi-label constitutional classifier (spec §5.3) on Apple MPS.
Plain PyTorch loop (no peft/accelerate). Labels a record does not mention are masked out of the loss, so a
record generated for one policy never teaches the model anything about the others. The base-model load is
admitted at 5x its weights (weights + grads + two AdamW moments + activations), spec §6.5.
Usage (from backend/safety-lab):
  python -m safety_lab.train_classifier --train T.jsonl --val V.jsonl --meta META.json --out DIR [--epochs 3] [--overwrite]
--out must be missing or empty unless --overwrite is given (exit 2 otherwise), so a run never mixes into another
version's files; with --overwrite the old model_card.json is removed first, so a failed run cannot leave a card that
describes weights it did not write.
"""
import argparse
import json
import math
import random
import time
from datetime import datetime, timezone
from pathlib import Path

import torch
from huggingface_hub import snapshot_download
from transformers import AutoModelForSequenceClassification, AutoTokenizer

from .config import CLASSIFIER_BASE_MODEL, CLASSIFIER_BASE_REVISION, MPS_MEMORY_FRACTION
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, weights_size_bytes

TRAINING_MEMORY_FACTOR = 5


class OutDirNotEmpty(Exception):
    def __init__(self, out):
        super().__init__(f"output directory {out} exists and is not empty; pass --overwrite to write into it")
        self.out = str(out)

    def as_dict(self):
        return {"error": "out_dir_not_empty", "out": self.out, "message": str(self)}


def prepare_out_dir(out, overwrite):
    out = Path(out)
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        if not overwrite or not out.is_dir():
            raise OutDirNotEmpty(out)
        (out / "model_card.json").unlink(missing_ok=True)
    return out


def read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def encode_targets(records, labels):
    """Multi-label targets plus a loss mask. A label the record does not mention, or mentions as None (unknown),
    is masked out; any other non-bool value is a data error and raises rather than being coerced."""
    index = {label: i for i, label in enumerate(labels)}
    y = torch.zeros(len(records), len(labels))
    mask = torch.zeros(len(records), len(labels))
    for r, rec in enumerate(records):
        for label, value in rec["labels"].items():
            if label not in index or value is None:
                continue
            if not isinstance(value, bool):
                raise ValueError(f"record {r}: label {label} must be true, false or null, got {value!r}")
            y[r, index[label]] = 1.0 if value else 0.0
            mask[r, index[label]] = 1.0
    return y, mask


# MPS caches one buffer set per tensor shape; bucketing sequence lengths and releasing the cache
# periodically keeps driver memory bounded (unbucketed padding OOMed at the 0.45 fraction cap).
PAD_MULTIPLE = 64
MPS_EMPTY_CACHE_EVERY = 25


def masked_bce(logits, targets, mask, pos_weight=None):
    loss = torch.nn.functional.binary_cross_entropy_with_logits(logits, targets, reduction="none", pos_weight=pos_weight)
    return (loss * mask).sum() / mask.sum().clamp(min=1.0)


def label_pos_weight(y, mask, cap=10.0):
    pos = (y * mask).sum(0)
    neg = ((1 - y) * mask).sum(0)
    return torch.where(pos > 0, (neg / pos.clamp(min=1.0)).clamp(1.0, cap), torch.ones_like(pos))


def resolve_base(base, revision):
    if Path(base).is_dir():
        return str(base)
    return snapshot_download(base, revision=revision or None, allow_patterns=["*.json", "model.safetensors"])


def evaluate(model, tok, texts, y, mask, device, max_tokens, batch_size):
    model.eval()
    total, batches, correct, counted = 0.0, 0, 0.0, 0.0
    with torch.inference_mode():
        for s in range(0, len(texts), batch_size):
            enc = tok(texts[s:s + batch_size], padding=True, truncation=True, max_length=max_tokens, return_tensors="pt").to(device)
            logits = model(**enc).logits.float()
            yb, mb = y[s:s + batch_size].to(device), mask[s:s + batch_size].to(device)
            total += float(masked_bce(logits, yb, mb))
            batches += 1
            pred = (torch.sigmoid(logits) >= 0.5).float()
            correct += float(((pred == yb).float() * mb).sum())
            counted += float(mb.sum())
    model.train()
    return {"loss": total / max(1, batches), "accuracy": correct / counted if counted else None}


def train(args, *, available_fn=available_memory_bytes):
    out = prepare_out_dir(args.out, args.overwrite)
    meta = json.loads(Path(args.meta).read_text())
    labels = list(meta["labels"])
    if not labels:
        raise ValueError("meta.labels is empty")
    train_recs, val_recs = read_jsonl(args.train), read_jsonl(args.val)
    if not train_recs or not val_recs:
        raise ValueError("training and validation sets must both be non-empty")
    device = args.device or pick_device()
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    random.seed(args.seed)
    torch.manual_seed(args.seed)
    base_dir = resolve_base(args.base, args.revision)
    admit(f"train:{args.base}", weights_size_bytes(base_dir) * TRAINING_MEMORY_FACTOR, available_fn=available_fn)

    tok = AutoTokenizer.from_pretrained(base_dir)
    model = AutoModelForSequenceClassification.from_pretrained(
        base_dir, num_labels=len(labels), id2label=dict(enumerate(labels)), label2id={l: i for i, l in enumerate(labels)},
        problem_type="multi_label_classification", reference_compile=False).to(device)
    texts, vtexts = [r["text"] for r in train_recs], [r["text"] for r in val_recs]
    y, mask = encode_targets(train_recs, labels)
    vy, vmask = encode_targets(val_recs, labels)
    pos_weight = label_pos_weight(y, mask).to(device)

    steps_per_epoch = math.ceil(len(texts) / args.batch_size)
    total_steps = steps_per_epoch * args.epochs
    if args.max_steps > 0:
        total_steps = min(total_steps, args.max_steps)
    warmup = max(1, int(0.06 * total_steps))
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: (s + 1) / warmup if s < warmup else max(0.0, (total_steps - s) / max(1, total_steps - warmup)))

    # The tokenizer requires max_length to be a multiple of pad_to_multiple_of.
    pad_multiple = PAD_MULTIPLE if args.max_tokens % PAD_MULTIPLE == 0 else None
    history, best, step, started = [], None, 0, time.time()
    order = list(range(len(texts)))
    model.train()
    for epoch in range(args.epochs):
        random.shuffle(order)
        for s in range(0, len(order), args.batch_size):
            if step >= total_steps:
                break
            ids = order[s:s + args.batch_size]
            enc = tok([texts[i] for i in ids], padding=True, pad_to_multiple_of=pad_multiple, truncation=True, max_length=args.max_tokens, return_tensors="pt").to(device)
            loss = masked_bce(model(**enc).logits.float(), y[ids].to(device), mask[ids].to(device), pos_weight)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            step += 1
            if str(device).startswith("mps") and step % MPS_EMPTY_CACHE_EVERY == 0:
                torch.mps.empty_cache()
        val = evaluate(model, tok, vtexts, vy, vmask, device, args.max_tokens, args.batch_size)
        history.append({"epoch": epoch + 1, "step": step, "valLoss": val["loss"], "valAccuracy": val["accuracy"]})
        print(json.dumps({"event": "epoch", **history[-1]}), flush=True)
        if best is None or val["loss"] < best["valLoss"]:
            best = history[-1]
            out.mkdir(parents=True, exist_ok=True)
            model.save_pretrained(out)
            tok.save_pretrained(out)
        if step >= total_steps:
            break

    card = {"modelId": meta["modelId"], "version": str(meta["version"]), "labels": labels,
            "constitutionHashes": meta.get("constitutionHashes", {}), "datasetId": meta.get("datasetId"),
            "baseModel": str(args.base), "baseRevision": args.revision or None, "device": device, "epochs": args.epochs,
            "steps": step, "bestEpoch": best["epoch"], "valLoss": best["valLoss"], "valAccuracy": best["valAccuracy"],
            "trainCount": len(texts), "valCount": len(vtexts), "history": history,
            "trainedAt": datetime.now(timezone.utc).isoformat(), "trainingSeconds": round(time.time() - started, 1)}
    (out / "model_card.json").write_text(json.dumps(card, indent=2))
    return card


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--train", required=True)
    p.add_argument("--val", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--base", default=CLASSIFIER_BASE_MODEL)
    p.add_argument("--revision", default=CLASSIFIER_BASE_REVISION)
    p.add_argument("--epochs", type=int, default=3)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--lr", type=float, default=3e-5)
    p.add_argument("--max-tokens", type=int, default=256)
    p.add_argument("--max-steps", type=int, default=0)
    p.add_argument("--seed", type=int, default=13)
    p.add_argument("--device", default=None)
    p.add_argument("--overwrite", action="store_true", help="allow writing into an existing non-empty --out directory")
    return p


def main(argv=None, *, available_fn=available_memory_bytes):
    args = parser().parse_args(argv)
    try:
        card = train(args, available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    except OutDirNotEmpty as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 2
    print(json.dumps({"event": "done", "modelId": card["modelId"], "valLoss": card["valLoss"], "steps": card["steps"]}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
