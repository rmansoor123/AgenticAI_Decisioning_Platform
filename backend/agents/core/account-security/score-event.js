// backend/agents/core/account-security/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
// `raw` (the feature raw values) is returned for the caller's decision logic (kill chain) and offline replays; the domain
// wiring does not store it (the stored score shape is unchanged).
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from './features.js';
import { gatherInputs } from './context.js';
import { DEFAULT_BANDS, scoreFeatures } from './scorer.js';

export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now() }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  const features = computeFeatures(event, inputs, defs);
  const s = scoreFeatures(features, weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw };
}
