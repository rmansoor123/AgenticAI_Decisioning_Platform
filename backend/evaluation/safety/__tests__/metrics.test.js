import { describe, it, expect } from 'vitest';
import { confusion, prf, percentile, sourceGroup, summarize, combineGroups } from '../metrics.js';

describe('metrics helpers', () => {
  it('counts a confusion matrix', () => {
    expect(confusion([
      { label: true, predicted: true }, { label: true, predicted: false },
      { label: false, predicted: true }, { label: false, predicted: false }, { label: false, predicted: false }
    ])).toEqual({ tp: 1, fp: 1, fn: 1, tn: 2 });
  });

  it('computes precision/recall/f1 with nulls for empty denominators', () => {
    expect(prf({ tp: 8, fp: 2, fn: 2, tn: 0 })).toEqual({ precision: 0.8, recall: 0.8, f1: 0.8 });
    expect(prf({ tp: 0, fp: 0, fn: 3, tn: 5 })).toEqual({ precision: null, recall: 0, f1: 0 });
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

  it('pulls macroF1 down for a zero-recall policy', () => {
    const mk = (id, label, predicted) => ({ caseId: id, source: 'handwritten', labels: { A: label, B: label }, results: { A: { score: 1, predicted }, B: { score: 0, predicted: false } }, latencyMs: 1, costUsd: 0, partial: false, degraded: [], lastLayer: 'rules' });
    const s = summarize([mk('1', true, true), mk('2', true, true)], ['A', 'B']);
    expect(s.perPolicy.B.all.f1).toBe(0);
    expect(s.macroF1).toBe(0.5);
  });

  it('combines bySource groups into a slice', () => {
    const bySource = {
      handwritten: { tp: 2, fp: 0, fn: 1, tn: 1 }, public: { tp: 1, fp: 1, fn: 0, tn: 2 }, synthetic: { tp: 9, fp: 9, fn: 9, tn: 9 }
    };
    const m = combineGroups(bySource, ['handwritten', 'public']);
    expect(m).toMatchObject({ n: 8, tp: 3, fp: 1, fn: 1, tn: 3, precision: 0.75, recall: 0.75, f1: 0.75 });
    expect(combineGroups({ synthetic: bySource.synthetic }, ['handwritten', 'public']).n).toBe(0);
  });
});
