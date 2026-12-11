"""A minimal LoRA (Hu et al. 2021) in plain PyTorch (controller ruling R1: no peft), for the experimental circuit
breaker (plan c2b Task 7). LoRALinear wraps a frozen nn.Linear: y = base(x) + (x A^T) B^T * (alpha / r), with A small
random and B zero, so a fresh adapter is exactly the base layer. The adapter computes in float32 and returns the base
dtype. `enabled = False` turns it off (the base representations for the rerouting loss)."""
import math

import torch
from torch import nn

ATTN_PROJ = ("q_proj", "k_proj", "v_proj", "o_proj")


class LoRALinear(nn.Module):
    def __init__(self, base, r=16, alpha=16):
        super().__init__()
        self.base = base
        for p in self.base.parameters():
            p.requires_grad_(False)
        self.r = int(r)
        self.scale = float(alpha) / float(r)
        device = base.weight.device
        self.A = nn.Parameter(torch.randn(self.r, base.in_features, device=device, dtype=torch.float32) / math.sqrt(base.in_features))
        self.B = nn.Parameter(torch.zeros(base.out_features, self.r, device=device, dtype=torch.float32))
        self.enabled = True

    def forward(self, x):
        out = self.base(x)
        if not self.enabled:
            return out
        return out + ((x.float() @ self.A.t()) @ self.B.t() * self.scale).to(out.dtype)


def apply_lora(model, layers, targets=("q_proj", "v_proj", "up_proj", "down_proj"), r=16, alpha=16):
    """Wraps the target projections of the given decoder layers (model = a *ForCausalLM with model.model.layers)."""
    names = []
    for i in layers:
        layer = model.model.layers[i]
        for name in targets:
            parent = layer.self_attn if name in ATTN_PROJ else layer.mlp
            base = getattr(parent, name)
            if isinstance(base, LoRALinear):
                continue
            setattr(parent, name, LoRALinear(base, r=r, alpha=alpha))
            names.append(f"model.layers.{i}.{'self_attn' if name in ATTN_PROJ else 'mlp'}.{name}")
    return names


def lora_modules(model):
    return {name: m for name, m in model.named_modules() if isinstance(m, LoRALinear)}


def lora_parameters(model):
    return [p for m in lora_modules(model).values() for p in (m.A, m.B)]


def set_lora_enabled(model, enabled):
    for m in lora_modules(model).values():
        m.enabled = bool(enabled)


def lora_state_dict(model):
    out = {}
    for name, m in lora_modules(model).items():
        out[f"{name}.A"] = m.A.detach().cpu().contiguous()
        out[f"{name}.B"] = m.B.detach().cpu().contiguous()
    return out
