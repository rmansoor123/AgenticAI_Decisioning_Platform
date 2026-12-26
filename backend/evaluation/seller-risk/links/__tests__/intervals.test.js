// seller plan S2 Task 5, review: intervals over whole groups, and honest figures under other shares of groups with a blocked member.
import { describe, it, expect } from 'vitest';
import { wilson } from '../../../kya/verification-eval.js';
import { DRAWS, byGroups, underShares } from '../intervals.js';

const rowsOf = (sizes, hit) => sizes.flatMap((n, g) => Array.from({ length: n }, (_, i) => ({ group: `g${g}`, hit: hit(g, i) })));
const rate = (rows) => byGroups(rows, r => r.group, r => r.hit);
const width = ([low, high]) => high - low;

describe('byGroups', () => {
  it('is the same again, and holds the measured share', () => {
    const rows = rowsOf(Array(40).fill(3), g => g % 4 === 0);
    expect(rate(rows)).toEqual(rate(rows));
    expect(rate(rows)).toMatchObject({ count: 30, of: 120, rate: 0.25, groups: 40, method: 'groups_resampled' });
    const [low, high] = rate(rows).ci95;
    expect(low > 0 && low < 0.25 && high > 0.25 && high < 1).toBe(true);
    expect(DRAWS).toBe(2000);
  });
  it('is wider than Wilson when groups go together, and about equal when each seller stands alone', () => {
    const together = rate(rowsOf(Array(30).fill(10), g => g % 3 === 0));
    expect(width(together.ci95)).toBeGreaterThan(2 * width(wilson(100, 300)));
    const alone = rate(rowsOf(Array(300).fill(1), g => g % 3 === 0));
    expect(Math.abs(width(alone.ci95) - width(wilson(100, 300)))).toBeLessThan(0.02);
  });
  it('without a case, or with nothing else, goes by the number of groups: resampling would say 0 to 0', () => {
    expect(rate(rowsOf([10, 10, 10], () => false))).toEqual({ count: 0, of: 30, rate: 0, ci95: wilson(0, 3), groups: 3, method: 'wilson_over_groups' });
    expect(rate(rowsOf([10, 10], () => true))).toMatchObject({ rate: 1, ci95: wilson(2, 2), method: 'wilson_over_groups' });
    expect(rate([])).toEqual({ count: 0, of: 0, rate: null, ci95: null, groups: 0, method: null });
  });
});

describe('underShares', () => {
  const family = (withBlocked, honest, hits) => ({ kind: 'joint_account', withBlocked, size: honest, hits });
  const others = { size: 1, hits: 0, kind: null, withBlocked: false };
  // 12 families: 2 with a blocked member and one honest relative each, 10 without and two honest sellers each; 78 others
  const groups = [...Array(2).fill(family(true, 1, 1)), ...Array(10).fill(family(false, 2, 0)), ...Array(78).fill(others)];
  it('gives the measured rate at the measured share, and weighs for others', () => {
    const { rates } = underShares(groups, [1 / 12, 1 / 6, 1 / 3], 0.01);
    expect(rates.map(r => r.share)).toEqual([1 / 12, 1 / 6, 1 / 3]);
    expect(rates[1].rate).toBeCloseTo(2 / 100, 4);
    expect(rates[0].rate).toBeCloseTo(1 / 101, 4);
    expect(rates[2].rate).toBeCloseTo(4 / 98, 4);
  });
  it('says above which share the limit is passed', () => {
    // 12 s / (102 - 12 s) = 0.01
    expect(underShares(groups, [0.1], 0.01).limitPassedAbove).toBeCloseTo(1.02 / 12.12, 4);
    expect(underShares(groups, [0.1], 0.5).limitPassedAbove).toBeNull();
    expect(underShares(groups.map(g => ({ ...g, hits: 0 })), [0.1], 0.01).limitPassedAbove).toBeNull();
  });
  it('names the kinds that never occurred without a blocked member, and takes for them what the others show', () => {
    const clients = { kind: 'accountant', withBlocked: true, size: 9, hits: 3 };
    const r = underShares([...groups, clients], [0, 1], 0.01);
    expect(r.assumedWithout).toEqual(['accountant']);
    expect(r.rates[0].rate).toBe(0);                          // 24 in families, 78 others, 10 clients: nobody
    expect(r.rates[1].rate).toBeCloseTo((12 + 3) / (12 + 78 + 9), 4);
  });
  it('cannot be told when a kind never had a blocked member, or without sellers', () => {
    expect(underShares([family(false, 2, 0)], [0.1], 0.01)).toBeNull();
    expect(underShares([], [0.1], 0.01)).toBeNull();
  });
});
