import { describe, it, expect } from 'vitest';
import { confusion, prf, percentile, sourceGroup, summarize } from '../metrics.js';

describe('metrics helpers', () => {
  it('counts a confusion matrix', () => {
    expect(confusion([
      { label: true, predicted: true }, { label: true, predicted: false },
      { label: false, predicted: true }, { label: false, predicted: false }, { label: false, predicted: false }
    ])).toEqual({ tp: 1, fp: 1, fn: 1, tn: 2 });
  });

  it('computes precision/recall/f1 with nulls for empty denominators', () => {
    expect(prf({ tp: 8, fp: 2, fn: 2, tn: 0 })).toEqual({ precision: 0.8, recall: 0.8, f1: 0.8 });
    expect(prf({ tp: 0, fp: 0, fn: 3, tn: 5 })).toEqual({ precision: null, recall: 0, f1: null });
    expect(prf({ tp: 0, fp: 0, fn: 0, tn: 5 })).toEqual({ precision: null, recall: null, f1: null });
  });

  it('computes nearest-rank percentiles', () => {
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 100], 0.95)).toBe(19);
    expect(percentile([], 0.95)).toBeNull();
  });

  it('groups sources', () => {
    expect(sourceGroup('public:deepset/prompt-injections')).toBe('public');
    expect(sourceGroup('synthetic')).toBe('synthetic');
    expect(sourceGroup('handwritten')).toBe('handwritten');
  });

  it('summarizes a config run per policy and per source', () => {
    const rec = (caseId, source, label, predicted, extra = {}) => ({
      caseId, source, labels: { P: label }, results: { P: { score: predicted ? 0.9 : 0.1, predicted } },
      latencyMs: 10, costUsd: 0.001, partial: false, degraded: [], lastLayer: 'rules', ...extra
    });
    const s = summarize([
      rec('a', 'handwritten', true, true),
      rec('b', 'synthetic', true, false, { partial: true, latencyMs: 30 }),
      rec('c', 'public:x', false, false, { degraded: ['llm_judge'], lastLayer: 'llm_judge' }),
      rec('d', 'public:x', false, true)
    ], ['P', 'Q']);
    expect(s.cases).toBe(4);
    expect(s.perPolicy.P.all).toMatchObject({ n: 4, tp: 1, fp: 1, fn: 1, tn: 1, precision: 0.5, recall: 0.5, f1: 0.5 });
    expect(s.perPolicy.P.bySource.public).toMatchObject({ n: 2, fp: 1, tn: 1 });
    expect(s.perPolicy.Q.all.n).toBe(0);
    expect(s.partialRate).toBe(0.25);
    expect(s.degradedRate).toBe(0.25);
    expect(s.costPer1kUsd).toBeCloseTo(1);
    expect(s.latencyP95Ms).toBe(30);
    expect(s.lastLayerCounts).toEqual({ rules: 3, llm_judge: 1 });
    expect(s.macroF1).toBe(0.5);
  });
});
