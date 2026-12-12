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
      { policyId: 'P', status: 'decided', decision: { outcome: 'overturned' } },
      { policyId: 'P', status: 'open', decision: null },
      { policyId: 'Q', status: 'decided', decision: { outcome: 'upheld' } }
    ];
    expect(appealMetrics({ labels, appeals, policyId: 'P', nowMs })).toEqual({
      policyId: 'P', filed: 2, open: 1, decided: 1, upheld: 0, overturned: 1, overturnRate: 1,
      precisionAppealAdjusted: 0.5, precisionReviewOnly: 1, samples: 2, windowDays: 30
    });
    expect(APPEAL_LABEL_SOURCE).toBe('appeal');
  });
});
