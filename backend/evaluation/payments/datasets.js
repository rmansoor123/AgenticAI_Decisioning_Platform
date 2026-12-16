// backend/evaluation/payments/datasets.js — calibration datasets: one seeded plan per seed on synthetic merchants with the
// ATO-shaped fixture, replayed once through the real ingestion; every checkout's { raw, signal } is captured (features do
// not depend on weights). Rows carry the pattern, label id and persona for evaluation only.
import { planRun, PATTERNS } from '../../services/payments/simulator/plan.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { replayPaymentsPlan } from './replay.js';
import { atoFixture } from './ato-fixture.js';
import { PAY_DATASET_ANCHOR, PAY_DATASET_DEFAULTS, EVAL_SECRET } from './seeds.js';

export const syntheticMerchants = (count, seed) => Array.from({ length: count }, (_, i) => `SLR-PCAL-${seed}-${String(i + 1).padStart(3, '0')}`);

export function planFor(seed, { buyers = PAY_DATASET_DEFAULTS.buyers, merchants = PAY_DATASET_DEFAULTS.merchants, minutes = PAY_DATASET_DEFAULTS.minutes, historyDays = PAY_DATASET_DEFAULTS.historyDays, anchor = PAY_DATASET_ANCHOR, patterns = PATTERNS } = {}) {
  const anchorMs = Date.parse(anchor);
  const fixture = atoFixture(seed, anchorMs);
  const plan = planRun({ runId: `PCAL-${seed}`, seed, hasher: createKeyedHasher(EVAL_SECRET), merchants: syntheticMerchants(merchants, seed), buyers, anchorMs, minutes, historyDays, patterns: [...patterns], atoLinked: fixture.linked });
  return { plan, fixture };
}

export async function buildDataset(seed, opts = {}) {
  const { plan, fixture } = planFor(seed, opts);
  const features = new Map();
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => features.set(id, f) });
  const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
  const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
  const rows = plan.events.filter(e => e.topic === CHECKOUT_TOPIC && features.has(e.value.checkoutId)).map(e => {
    const id = e.value.checkoutId;
    const l = labelOf.get(id) ?? null;
    return { checkoutId: id, pattern: l?.pattern ?? null, labelId: l?.labelId ?? null, persona: personaOf.get(e.value.buyerId) ?? null, raw: features.get(id).raw, signal: features.get(id).signal };
  });
  return { seed, runId: plan.runId, rows, labels: plan.labels.map(l => ({ labelId: l.labelId, pattern: l.pattern })), skipped: plan.skipped };
}
