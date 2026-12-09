"""Probe math (final review M8, Task 4 minor 1): the folded probe tensors served by ProbeBundle.score equal sklearn's
predict_proba on the standardised features; the spurious numpy/Accelerate matmul RuntimeWarnings are silenced only
around the fit; a fit with non-finite coefficients is refused. Pure numpy/sklearn: no model, no network."""
import warnings

import numpy as np
import pytest
import torch
from safetensors.torch import save_file

from safety_lab import train_probes
from safety_lab.probes import PROBES_FILE, ProbeBundle

HIDDEN = 16
LAYER = 9


def synthetic(seed=0, n=240):
    """Features with a zero-variance column and an offset outlier column (x 80 + 50), like Qwen's massive activations."""
    rng = np.random.default_rng(seed)
    x = rng.normal(size=(n, HIDDEN)).astype(np.float32)
    x[:, 3] = 7.0                       # zero variance -> scale folded to 1
    x[:, 5] = x[:, 5] * 80 + 50         # outlier dimension
    y = (x[:, 0] + 0.5 * x[:, 1] - 0.02 * x[:, 5] + rng.normal(scale=0.5, size=n) > -1.0)
    rows = [{"id": f"r{i}", "text": "t", "labels": {"injection": bool(v)}} for i, v in enumerate(y)]
    return x, rows


def test_served_probe_scores_match_sklearn_predict_proba(tmp_path):
    x, rows = synthetic()
    tr, va = slice(0, 160), slice(160, None)
    fit = train_probes.fit_label({LAYER: x[tr]}, rows[tr], {LAYER: x[va]}, rows[va], "injection", [LAYER])
    tensors = train_probes.probe_tensors("injection", fit)
    assert float(tensors["injection.scale"][3]) == 1.0
    save_file(tensors, str(tmp_path / PROBES_FILE))
    card = {"modelId": "SPRB-TEST", "hiddenSize": HIDDEN, "probes": {"injection": {"layer": LAYER}}}
    bundle = ProbeBundle(tmp_path, card, hidden_size=HIDDEN, num_layers=24)

    expected = fit["clf"].predict_proba(fit["scaler"].transform(x))[:, 1]
    served = np.array([bundle.score({LAYER: torch.from_numpy(row)}, ["injection"])["injection"] for row in x])
    assert np.isfinite(served).all()
    assert float(np.max(np.abs(served - expected))) < 2e-5


def test_spurious_matmul_warnings_are_silenced_only_around_the_fit(monkeypatch):
    """macOS Accelerate sets FP status flags on clean float matmuls, so numpy warns 'divide by zero / overflow /
    invalid value encountered in matmul' while the coefficients stay finite. Those (and only those) are silenced."""
    real = train_probes.LogisticRegression

    class Noisy(real):
        def fit(self, *a, **k):
            for msg in ("divide by zero encountered in matmul", "overflow encountered in matmul",
                        "invalid value encountered in matmul"):
                warnings.warn(msg, RuntimeWarning)
            warnings.warn("some other numerical problem", RuntimeWarning)
            return super().fit(*a, **k)

    monkeypatch.setattr(train_probes, "LogisticRegression", Noisy)
    x, rows = synthetic(1)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        fit = train_probes.fit_label({LAYER: x[:160]}, rows[:160], {LAYER: x[160:]}, rows[160:], "injection", [LAYER])
    messages = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
    assert not any("encountered in matmul" in m for m in messages)
    assert "some other numerical problem" in messages          # not a blanket suppression
    assert np.isfinite(fit["clf"].coef_).all()


def test_a_fit_with_non_finite_coefficients_is_refused(monkeypatch):
    real = train_probes.LogisticRegression

    class Broken(real):
        def fit(self, *a, **k):
            out = super().fit(*a, **k)
            self.coef_ = self.coef_.copy()
            self.coef_[0, 0] = np.nan
            return out

    monkeypatch.setattr(train_probes, "LogisticRegression", Broken)
    x, rows = synthetic(2)
    with pytest.raises(SystemExit, match="non-finite"):
        train_probes.fit_label({LAYER: x[:160]}, rows[:160], {LAYER: x[160:]}, rows[160:], "injection", [LAYER])
