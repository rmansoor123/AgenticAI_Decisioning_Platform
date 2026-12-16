// backend/agents/core/payment-risk/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
// `raw` and `signal` are returned for offline capture (calibration, the P4 export) and never stored by the wiring.
// `onFeatures` / `onInputs` (optional) receive exactly what the score was computed from, so offline capture goes through
// this function instead of a copy of it.
import { computeFeatures, FEATURES_VERSION } from './features.js';
import { gatherInputs } from './context.js';
import { scoreFeatures } from './scorer.js';

export async function scoreCheckout({ event, history, transient = null, weights, now = () => performance.now(), onFeatures = null, onInputs = null }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { transient });
  if (onInputs) onInputs(inputs);
  const features = computeFeatures(event, inputs);
  if (onFeatures) onFeatures(features);
  const s = scoreFeatures(features, weights);
  return {
    ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...weights.bands },
    inputsUnavailable: [...inputs.unavailable], truncated: [...inputs.truncated],
    computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw, signal: features.signal
  };
}
