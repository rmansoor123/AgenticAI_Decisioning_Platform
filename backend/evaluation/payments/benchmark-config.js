// backend/evaluation/payments/benchmark-config.js
/**
 * The frozen benchmark configuration pay-benchmark-v1 (plan P4 ruling 17) and its model pin, defined ONCE (final review M1):
 * the benchmark (benchmark.js re-exports these) and the held-out intelligence evaluation (intelligence-eval.js) both refuse
 * model_sha_mismatch through assertPinnedModel before any work. A separate module because benchmark.js imports
 * intelligence-eval.js (no import cycle). Evaluation-only.
 */
import { readFileSync } from 'fs';
import { PAY_BENCHMARK_SEEDS, PAY_DATASET_DEFAULTS } from './seeds.js';
import { FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { ACTIONS_CONFIG } from '../../services/payments/actions-config.js';
import { CAMPAIGN_CONFIG } from '../../services/payments/campaigns/config.js';

const err = (code, m = code) => Object.assign(new Error(m), { code });

export const BENCHMARK_VERSION = 'pay-benchmark-v1';

/** The frozen configuration, validated against the code it freezes (a drifted version refuses to load). */
export function validateBenchmarkConfig(c) {
  const bad = (why) => err('benchmark_config_invalid', `benchmark_config_invalid: ${why}`);
  if (c?.version !== BENCHMARK_VERSION) throw bad('version');
  if (JSON.stringify(c.seeds) !== JSON.stringify([...PAY_BENCHMARK_SEEDS])) throw bad('seeds');
  if (JSON.stringify(c.dataset) !== JSON.stringify({ ...PAY_DATASET_DEFAULTS })) throw bad('dataset');
  const f = c.frozen || {};
  if (!/^[0-9a-f]{64}$/.test(String(f.modelSha256))) throw bad('model_sha256');
  if (f.weightsVersion !== PAYMENTS_WEIGHTS.version || f.actionsVersion !== ACTIONS_CONFIG.version || f.campaignVersion !== CAMPAIGN_CONFIG.version || f.featuresVersion !== FEATURES_VERSION) throw bad('frozen_versions');
  if (c.analystPolicy !== 'submit_manual') throw bad('analyst_policy');
  if (!Array.isArray(c.networkThresholds) || !c.networkThresholds.length || !c.networkThresholds.every(t => t.verification === 'unverified' && typeof t.note === 'string')) throw bad('network_thresholds');
  return c;
}
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
export const BENCHMARK_CONFIG = deepFreeze(validateBenchmarkConfig(JSON.parse(readFileSync(new URL('./config/pay-benchmark-v1.json', import.meta.url), 'utf8'))));
/** The sha256 of the ONE model the P4 held-out runs (benchmark 1801-1806, intelligence 1701-1706) may spend their seeds on. */
export const PINNED_MODEL_SHA256 = BENCHMARK_CONFIG.frozen.modelSha256;

/** Refuses (model_sha_mismatch) a loaded model meta whose sha256 differs from the pin; call it before any work. */
export function assertPinnedModel(meta) {
  if (meta?.sha256 !== PINNED_MODEL_SHA256) throw err('model_sha_mismatch', 'model_sha_mismatch: the staging model differs from the sha256 pinned in pay-benchmark-v1; nothing runs');
  return meta.sha256;
}
