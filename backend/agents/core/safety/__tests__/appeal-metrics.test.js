import { describe, it, expect } from 'vitest';
import { appealMetrics } from '../governance/appeal-metrics.js';
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

const nowMs = Date.parse('2026-12-12T00:00:00Z');
const at = (h) => new Date(nowMs - h * 3600e3).toISOString();
describe('appealMetrics (plan e ruling 12)', () => {
  it('an overturned appeal supersedes the review label and lowers appeal-adjusted precision; review-only precision is unchanged', () => {
    const labels = [
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'violation', source: 'review_queue', createdAt: at(10) },
      { policyId: 'P', verdictId: 'V2', predicted: true, label: 'violation', source: 'review_queue', createdAt: at(10) },
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'benign', source: APPEAL_LABEL_SOURCE, createdAt: at(1) }
    ];
    const appeals = [
      { policyId: 'P', status: 'decided', filedAt: at(5), decision: { outcome: 'overturned' } },
      { policyId: 'P', status: 'open', filedAt: at(5), decision: null },
      { policyId: 'Q', status: 'decided', filedAt: at(5), decision: { outcome: 'upheld' } }
    ];
    expect(appealMetrics({ labels, appeals, policyId: 'P', nowMs })).toEqual({
      policyId: 'P', filed: 2, open: 1, decided: 1, upheld: 0, overturned: 1, overturnRate: 1,
      precisionAppealAdjusted: 0.5, precisionReviewOnly: 1, samples: 2, windowDays: 30
    });
    expect(APPEAL_LABEL_SOURCE).toBe('appeal');
  });
  it('counts only appeals filed inside the window (same windowDays as precision); precision is unchanged', () => {
    const labels = [{ policyId: 'P', verdictId: 'V1', predicted: true, label: 'violation', source: 'review_queue', createdAt: at(10) }];
    const appeals = [
      { policyId: 'P', status: 'open', filedAt: at(24 * 29) },
      { policyId: 'P', status: 'decided', filedAt: at(24 * 31), decision: { outcome: 'upheld' } },
      { policyId: 'P', status: 'open' }
    ];
    const m = appealMetrics({ labels, appeals, policyId: 'P', nowMs });
    expect([m.filed, m.open, m.decided]).toEqual([1, 1, 0]);
    expect(m.precisionAppealAdjusted).toBe(1);
    expect(appealMetrics({ labels, appeals, policyId: 'P', nowMs, windowDays: 7 }).filed).toBe(0);
  });
});
