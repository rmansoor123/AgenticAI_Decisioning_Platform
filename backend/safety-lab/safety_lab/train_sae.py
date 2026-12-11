"""Train a TopK sparse autoencoder on the sentinel's residual stream (spec §6.2; amendment 2026-12-08; plan c2b Task 1,
plan-writer ruling 17). One admission-checked sentinel load (1.5 x resident) captures, for every text, the residual
stream at --layer over the data span of the sentinel envelope (SentinelModel.capture with the fixed boundary: the
distribution the lab serves), into a float16 memmap (at most --max-tokens rows). The sentinel is then released and
the SAE trains (Adam, MSE + AuxK on dead latents, decoder columns renormalised every step) on 98% of the tokens; 2% are
held out for FVU. Tokens whose norm exceeds 10x the median are dropped (counted in outlierTokens). Afterwards every token
is encoded once to collect each feature's frequency and its 10 top-activating contexts (12 tokens before, the token
in «», 4 after). Inputs:
  --texts T.jsonl      {id, text} domain rows prepared by the Node pipeline (golden and evaluation overlaps removed)
  --wikitext           also read the pinned wikitext-103 validation + test parquet files from the HF cache
  --corpus-files a,b   extra parquet files with a `text` column (tests use this)
Usage (from backend/safety-lab):
  python -m safety_lab.train_sae --texts T --meta META --out DIR [--wikitext] [--corpus-files ...] [--layer 14]
      [--expansion 8] [--k 32] [--max-tokens 600000] [--epochs 2] [--batch 4096] [--lr 2e-4] [--model-dir D]
      [--dtype bfloat16] [--device mps|cpu] [--overwrite] [--keep-acts]
meta {modelId, version, datasetId}. Writes sae.safetensors, model_card.json, contexts.jsonl. Exit 2: --out not empty;
3: admission refused."""
import argparse
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import torch
from safetensors.torch import save_file

from .config import MPS_MEMORY_FRACTION, PROBE_TRAINING_MEMORY_FACTOR, SENTINEL_KEY
from .models import card_identity, model_spec, resolve_model_dir
from .resources import AdmissionRefused, admit, apply_mps_memory_fraction, available_memory_bytes, pick_device, resident_size_bytes
from .sae import CONTEXTS_FILE, SAE_FILE, TopKSAE, validate_sae_card
from .sentinel import ADDED_TOKEN_REFUSAL, SentinelModel
from .train_classifier import OutDirNotEmpty, prepare_out_dir, read_jsonl
from .train_probes import CARD_FILE, DEVICES, release_memory

WIKITEXT = {"repo": "Salesforce/wikitext", "revision": "b08601e04326c79dfdd32d625aee71d232d685c3",
            "files": ("wikitext-103-raw-v1/validation-00000-of-00001.parquet", "wikitext-103-raw-v1/test-00000-of-00001.parquet")}
ACTS_FILE = "acts.f16.npy"
AUX_K = 256
AUX_ALPHA = 1 / 32
DEAD_TOKENS = 200_000            # a latent unused for this many training tokens counts as dead
OUTLIER_FACTOR = 10.0
EVAL_FRACTION = 0.02
TOP_CONTEXTS = 10
CHUNK_CHARS = 1500


def wikitext_files():
    from huggingface_hub import hf_hub_download
    return [hf_hub_download(WIKITEXT["repo"], f, repo_type="dataset", revision=WIKITEXT["revision"]) for f in WIKITEXT["files"]]


def corpus_texts(files, chunk_chars=CHUNK_CHARS):
    """Paragraph chunks (<= chunk_chars) from parquet files with a `text` column; empty lines are dropped."""
    import pyarrow.parquet as pq
    out, cur = [], ""
    for f in files:
        for line in pq.read_table(str(f), columns=["text"]).column("text").to_pylist():
            line = (line or "").strip()
            if not line:
                continue
            if cur and len(cur) + len(line) + 1 > chunk_chars:
                out.append(cur)
                cur = ""
            cur = f"{cur} {line}".strip()
    if cur:
        out.append(cur)
    return out


def capture_tokens(sentinel, texts, layer, max_tokens, acts_path):
    mm = np.lib.format.open_memmap(str(acts_path), mode="w+", dtype=np.float16, shape=(max_tokens, sentinel.hidden_size))
    tokens, index, n, refused = [], [], 0, 0
    for i, text in enumerate(texts):
        if n >= max_tokens:
            break
        try:
            cap = sentinel.capture(text, layers=[layer], attention=False, keep_tokens=True)
        except RuntimeError as e:
            if not str(e).startswith(ADDED_TOKEN_REFUSAL):
                raise
            refused += 1          # text carries added-token ids (plan F15): skipped and counted, never fatal
            continue
        states = cap.token_states[layer]
        take = min(states.shape[0], max_tokens - n)
        mm[n:n + take] = states[:take].numpy().astype(np.float16)
        index.extend((len(tokens), p) for p in range(take))
        tokens.append(cap.tokens[:take])
        n += take
        if (i + 1) % 25 == 0:
            release_memory(sentinel.device)
    mm.flush()
    return mm, n, tokens, index, refused


def batches(indices, size, rng=None):
    order = rng.permutation(indices) if rng is not None else indices
    for i in range(0, len(order), size):
        yield np.sort(order[i:i + size])


def train(mm, train_idx, eval_idx, *, d_sae, k, epochs, batch, lr, scale, device, log=print):
    d = mm.shape[1]
    sae = TopKSAE(d, d_sae, k).to(device)
    opt = torch.optim.Adam(sae.parameters(), lr=lr)
    rng = np.random.default_rng(0)
    last_fired = torch.zeros(d_sae, dtype=torch.long)
    ever_fired = torch.zeros(d_sae, dtype=torch.bool)   # whole-run activation record: keeps the dead metric honest on short runs
    dead_batches = max(1, DEAD_TOKENS // batch)
    step = 0
    for epoch in range(epochs):
        for idx in batches(train_idx, batch, rng):
            x = torch.from_numpy(mm[idx].astype(np.float32)).to(device) / scale
            acts = torch.relu(sae.pre(x))
            vals, ind = acts.topk(min(k, d_sae), dim=-1)
            z = torch.zeros_like(acts).scatter(-1, ind, vals)
            err = x - sae.decode(z)
            loss = err.pow(2).sum(-1).mean()
            fired = (z > 0).any(0).cpu()
            last_fired[fired] = step
            ever_fired |= fired
            dead = (step - last_fired) > dead_batches
            if step > dead_batches and dead.any():
                dmask = dead.to(device)
                dacts = acts[:, dmask]
                av, ai = dacts.topk(min(AUX_K, int(dead.sum())), dim=-1)
                z_aux = torch.zeros_like(dacts).scatter(-1, ai, av)
                aux = (err.detach() - z_aux @ sae.W_dec[:, dmask].t()).pow(2).sum(-1).mean()
                loss = loss + AUX_ALPHA * aux
            opt.zero_grad()
            loss.backward()
            opt.step()
            sae.normalize_decoder()
            step += 1
        log(json.dumps({"epoch": epoch + 1, "steps": step, "loss": round(float(loss.detach()), 6)}))
    # Dead = unused for DEAD_TOKENS (the window) once the run is longer than the window; a latent that NEVER fired in the whole
    # run is dead whatever the run length. On a short run (<= dead_batches steps) the window cannot be judged, so the metric is
    # the never-fired fraction instead of a vacuous 0.0 (final review minor 1; the floor in the Node gate is unchanged).
    never_fired = float((~ever_fired).float().mean())
    windowed = float(((step - last_fired) > dead_batches).float().mean()) if step > dead_batches else 0.0
    dead_fraction = max(windowed, never_fired)
    with torch.no_grad():
        se = tot = 0.0
        mean = torch.from_numpy(mm[eval_idx].astype(np.float32)).mean(0).to(device) / scale if len(eval_idx) else None
        for idx in batches(eval_idx, batch):
            x = torch.from_numpy(mm[idx].astype(np.float32)).to(device) / scale
            x_hat, _ = sae(x)
            se += float((x - x_hat).pow(2).sum())
            tot += float((x - mean).pow(2).sum())
    fvu = se / tot if tot > 0 else 0.0
    return sae, {"fvu": round(fvu, 6), "deadFraction": round(dead_fraction, 6), "l0": float(k),
                 "mse": round(se / max(1, len(eval_idx)), 6)}


def contexts(sae, mm, keep_idx, index, tokens, *, scale, device, batch):
    d_sae = sae.d_sae
    top_v = torch.full((TOP_CONTEXTS, d_sae), -1.0)
    top_i = torch.full((TOP_CONTEXTS, d_sae), -1, dtype=torch.long)    # token row ids of the current top contexts
    freq = torch.zeros(d_sae)
    with torch.no_grad():
        for idx in batches(keep_idx, batch):
            z = sae.encode(torch.from_numpy(mm[idx].astype(np.float32)).to(device) / scale).cpu()
            freq += (z > 0).float().sum(0)
            vals = torch.cat([top_v, z])
            best = vals.topk(TOP_CONTEXTS, dim=0)
            # map the winners back without an int64 [batch, d_sae] id matrix: < TOP_CONTEXTS is a previous winner,
            # otherwise the winner is row (index - TOP_CONTEXTS) of this batch
            from_batch = best.indices >= TOP_CONTEXTS
            batch_ids = torch.from_numpy(idx).long()[(best.indices - TOP_CONTEXTS).clamp_min(0)]
            top_i = torch.where(from_batch, batch_ids, top_i.gather(0, best.indices.clamp_max(TOP_CONTEXTS - 1)))
            top_v = best.values
    freq /= max(1, len(keep_idx))
    lines = []
    for f in range(d_sae):
        if freq[f] <= 0:
            continue
        examples = []
        for v, t in zip(top_v[:, f].tolist(), top_i[:, f].tolist()):
            if t < 0 or v <= 0:
                continue
            row, pos = index[t]
            toks = tokens[row]
            text = "".join(toks[max(0, pos - 12):pos]) + "«" + toks[pos] + "»" + "".join(toks[pos + 1:pos + 5])
            examples.append({"text": text[:400], "activation": round(v, 4)})
        lines.append(json.dumps({"feature": f, "frequency": round(float(freq[f]), 6), "maxActivation": round(float(top_v[0, f]), 4), "examples": examples}))
    return lines


def main(argv=None, *, available_fn=available_memory_bytes, dir_fn=resolve_model_dir):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--texts", required=True)
    p.add_argument("--meta", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--wikitext", action="store_true")
    p.add_argument("--corpus-files", default="")
    p.add_argument("--layer", type=int, default=14)
    p.add_argument("--expansion", type=int, default=8)
    p.add_argument("--k", type=int, default=32)
    p.add_argument("--max-tokens", type=int, default=600_000)
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--batch", type=int, default=4096)
    p.add_argument("--lr", type=float, default=2e-4)
    p.add_argument("--model-dir", default=None)
    p.add_argument("--dtype", default=None, choices=("bfloat16", "float16", "float32"))
    p.add_argument("--device", default=None, choices=DEVICES)
    p.add_argument("--overwrite", action="store_true")
    p.add_argument("--keep-acts", action="store_true", help="keep the activation memmap (debugging); default: deleted")
    a = p.parse_args(argv)
    try:
        out = prepare_out_dir(a.out, a.overwrite)
    except OutDirNotEmpty as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 2
    meta = json.loads(Path(a.meta).read_text())
    domain = [r["text"] for r in read_jsonl(a.texts) if isinstance(r.get("text"), str) and r["text"].strip()]
    files = [f for f in a.corpus_files.split(",") if f] + (wikitext_files() if a.wikitext else [])
    corpus = corpus_texts(files) if files else []
    texts = domain + corpus
    if not texts:
        raise SystemExit("no training text")
    if a.k < 1 or a.expansion < 1 or a.max_tokens < 100:
        raise SystemExit("--k and --expansion must be >= 1 and --max-tokens >= 100")
    spec = model_spec(SENTINEL_KEY)
    dtype = a.dtype or spec["dtype"]
    device = a.device or pick_device()
    model_dir = a.model_dir or str(dir_fn(SENTINEL_KEY))
    try:
        admit(f"train-sae:{spec['model']}", int(resident_size_bytes(model_dir, dtype) * PROBE_TRAINING_MEMORY_FACTOR), available_fn=available_fn)
    except AdmissionRefused as e:
        print(json.dumps(e.as_dict()), flush=True)
        return 3
    apply_mps_memory_fraction(MPS_MEMORY_FRACTION, device=device)
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    sentinel = SentinelModel(model_dir, device, dtype=dtype)
    if not 0 <= a.layer < sentinel.num_layers:
        raise SystemExit(f"--layer {a.layer} is outside the sentinel's {sentinel.num_layers} layers")
    hidden = sentinel.hidden_size
    acts_path = out / ACTS_FILE
    mm, n, tokens, index, refused = capture_tokens(sentinel, texts, a.layer, a.max_tokens, acts_path)
    del sentinel
    release_memory(device)
    norms = np.concatenate([np.linalg.norm(mm[i:min(i + 65536, n)].astype(np.float32), axis=1) for i in range(0, n, 65536)]) if n else np.zeros(0)
    median = float(np.median(norms)) if n else 1.0
    keep = np.nonzero(norms <= OUTLIER_FACTOR * median)[0]
    scale = float(norms[keep].mean() / math.sqrt(hidden)) if len(keep) else 1.0
    rng = np.random.default_rng(0)
    shuffled = rng.permutation(keep)
    n_eval = max(1, int(len(shuffled) * EVAL_FRACTION))
    eval_idx, train_idx = np.sort(shuffled[:n_eval]), shuffled[n_eval:]
    sae, metrics = train(mm, train_idx, eval_idx, d_sae=hidden * a.expansion, k=a.k, epochs=a.epochs, batch=a.batch, lr=a.lr, scale=scale, device=device)
    sae = sae.cpu().eval()
    lines = contexts(sae, mm, keep, index, tokens, scale=scale, device="cpu", batch=min(a.batch, 8192))
    card = {"modelId": meta["modelId"], "version": str(meta["version"]), "model": card_identity(SENTINEL_KEY, dtype), "layer": a.layer,
            "dModel": hidden, "dSae": hidden * a.expansion, "k": a.k, "inputScale": scale, "metrics": metrics, "liveFeatures": len(lines),
            "trainTokens": int(len(train_idx)), "evalTokens": int(len(eval_idx)), "outlierTokens": int(n - len(keep)), "epochs": a.epochs,
            "sources": {"domainRows": len(domain), "corpusRows": len(corpus), "capturedTokens": int(n), "refusedRows": refused},
            "datasetId": meta.get("datasetId"), "trainedAt": datetime.now(timezone.utc).isoformat(), "device": device}
    validate_sae_card(card)
    save_file(sae.tensors(), str(out / SAE_FILE))
    (out / CONTEXTS_FILE).write_text("\n".join(lines) + ("\n" if lines else ""))
    del mm
    if not a.keep_acts:
        acts_path.unlink(missing_ok=True)
    (out / CARD_FILE).write_text(json.dumps(card, indent=2))       # last: a card means the bundle is complete
    print(json.dumps({"metrics": metrics, "liveFeatures": len(lines), "tokens": int(n), "seconds": round(time.time() - started, 1)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
