import { describe, it, expect } from 'vitest';
import { rollingMetrics } from '../label-metrics.js';

const now = Date.parse('2026-12-08T00:00:00Z');
const L = (policyId, predicted, label, daysAgo = 1) => ({ policyId, predicted, label, createdAt: new Date(now - daysAgo * 86400000).toISOString() });

describe('rollingMetrics', () => {
  it('computes confusion, precision and recall over the window', () => {
    const labels = [L('P', true, 'violation'), L('P', true, 'violation'), L('P', true, 'benign'), L('P', false, 'violation'), L('P', false, 'benign'), L('P', true, 'violation', 9), L('Q', true, 'benign'), L('P', null, 'violation'), L('P', true, 'needs_context')];
    expect(rollingMetrics(labels, { policyId: 'P', nowMs: now })).toEqual({ samples: 5, tp: 2, fp: 1, fn: 1, tn: 1, precision: 0.6667, recall: 0.6667 });
  });
  it('returns nulls when there is nothing to divide', () => {
    expect(rollingMetrics([], { policyId: 'P', nowMs: now })).toEqual({ samples: 0, tp: 0, fp: 0, fn: 0, tn: 0, precision: null, recall: null });
  });
  it('counts only the latest label per (verdict, policy) or (case, policy)', () => {
    const at = (h) => new Date(now - h * 3600000).toISOString();
    const labels = [
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'violation', createdAt: at(5) },
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'benign', createdAt: at(2) },
      { policyId: 'P', verdictId: 'V2', predicted: true, label: 'violation', createdAt: at(5) },
      { policyId: 'P', verdictId: 'V2', predicted: true, label: 'needs_context', createdAt: at(1) },
      { policyId: 'P', caseId: 'C1', predicted: false, label: 'benign', createdAt: at(4) },
      { policyId: 'P', caseId: 'C1', predicted: false, label: 'violation', createdAt: at(3) }
    ];
    expect(rollingMetrics(labels, { policyId: 'P', nowMs: now })).toMatchObject({ samples: 2, tp: 0, fp: 1, fn: 1, tn: 0 });
  });
});
