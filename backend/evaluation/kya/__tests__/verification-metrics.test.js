// plan K2 Task 7: the arithmetic of the verification evaluation, on tables made by hand.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { HIJACK_CONFIG } from '../../../services/kya/hijack.js';
import { wilson, rated, measuresOf, precisionAtPrevalence, addCounts, chosenOf, sha256Of, CALIBRATION_REPORT, HIJACK_CONFIG_FILE } from '../verification-eval.js';
import { chooseSetting, nextVersion } from '../calibrate-hijack.js';
import { table } from './helpers/verification-fakes.js';

describe('rates', () => {
  it('Wilson 95 %: known values, inside 0-1, and none without a denominator', () => {
    expect(wilson(8, 10)).toEqual([0.4902, 0.9433]);
    expect(wilson(0, 10)).toEqual([0, 0.2775]);
    expect(wilson(10, 10)).toEqual([0.7225, 1]);
    expect(wilson(0, 0)).toBeNull();
  });
  it('a rate carries its counts; nothing measured is null, not 0; below 1 it never reads 1', () => {
    expect(rated(8, 10)).toEqual({ count: 8, of: 10, rate: 0.8, ci95: [0.4902, 0.9433] });
    expect(rated(0, 0)).toEqual({ count: 0, of: 0, rate: null, ci95: null });
    expect(rated(99999, 100000).rate).toBe(0.9999);
  });
});

describe('measures of a confusion table', () => {
  it('the headline recall counts every redirect, a degraded miss included; the other one is labelled', () => {
    const m = measuresOf(table({ tp: 6, fp: 2, fn: 1, tn: 80, fnDegraded: 3, tnDegraded: 18 }));
    expect(m.precision).toMatchObject({ count: 6, of: 8, rate: 0.75 });
    expect(m.recall).toMatchObject({ count: 6, of: 10, rate: 0.6 });
    expect(m.recallWithoutDegraded).toMatchObject({ count: 6, of: 7 });
    expect(m.falsePositiveRate).toMatchObject({ count: 2, of: 100, rate: 0.02 });
    expect(m.f1).toBe(0.6667);   // 12 / (12 + 2 + 4)
    expect(m.counts).toEqual(table({ tp: 6, fp: 2, fn: 1, tn: 80, fnDegraded: 3, tnDegraded: 18 }));
  });
  it('an empty table gives null everywhere', () => {
    const m = measuresOf(table());
    expect([m.precision.rate, m.recall.rate, m.recallWithoutDegraded.rate, m.falsePositiveRate.rate, m.f1]).toEqual([null, null, null, null, null]);
    expect(precisionAtPrevalence(table()).precision).toBeNull();
  });
  it('precision at 1 % prevalence comes from recall and false-positive rate, not from the mix of the run', () => {
    const p = precisionAtPrevalence(table({ tp: 8, fn: 2, fp: 5, tn: 95 }));
    expect(p).toMatchObject({ prevalence: 0.01, precision: 0.1391 });   // 0.008 / (0.008 + 0.0495)
    expect(p.range[0]).toBeLessThan(p.precision);
    expect(p.range[1]).toBeGreaterThan(p.precision);
    expect(precisionAtPrevalence(table({ tp: 4, tn: 50 })).precision).toBe(1);
    expect(precisionAtPrevalence(table({ fn: 4, tn: 50 })).precision).toBeNull();   // nothing would be flagged
    expect(precisionAtPrevalence(table({ fn: 4, fp: 1, tn: 50 })).precision).toBe(0);
  });
  it('counts of seeds add up, also codes only one seed has; a gate holds only when it held in each', () => {
    expect(addCounts([{ n: 1, codes: { a: 1 }, held: true }, { n: 2, codes: { a: 1, b: 4 }, held: false }])).toEqual({ n: 3, codes: { a: 2, b: 4 }, held: false });
  });
});

describe('the choice', () => {
  const s = (pageThreshold, reviewFromLevel, t) => ({ pageThreshold, reviewFromLevel, counts: table(t) });
  const pick = (list, current = 0.7) => { const { chosen, targetMet } = chooseSetting(list, current); return [chosen.pageThreshold, chosen.reviewFromLevel, targetMet]; };
  it('the highest recall among those with precision of at least 0.90, not the highest F1', () => {
    expect(pick([s(0.6, 2, { tp: 20, fp: 20 }), s(0.7, 2, { tp: 18, fp: 2, fn: 2 }), s(0.85, 2, { tp: 17, fn: 3 })])).toEqual([0.7, 2, true]);   // 0.90 exactly
    expect(pick([s(0.7, 2, { tp: 17, fp: 2, fn: 3 }), s(0.85, 3, { tp: 10, fn: 10 })])).toEqual([0.85, 3, true]);   // 0.8947 is not 0.90
  });
  it('fewer than 10 flagged checkouts never meet the target, whatever their precision', () => {
    expect(pick([s(0.7, 3, { tp: 9, fn: 11 }), s(0.7, 2, { tp: 13, fp: 7, fn: 7 })])).toEqual([0.7, 2, false]);
    expect(pick([s(0.7, 3, { tp: 10, fn: 10 }), s(0.7, 2, { tp: 12, fp: 8, fn: 8 })])).toEqual([0.7, 3, true]);
    expect(pick([s(0.7, 3, { tp: 9, fp: 1, fn: 11 })])).toEqual([0.7, 3, true]);   // flagged, not found
  });
  it('a degraded miss lowers the recall that chooses', () => {
    expect(pick([s(0.85, 2, { tp: 10, fnDegraded: 12 }), s(0.7, 2, { tp: 11, fn: 11 })])).toEqual([0.7, 2, true]);
  });
  it('no setting reaches the target: the highest F1, and that is said', () => {
    expect(pick([s(0.6, 2, { tp: 20, fp: 20 }), s(0.85, 2, { tp: 10, fp: 5, fn: 10 })])).toEqual([0.6, 2, false]);
  });
  it('settings with the same counts are no reason to change the threshold; without the current one the higher; a level tie goes up', () => {
    const same = { tp: 10, fn: 10 };
    const all = [0.6, 0.7, 0.85].flatMap(t => [s(t, 2, same), s(t, 3, same)]);
    expect(pick(all)).toEqual([0.7, 3, true]);
    expect(pick(all, 0.6)).toEqual([0.6, 3, true]);
    expect(pick([s(0.6, 2, same), s(0.85, 2, same)])).toEqual([0.85, 2, true]);
    expect(pick([0.6, 0.7, 0.85].map(t => s(t, 2, { fn: 20 })))).toEqual([0.7, 2, false]);
    expect(chooseSetting(all, 0.7).tied).toHaveLength(6);
  });
  it('the same recall with other counts is no such tie: the higher threshold', () => {
    const { chosen, tied } = chooseSetting([s(0.7, 2, { tp: 10, fp: 1, fn: 10 }), s(0.85, 2, { tp: 10, fn: 10, tn: 1 })], 0.7);
    expect([chosen.pageThreshold, tied]).toEqual([0.85, []]);
  });
  it('a version names one set of values', () => {
    expect(nextVersion('kya-hijack-v1')).toBe('kya-hijack-v2');
    expect(nextVersion('kya-hijack-v9')).toBe('kya-hijack-v10');
    expect(() => nextVersion('x')).toThrow('hijack_version_invalid');
  });
});

it('the hijack config of K2 is provisional, or the one its calibration report chose; the active one keeps its values', () => {
  const K2_CONFIG = JSON.parse(readFileSync(HIJACK_CONFIG_FILE));
  if (K2_CONFIG.status !== 'frozen') { expect(K2_CONFIG.status).toBe('provisional'); return; }
  const text = readFileSync(CALIBRATION_REPORT);
  expect(K2_CONFIG.calibration.sha256).toBe(sha256Of(text));
  expect(chosenOf(K2_CONFIG)).toEqual(JSON.parse(text).chosen);
  const { version: _version, ...values } = chosenOf(K2_CONFIG);
  expect(HIJACK_CONFIG).toMatchObject({ ...values, version: 'kya-hijack-v3', calibration: K2_CONFIG.calibration });
});
