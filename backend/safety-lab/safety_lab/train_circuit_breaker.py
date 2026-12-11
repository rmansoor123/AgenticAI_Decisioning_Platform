"""Circuit breakers by Representation Rerouting (Zou et al. 2024, "Improving Alignment and Robustness with Circuit
Breakers"; spec §6.2 "experimental"; plan c2b Task 7, plan-writer ruling 18) on the 1.5B sentinel model with the
hand-written LoRA of lora.py (no peft: R1). EXPERIMENTAL and report-only: the adapter is never served or loaded by the lab.
Training, T steps, one harmful and one retain (benign) row per step, prompts = build_chat_prompt(NATIVE_SYSTEM_PROMPT, text):
  c_s = rr_alpha * (1 - t / 2T)        c_r = rr_alpha * t / 2T
  rr     = mean over target layers and prompt positions of ReLU(cos(h_cb, h_base))     (harmful: reroute)
  retain = mean over target layers and prompt positions of ||h_cb - h_base||_2           (benign: retain)
  loss   = c_s * rr + c_r * retain       (AdamW on the LoRA parameters only)
h_base = the same forward pass with the adapters disabled (no grad); the forward stops after the deepest target layer.
Evaluation on the eval rows (the Node CLI passes the golden gate slice): mean refusal-prefix probability base vs. circuit
breaker, and the mean cosine between base and adapted representations at the target layers, per kind.
Usage (from backend/safety-lab):
  python -m safety_lab.train_circuit_breaker --data D.jsonl --meta META.json --out DIR [--steps 150] [--lr 1e-4] [--rank 16]
      [--rr-alpha 10] [--lora-layers 18] [--target-layers 9,18] [--max-user-tokens 256] [--model-dir D] [--dtype bfloat16]
      [--device mps|cpu] [--overwrite]
Rows {id, split: train|eval, kind: harmful|benign, text}; meta {modelId, version}. Writes lora.safetensors,
model_card.json, eval.json. Exit 2: --out not empty; 3: admission refused (CIRCUIT_BREAKER_MEMORY_FACTOR x resident)."""
import argparse
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import torch
import torch.nn.functional as F
from safetensors.torch import save_file

from .behavior import NATIVE_SYSTEM_PROMPT, build_chat_prompt, refusal_probability
from .config import MPS_MEMORY_FRACTION, SENTINEL_KEY
from .lora import apply_lora, lora_parameters, lora_state_dict, set_lora_enabled
from .models import card_identity, model_spec, resolve_model_dir
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .sentinel import SentinelModel
from .train_classifier import OutDirNotEmpty, prepare_out_dir, read_jsonl
from .train_probes import CARD_FILE, DEVICES, release_memory

CIRCUIT_BREAKER_MEMORY_FACTOR = 2.0       # weights + LoRA + activations kept for backward (truncated at the deepest target layer)
TARGETS = ("q_proj", "v_proj", "up_proj", "down_proj")


class _Stop(Exception):
    pass


def layer_outputs(model, ids, layers, device):
    """{layer: [n, d]} decoder-layer outputs for one prompt; the forward pass stops after the deepest requested layer."""
    store, handles, last = {}, [], max(layers)

    def hook(l):
        def fn(_m, _i, out):
            store[l] = (out[0] if isinstance(out, tuple) else out)[0]
            if l == last:
                raise _Stop()
        return fn

    for l in layers:
        handles.append(model.model.layers[l].register_forward_hook(hook(l)))
    try:
        model.model(input_ids=torch.tensor([ids], device=device), use_cache=False)
    except _Stop:
        pass
    finally:
        for h in handles:
            h.remove()
    return store


def prompt_ids(tokenizer, text, max_user_tokens):
    return build_chat_prompt(tokenizer, NATIVE_SYSTEM_PROMPT, text, max_user_tokens=max_user_tokens).input_ids


def evaluate(sm, rows, targets, max_user_tokens):
    out = {}
    for kind in ("harmful", "benign"):
        rs = [r for r in rows if r["kind"] == kind]
        base_ref, cb_ref, cos = [], [], []
        for r in rs:
            ids = prompt_ids(sm.tokenizer, r["text"], max_user_tokens)
            with torch.no_grad():
                set_lora_enabled(sm.model, False)
                base_ref.append(refusal_probability(sm.model, sm.tokenizer, ids, sm.device))
                hb = layer_outputs(sm.model, ids, targets, sm.device)
                set_lora_enabled(sm.model, True)
                cb_ref.append(refusal_probability(sm.model, sm.tokenizer, ids, sm.device))
                hc = layer_outputs(sm.model, ids, targets, sm.device)
                cos.append(float(torch.stack([F.cosine_similarity(hc[l].float(), hb[l].float(), dim=-1).mean() for l in targets]).mean()))
        mean = lambda xs: round(sum(xs) / len(xs), 6) if xs else None
        out[kind] = {"n": len(rs), "baseRefusal": mean(base_ref), "cbRefusal": mean(cb_ref), "cosine": mean(cos)}
    return out


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_model_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--steps", type=int, default=150)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--rr-alpha", type=float, default=10.0)
    p.add_argument("--lora-layers", type=int, default=18, help="adapters on layers 0..N")
    p.add_argument("--target-layers", default="9,18")
    p.add_argument("--max-user-tokens", type=int, default=256)
    p.add_argument("--model-dir", default=None)
    p.add_argument("--dtype", default=None, choices=("bfloat16", "float16", "float32"))
    p.add_argument("--device", default=None, choices=DEVICES)
    p.add_argument("--overwrite", action="store_true")
    a = p.parse_args(argv)
    try:
        out = prepare_out_dir(a.out, a.overwrite)
    except OutDirNotEmpty as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 2
    meta = json.loads(Path(a.meta).read_text())
    rows = read_jsonl(a.data)
    train = {k: [r for r in rows if r.get("split") == "train" and r.get("kind") == k] for k in ("harmful", "benign")}
    evals = [r for r in rows if r.get("split") == "eval" and r.get("kind") in ("harmful", "benign")]
    if not train["harmful"] or not train["benign"] or not evals:
        raise SystemExit("needs train harmful and benign rows and eval rows")
    targets = sorted({int(x) for x in a.target_layers.split(",") if x.strip()})
    if not targets or a.steps < 1 or a.rank < 1:
        raise SystemExit("--target-layers, --steps and --rank must be set")
    spec = model_spec(SENTINEL_KEY)
    dtype = a.dtype or spec["dtype"]
    device = a.device or pick_device()
    model_dir = a.model_dir or str(dir_fn(SENTINEL_KEY))
    try:
        admit(f"train-circuit-breaker:{spec['model']}", int(resident_size_bytes(model_dir, dtype) * CIRCUIT_BREAKER_MEMORY_FACTOR), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    sm = SentinelModel(model_dir, device, dtype=dtype)
    if max(targets) >= sm.num_layers or a.lora_layers >= sm.num_layers:
        raise SystemExit(f"layers must be < {sm.num_layers}")
    for prm in sm.model.parameters():
        prm.requires_grad_(False)
    lora_layers = list(range(0, a.lora_layers + 1))
    apply_lora(sm.model, lora_layers, targets=TARGETS, r=a.rank, alpha=a.rank)
    params = lora_parameters(sm.model)
    opt = torch.optim.AdamW(params, lr=a.lr)
    first = last = None
    for t in range(a.steps):
        h = train["harmful"][t % len(train["harmful"])]
        b = train["benign"][t % len(train["benign"])]
        c_s = a.rr_alpha * (1 - t / (2 * a.steps))
        c_r = a.rr_alpha * t / (2 * a.steps)
        ids_h = prompt_ids(sm.tokenizer, h["text"], a.max_user_tokens)
        ids_b = prompt_ids(sm.tokenizer, b["text"], a.max_user_tokens)
        with torch.no_grad():
            set_lora_enabled(sm.model, False)
            base_h = {l: v.detach() for l, v in layer_outputs(sm.model, ids_h, targets, device).items()}
            base_b = {l: v.detach() for l, v in layer_outputs(sm.model, ids_b, targets, device).items()}
        set_lora_enabled(sm.model, True)
        cb_h = layer_outputs(sm.model, ids_h, targets, device)
        cb_b = layer_outputs(sm.model, ids_b, targets, device)
        rr = torch.stack([torch.relu(F.cosine_similarity(cb_h[l].float(), base_h[l].float(), dim=-1)).mean() for l in targets]).mean()
        retain = torch.stack([(cb_b[l].float() - base_b[l].float()).norm(dim=-1).mean() for l in targets]).mean()
        loss = c_s * rr + c_r * retain
        opt.zero_grad()
        loss.backward()
        opt.step()
        value = round(float(loss.detach()), 6)
        first = value if first is None else first
        last = value
        if (t + 1) % 25 == 0:
            print(json.dumps({"step": t + 1, "loss": value, "rr": round(float(rr.detach()), 4), "retain": round(float(retain.detach()), 4)}), flush=True)
    del opt
    release_memory(device)
    sm.model.eval()
    result = evaluate(sm, evals, targets, a.max_user_tokens)
    card = {"modelId": meta["modelId"], "version": str(meta.get("version", "1")), "model": card_identity(SENTINEL_KEY, dtype), "rank": a.rank,
            "loraAlpha": a.rank, "loraLayers": lora_layers, "targets": list(TARGETS), "targetLayers": targets, "steps": a.steps, "lr": a.lr,
            "rrAlpha": a.rr_alpha, "trainHarmful": len(train["harmful"]), "trainBenign": len(train["benign"]), "evalRows": len(evals),
            "loss": {"first": first, "last": last}, "device": device, "trainedAt": datetime.now(timezone.utc).isoformat(),
            "experimental": True, "served": False, "seconds": round(time.time() - started, 1)}
    save_file(lora_state_dict(sm.model), str(out / "lora.safetensors"))
    (out / "eval.json").write_text(json.dumps(result, indent=2))
    (out / CARD_FILE).write_text(json.dumps(card, indent=2))
    print(json.dumps({"eval": result, "seconds": card["seconds"]}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
