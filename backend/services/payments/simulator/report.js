// backend/services/payments/simulator/report.js — a run's scores by band, benign vs each pattern (simulator side: it reads
// ground truth for the controller's CLI). Counts only: no ids, no keys.
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { BANDS } from '../../../agents/core/payment-risk/bands.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { PaymentsGroundTruthStore } from './ground-truth-store.js';

const zero = () => Object.fromEntries(BANDS.map(b => [b, 0]));

export async function summarizeRun({ getDb, runId }) {
  const [scores, checkouts, labels] = await Promise.all([new ScoreStore({ getDb }).listByRun(runId), new CheckoutStore({ getDb }).listByRun(runId), new PaymentsGroundTruthStore({ getDb }).listByRun(runId)]);
  const patternOf = new Map(labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const benign = zero();
  const byPattern = {};
  for (const s of scores) {
    const p = patternOf.get(s.checkoutId);
    const t = p ? (byPattern[p] ||= zero()) : benign;
    if (Object.hasOwn(t, s.band)) t[s.band]++;
  }
  const issuer = { approved: 0, declined: 0, not_authorized: 0, pending: 0 };
  for (const c of checkouts.filter(x => x.ts)) issuer[c.issuer?.decision ?? 'pending']++;
  return { runId, checkouts: checkouts.filter(x => x.ts).length, scored: scores.length, benign, byPattern, issuer, latencyMs: percentiles(scores.map(s => s.computedMs)) };
}
