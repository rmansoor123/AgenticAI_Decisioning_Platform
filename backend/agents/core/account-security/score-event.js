// backend/agents/core/account-security/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
// `raw` (the feature raw values) is returned for the caller's decision logic (kill chain) and offline replays; the domain
// wiring does not store it (the stored score shape is unchanged).
// `signal` (ATO-4) is returned like `raw` and never stored: it feeds the model step.
// `onFeatures` (optional) receives the { raw, signal } the score was computed from, so offline capture goes through this
// exact function instead of a copy of it.
// `onInputs` (offline only) receives the gathered inputs (feature parity fixture, training export).
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from './features.js';
import { gatherInputs } from './context.js';
import { DEFAULT_BANDS, scoreFeatures } from './scorer.js';

export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now(), onFeatures = null, onInputs = null }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  if (onInputs) onInputs(inputs);
  const features = computeFeatures(event, inputs, defs);
  if (onFeatures) onFeatures(features);
  const s = scoreFeatures(features, weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw, signal: features.signal };
}
