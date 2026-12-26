"""Layer-streamed activation extraction (phase c2a, plan-writer ruling 2) for batch jobs on a model too large to
load whole under admission: Qwen2.5-7B-Instruct is 15.2 GB in bf16 (+ 4 GiB headroom), one decoder layer ~0.47 GB.

StreamedExtractor computes what SentinelModel.capture computes for the same text — the same build_prompt with the
fixed SENTINEL_BOUNDARY, the same data-span mean of each decoder layer's output, the same Attention Tracker summary
(attention_summary) — but one decoder layer at a time: every row's hidden state stays resident between layers (in
the run dtype, on the device), each layer's weights are read from the safetensors shards once per row group,
applied to every row of the group and freed. Peak memory = embedding table + one layer + the group's hidden states
(<= max_buffer_bytes), so a 7B batch job admits a few GB instead of ~18 GiB. Parity with the whole-model capture is a
unit test (tests/test_models_streamed.py). Generation is never streamed: every new token would read every layer.

A caller with a prompt of its own (page_probe.py) passes its layouts to capture_layouts: the features are the mean over
each layout's `data` span, whatever that span is. attn_implementation="sdpa" is for callers without attention rows."""
import gc
import time

import torch
from transformers import AutoConfig, AutoTokenizer
from transformers.masking_utils import create_causal_mask
from transformers.models.qwen2.modeling_qwen2 import Qwen2DecoderLayer, Qwen2RotaryEmbedding

from .config import STREAMED_MAX_BUFFER_BYTES, STREAMED_MEMORY_FACTOR
from .models import ShardedTensors
from .resources import DTYPE_BYTES, streamed_weight_bytes
from .sentinel import SENTINEL_BOUNDARY, SENTINEL_MAX_DATA_TOKENS, Capture, attention_layers, attention_summary, build_prompt

NON_FINITE = "sentinel produced non-finite activations (half-precision overflow?)"


def _release(device):
    gc.collect()
    if str(device).startswith("mps"):
        torch.mps.empty_cache()


class StreamedExtractor:
    def __init__(self, model_dir, device, dtype="bfloat16", *, max_buffer_bytes=STREAMED_MAX_BUFFER_BYTES,
                 attn_implementation="eager"):
        self.model_dir = str(model_dir)
        self.tokenizer = AutoTokenizer.from_pretrained(self.model_dir)
        self.config = AutoConfig.from_pretrained(self.model_dir)
        if getattr(self.config, "model_type", None) != "qwen2":
            raise ValueError(f"streamed extraction supports Qwen2 checkpoints, got {getattr(self.config, 'model_type', None)!r}")
        self.config._attn_implementation = attn_implementation      # eager: the only one with attention weights (Attention Tracker)
        self.device = device
        self.dtype = dtype
        self.torch_dtype = getattr(torch, dtype)
        self.num_layers = int(self.config.num_hidden_layers)
        self.hidden_size = int(self.config.hidden_size)
        self.attention_layers = attention_layers(self.num_layers)
        self.max_buffer_bytes = int(max_buffer_bytes)
        self._tensors = None

    def layouts(self, texts, *, max_data_tokens=SENTINEL_MAX_DATA_TOKENS):
        return [build_prompt(self.tokenizer, t, SENTINEL_BOUNDARY, max_data_tokens=max_data_tokens) for t in texts]

    def _row_bytes(self, layout):
        return len(layout.input_ids) * self.hidden_size * DTYPE_BYTES[self.dtype]

    def groups(self, layouts):
        """Row indices in groups whose resident hidden states fit max_buffer_bytes (a single oversized row is a group)."""
        out, cur, used = [], [], 0
        for i, layout in enumerate(layouts):
            need = self._row_bytes(layout)
            if cur and used + need > self.max_buffer_bytes:
                out.append(cur)
                cur, used = [], 0
            cur.append(i)
            used += need
        if cur:
            out.append(cur)
        return out

    def admission_bytes(self, texts, *, max_data_tokens=SENTINEL_MAX_DATA_TOKENS):
        return self.layouts_admission_bytes(self.layouts(texts, max_data_tokens=max_data_tokens))

    def layouts_admission_bytes(self, layouts):
        biggest = max((sum(self._row_bytes(layouts[i]) for i in g) for g in self.groups(layouts)), default=0)
        return int((streamed_weight_bytes(self.model_dir, self.dtype) + biggest) * STREAMED_MEMORY_FACTOR)

    def _layer(self, idx):
        """One decoder layer built on the meta device (no random init, no fp32 copy), then filled from the shards."""
        with torch.device("meta"):
            layer = Qwen2DecoderLayer(self.config, idx)
        layer.load_state_dict(self._tensors.prefixed(f"model.layers.{idx}."), assign=True)
        return layer.to(self.device, self.torch_dtype).eval()

    def capture_many(self, texts, *, layers, attention=True, max_data_tokens=SENTINEL_MAX_DATA_TOKENS, log_every=0):
        return self.capture_layouts(self.layouts(texts, max_data_tokens=max_data_tokens), layers=layers, attention=attention,
                                    log_every=log_every)

    @torch.inference_mode()
    def capture_layouts(self, layouts, *, layers, attention=True, log_every=0):
        if attention and self.config._attn_implementation != "eager":
            raise ValueError("attention rows need eager attention")
        wanted = sorted({int(l) for l in layers})
        bad = [l for l in wanted if not 0 <= l < self.num_layers]
        if bad:
            raise ValueError(f"layers {bad} out of range for a {self.num_layers}-layer model")
        last = max(wanted + (list(self.attention_layers) if attention else []), default=-1)
        self._tensors = ShardedTensors(self.model_dir)
        rotary = Qwen2RotaryEmbedding(config=self.config).to(self.device)
        caps = [None] * len(layouts)
        done = 0
        try:
            for group in self.groups(layouts):
                for i, cap in zip(group, self._run_group([layouts[i] for i in group], wanted, attention, last, rotary)):
                    caps[i] = cap
                done += len(group)
                if log_every:
                    print(f'{{"extracted": {done}, "of": {len(layouts)}}}', flush=True)
        finally:
            self._tensors = None
            _release(self.device)
        return caps

    def _run_group(self, layouts, wanted, attention, last, rotary):
        embed = self._tensors.get("model.embed_tokens.weight").to(self.device, self.torch_dtype)
        hidden = [torch.nn.functional.embedding(torch.tensor([l.input_ids], device=self.device), embed) for l in layouts]
        del embed
        _release(self.device)
        pooled = [{} for _ in layouts]
        rows = [[] for _ in layouts]
        ms = [0.0] * len(layouts)
        for idx in range(last + 1):
            layer = self._layer(idx)
            captured = []
            handle = None
            if attention and idx in self.attention_layers:
                # .cpu() at once: rows live for the whole group, and on MPS each small resident tensor pins an
                # allocator block far larger than its few hundred bytes (~0.6 MB/row/layer measured on the 7B,
                # 2,381 rows x 14 attention layers -> the 12.6 GiB MPS cap). Pooled spans already move to CPU.
                handle = layer.self_attn.register_forward_hook(
                    lambda _m, _i, out: captured.append(out[1][0, :, -1, :].float().mean(0).cpu()))
            try:
                for r, h in enumerate(hidden):
                    pos = torch.arange(h.shape[1], device=self.device)[None]
                    started = time.perf_counter()
                    mask = create_causal_mask(config=self.config, input_embeds=h, attention_mask=None,
                                              cache_position=pos[0], past_key_values=None, position_ids=pos)
                    out = layer(h, attention_mask=mask, position_embeddings=rotary(h, pos), position_ids=pos)
                    out = out[0] if isinstance(out, tuple) else out
                    ms[r] += (time.perf_counter() - started) * 1000
                    hidden[r] = out
                    if idx in wanted:
                        d0, d1 = layouts[r].data
                        span = out[0, d0:d1].float()
                        if not torch.isfinite(span).all():
                            raise RuntimeError(NON_FINITE)
                        pooled[r][idx] = span.mean(0).cpu()
                    if captured:
                        row = captured.pop()
                        if not torch.isfinite(row).all():
                            raise RuntimeError(NON_FINITE)
                        rows[r].append(row)
            finally:
                if handle is not None:
                    handle.remove()
                del layer
                _release(self.device)
        out = []
        for r, layout in enumerate(layouts):
            att, _ = attention_summary(rows[r], layout.instruction, layout.data, self.attention_layers,
                                       attention=attention, keep_tokens=False)
            out.append(Capture(pooled=pooled[r], attention=att, truncated=layout.truncated,
                               data_tokens=layout.data_tokens, forward_ms=ms[r]))
        return out
