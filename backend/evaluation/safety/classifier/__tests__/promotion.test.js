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

describe('labels new since the active version (review fix: they must meet the first-model floor)', () => {
  const active = { modelId: 'SCLF-OLD', macroF1: 0.8, earlyExitErrors: 0, pairs: 20 };
  const onShared = { macroF1: 0.85, earlyExitErrors: 0, pairs: 20 };
  // 50 handwritten cases for new label N: tp 3, fp 2, fn 2 (one of them scored 0.01 = early exit), tn 43
  // -> precision = recall = F1 = 0.6 and early-exit rate 1/50 = 0.02: exactly at the floor.
  const atFloor = [
    ...[0.9, 0.9, 0.9].map((s, i) => ({ id: `tp${i}`, y: true, s })),
    ...[0.8, 0.8].map((s, i) => ({ id: `fp${i}`, y: false, s })),
    ...[0.3, 0.01].map((s, i) => ({ id: `fn${i}`, y: true, s })),
    ...Array.from({ length: 43 }, (_, i) => ({ id: `tn${i}`, y: false, s: 0.1 }))
  ];
  const newCases = atFloor.map(r => ({ caseId: r.id, source: 'handwritten', labels: { N: r.y } }));
  const newScores = (f = (r) => r.s) => new Map(atFloor.map(r => [r.id, { N: f(r) }]));

  it('a new label at F1 0 blocks activation even when the shared labels are better', () => {
    const onNew = goldenMetrics(newScores(() => 0.1), newCases, ['N']);
    expect(onNew.perLabel.N.f1).toBe(0);
    const d = promotionDecision({ macroF1: 0.5, earlyExitErrors: 0, onShared, onNew }, active);
    expect(d.promote).toBe(false);
    expect(d.reasons.join(' ')).toMatch(/new labels? N: macroF1 0 < first-model floor 0\.6/);
  });

  it('a new label exactly at the floor passes', () => {
    const onNew = goldenMetrics(newScores(), newCases, ['N']);
    expect(onNew).toMatchObject({ macroF1: 0.6, earlyExitErrors: 1, pairs: 50, earlyExitErrorRate: 0.02 });
    expect(promotionDecision({ macroF1: 0.7, earlyExitErrors: 1, onShared, onNew }, active)).toMatchObject({ promote: true, reasons: [] });
  });

  it('a new label above the early-exit ceiling blocks activation', () => {
    const onNew = goldenMetrics(newScores(r => (r.id === 'tn0' ? 0.99 : r.s)), newCases, ['N']);
    expect(onNew.earlyExitErrorRate).toBe(0.04);
    expect(promotionDecision({ macroF1: 0.7, onShared, onNew }, active).reasons.join(' ')).toMatch(/early-exit error rate 0\.04 > 0\.02/);
  });

  it('a new label that is not measurable on the gate slice blocks activation', () => {
    const onlyPositives = goldenMetrics(new Map([['a', { N: 0.9 }]]), [{ caseId: 'a', source: 'handwritten', labels: { N: true } }], ['N']);
    expect(promotionDecision({ macroF1: 0.9, onShared, onNew: onlyPositives }, active).reasons.join(' ')).toMatch(/not measurable on the gate slice: N/);
    const noCases = goldenMetrics(new Map(), [], ['N']);
    expect(promotionDecision({ macroF1: 0.9, onShared, onNew: noCases }, active).promote).toBe(false);
  });

  it('refuses when the two versions were scored on different numbers of shared pairs', () => {
    expect(promotionDecision({ macroF1: 0.9, onShared: { ...onShared, pairs: 19 } }, active).reasons.join(' ')).toMatch(/pairs differ/);
  });
});

describe('goldenMetrics thresholds option (c1 probes)', () => {
  it('certainLow null counts no certain-negative miss; certainHigh still counts false alarms', () => {
    const cases = [
      { caseId: 'p', source: 'handwritten', labels: { L: true } },
      { caseId: 'n', source: 'handwritten', labels: { L: false } }
    ];
    const scores = new Map([['p', { L: 0.01 }], ['n', { L: 0.96 }]]);
    expect(goldenMetrics(scores, cases, ['L']).perLabel.L).toMatchObject({ certainNegativeMisses: 1, certainPositiveFalseAlarms: 1 });
    expect(goldenMetrics(scores, cases, ['L'], { certainLow: null }).perLabel.L).toMatchObject({ certainNegativeMisses: 0, certainPositiveFalseAlarms: 1 });
  });

  it('an explicit certainHigh replaces the classifier threshold (no coupling for other layers)', () => {
    const cases = [{ caseId: 'n', source: 'handwritten', labels: { L: false } }];
    const scores = new Map([['n', { L: 0.96 }]]);
    expect(goldenMetrics(scores, cases, ['L'], { certainHigh: 0.99, certainLow: null }).perLabel.L.certainPositiveFalseAlarms).toBe(0);
    expect(goldenMetrics(scores, cases, ['L'], { certainHigh: 0.9, certainLow: null }).perLabel.L.certainPositiveFalseAlarms).toBe(1);
  });
});

describe('goldenMetrics threshold guard (task 5 minor: NaN)', () => {
  it('rejects a NaN or infinite threshold', () => {
    const cases = [{ caseId: 'n', source: 'handwritten', labels: { L: false } }];
    const scores = new Map([['n', { L: 0.5 }]]);
    expect(() => goldenMetrics(scores, cases, ['L'], { certainHigh: NaN })).toThrow(/certainHigh/);
    expect(() => goldenMetrics(scores, cases, ['L'], { certainLow: NaN })).toThrow(/certainLow/);
    expect(() => goldenMetrics(scores, cases, ['L'], { certainHigh: Infinity })).toThrow(/certainHigh/);
    expect(() => goldenMetrics(scores, cases, ['L'], { threshold: NaN })).toThrow(/threshold/);
    expect(goldenMetrics(scores, cases, ['L'], { certainLow: null }).pairs).toBe(1);
  });
});

describe('labels the active version has and the candidate lacks (c1 task 6 ruling: dropped labels)', () => {
  const m = { macroF1: 0.9, earlyExitErrors: 0, pairs: 10 };
  it('fails the gate unless dropping them is explicitly allowed, and records them in the decision', () => {
    const blocked = promotionDecision({ ...m, onShared: m, droppedLabels: ['Q'] }, { modelId: 'A', ...m });
    expect(blocked.promote).toBe(false);
    expect(blocked.reasons.join(' ')).toMatch(/drops label Q .*--allow-drop-labels/);
    expect(blocked.droppedLabels).toEqual(['Q']);
    const allowed = promotionDecision({ ...m, onShared: m, droppedLabels: ['Q', 'R'] }, { modelId: 'A', ...m }, { allowDropLabels: true });
    expect(allowed).toMatchObject({ promote: true, reasons: [], droppedLabels: ['Q', 'R'], dropAllowed: true });
    expect(promotionDecision({ ...m, onShared: m, droppedLabels: [] }, { modelId: 'A', ...m })).toEqual({ promote: true, baseline: 'A', reasons: [] });
  });
});
