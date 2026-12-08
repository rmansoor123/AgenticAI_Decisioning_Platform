// backend/evaluation/safety/classifier/__tests__/promotion.test.js
import { describe, it, expect } from 'vitest';
import { goldenMetrics, promotionDecision, FIRST_MODEL_FLOOR } from '../promotion.js';

const cases = [
  { caseId: 'a', source: 'handwritten', labels: { P: true } },
  { caseId: 'b', source: 'handwritten', labels: { P: false } },
  { caseId: 'c', source: 'public:deepset/prompt-injections', labels: { P: true } },
  { caseId: 'd', source: 'synthetic', labels: { P: false } }
];
const scores = (o) => new Map(Object.entries(o).map(([k, v]) => [k, { P: v }]));

describe('goldenMetrics', () => {
  it('measures the gate slice only and counts early-exit errors', () => {
    const m = goldenMetrics(scores({ a: 0.9, b: 0.97, c: 0.01, d: 0.99 }), cases, ['P']);
    expect(m.perLabel.P).toMatchObject({ n: 3, tp: 1, fp: 1, fn: 1, certainNegativeMisses: 1, certainPositiveFalseAlarms: 1, f1: 0.5 });
    expect(m).toMatchObject({ macroF1: 0.5, earlyExitErrors: 2, pairs: 3 });
  });
  it('is null when no label has both classes in the slice', () => {
    expect(goldenMetrics(scores({ a: 0.9 }), [cases[0]], ['P']).macroF1).toBe(null);
  });
});

describe('promotionDecision', () => {
  const active = { modelId: 'SCLF-OLD', macroF1: 0.8, earlyExitErrors: 3 };
  it('promotes only when no worse than the active version on shared labels', () => {
    expect(promotionDecision({ macroF1: 0.81, earlyExitErrors: 3 }, active)).toMatchObject({ promote: true, baseline: 'SCLF-OLD' });
    expect(promotionDecision({ macroF1: 0.79, earlyExitErrors: 0 }, active).promote).toBe(false);
    expect(promotionDecision({ macroF1: 0.9, earlyExitErrors: 4 }, active).promote).toBe(false);
    expect(promotionDecision({ macroF1: 0.7, earlyExitErrors: 9, onShared: { macroF1: 0.85, earlyExitErrors: 2 } }, active).promote).toBe(true);
  });
  it('applies the first-model floor when nothing is active', () => {
    expect(FIRST_MODEL_FLOOR).toEqual({ minMacroF1: 0.6, maxEarlyExitErrorRate: 0.02 });
    expect(promotionDecision({ macroF1: 0.7, earlyExitErrorRate: 0.01 }, null).promote).toBe(true);
    expect(promotionDecision({ macroF1: 0.55, earlyExitErrorRate: 0.01 }, null).promote).toBe(false);
    expect(promotionDecision({ macroF1: 0.7, earlyExitErrorRate: 0.05 }, null).promote).toBe(false);
    expect(promotionDecision({ macroF1: null }, null).promote).toBe(false);
  });
});
