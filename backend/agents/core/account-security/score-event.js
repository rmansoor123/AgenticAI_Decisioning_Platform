// backend/agents/core/account-security/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from './features.js';
import { gatherInputs } from './context.js';
import { DEFAULT_BANDS, scoreFeatures } from './scorer.js';

export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now() }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  const s = scoreFeatures(computeFeatures(event, inputs, defs), weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100 };
}
