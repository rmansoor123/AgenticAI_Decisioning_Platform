// backend/agents/core/safety/governance/appeal-metrics.js
/** Per-policy appeal outcomes and precision with and without appeal labels (plan e ruling 12). Shared by
 *  GET /governance/appeals/metrics and the policy cards, so the numbers are computed in one place (E6). */
import { rollingMetrics } from '../label-metrics.js';
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

const round = (n) => Math.round(n * 10000) / 10000;

export function appealMetrics({ labels = [], appeals = [], policyId, nowMs = Date.now(), windowDays = 30 }) {
  // Counts use the same window as precision (plan e L11): appeals filed within windowDays of the injected clock.
  const since = nowMs - windowDays * 86_400_000;
  const own = appeals.filter(a => a?.policyId === policyId && Date.parse(a.filedAt) >= since && Date.parse(a.filedAt) <= nowMs);
  const decided = own.filter(a => a.status === 'decided');
  const overturned = decided.filter(a => a.decision?.outcome === 'overturned').length;
  const upheld = decided.filter(a => a.decision?.outcome === 'upheld').length;
  const adjusted = rollingMetrics(labels, { policyId, nowMs, windowDays });
  const reviewOnly = rollingMetrics(labels.filter(l => l.source !== APPEAL_LABEL_SOURCE), { policyId, nowMs, windowDays });
  return {
    policyId, filed: own.length, open: own.length - decided.length, decided: decided.length, upheld, overturned,
    overturnRate: decided.length ? round(overturned / decided.length) : null,
    precisionAppealAdjusted: adjusted.precision, precisionReviewOnly: reviewOnly.precision, samples: adjusted.samples, windowDays
  };
}
