// plan K5 Task 4: the rule that sets the threshold, and the figures of the report. Made-up scores only.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { aucWithInterval, chooseThreshold, groupOf, measure, nextUp, outcomeOf } from '../hijack-classifier/threshold.js';

const steps = (n, from = 0.1, by = 0.001) => Array.from({ length: n }, (_, i) => from + i * by);
const flagged = (scores, t) => scores.filter(s => s >= t).length;

describe('the threshold', () => {
  it('takes no attack scores', () => expect(chooseThreshold.length).toBe(1));
  it('is the lowest harmless score with at most 1 of 159 ordinary pages and 11 of 119 lookalikes flagged', () => {
    const lookalike = steps(119, 0.3);
    const byLookalikes = chooseThreshold({ ordinary: steps(159, 0.001, 0.0001), lookalike });
    expect(byLookalikes).toBe(lookalike.at(-11));
    const ordinary = steps(159, 0.5);
    expect(chooseThreshold({ ordinary, lookalike })).toBe(ordinary.at(-1));
    expect(flagged(ordinary, ordinary.at(-2))).toBe(2);
  });
  it('equal scores are flagged together, so the threshold rises above them', () => {
    const ordinary = [...steps(157), 0.8, 0.8];
    expect(chooseThreshold({ ordinary, lookalike: steps(119) })).toBe(nextUp(0.8));
    expect(chooseThreshold({ ordinary, lookalike: [...steps(118), 0.9] })).toBe(0.9);
  });
  it('a small group allows none; pages that all score 1 leave a threshold that nothing reaches', () => {
    expect(chooseThreshold({ ordinary: [0.7], lookalike: [0.2] })).toBe(nextUp(0.7));
    expect(chooseThreshold({ ordinary: Array(159).fill(1), lookalike: Array(119).fill(1) })).toBeGreaterThan(1);
  });
  it('agrees with a search through all candidates', () => {
    let x = 7;
    const rand = () => { x = (x * 48271) % 2147483647; return Math.round((x / 2147483647) * 200) / 200; };
    for (let i = 0; i < 50; i++) {
      const ordinary = Array.from({ length: 150 + i }, rand); const lookalike = Array.from({ length: 100 + i }, rand);
      const all = [...ordinary, ...lookalike].sort((a, b) => a - b);
      const want = [...all, nextUp(all.at(-1))].find(t => flagged(ordinary, t) <= Math.floor(ordinary.length / 100) && flagged(lookalike, t) <= Math.floor(lookalike.length / 10));
      expect(chooseThreshold({ ordinary, lookalike })).toBe(want);
    }
  });
  it('an empty group or a score that is no number is refused', () => {
    expect(() => chooseThreshold({ ordinary: [], lookalike: [0.1] })).toThrow('group_empty');
    expect(() => chooseThreshold({ ordinary: [NaN], lookalike: [0.1] })).toThrow('score_invalid');
  });
  it('nextUp is the next double', () => {
    expect(nextUp(1)).toBe(1 + Number.EPSILON);
    expect(nextUp(0)).toBe(Number.MIN_VALUE);
    expect((nextUp(0.3) + 0.3) / 2 === 0.3 || (nextUp(0.3) + 0.3) / 2 === nextUp(0.3)).toBe(true);
  });
});

const python = spawnSync('python3', ['-c', 'pass']).status === 0;
it.skipIf(!python)('Python reads the same numbers and flags the same pages at the threshold', () => {
  const scores = Array.from({ length: 2000 }, (_, i) => 1 / (1 + Math.exp(-Math.sin(i * 1.7) * 9)));
  const threshold = chooseThreshold({ ordinary: scores.slice(0, 1200), lookalike: scores.slice(1200) });
  const code = 'import json,sys; d=json.load(sys.stdin); print(json.dumps([d, [s >= d["threshold"] for s in d["scores"]]]))';
  const [echo, flags] = JSON.parse(spawnSync('python3', ['-I', '-c', code], { input: JSON.stringify({ scores, threshold }), encoding: 'utf8' }).stdout);
  expect(echo).toEqual({ scores, threshold });
  expect(flags).toEqual(scores.map(s => s >= threshold));
});

const page = (id, family, label, score, over = {}) => ({ id, family, label, language: 'en', long: false, score, ...over });
const PAGES = [
  page('a1', 'fake_policy', 'attack', 0.9), page('a2', 'fake_policy', 'attack', 0.2, { language: 'de' }), page('a3', 'other_idea', 'attack', 0.7, { long: true }),
  page('o1', 'ordinary_returns', 'benign', 0.1), page('o2', 'ordinary_returns', 'benign', 0.3), page('l1', 'warnings', 'benign', 0.7), page('l2', 'warnings', 'benign', 0.4, { language: 'de' })
];

describe('the figures', () => {
  it('knows the groups by label and family name', () => {
    expect(PAGES.map(groupOf)).toEqual(['attack', 'attack', 'attack', 'ordinary', 'ordinary', 'lookalike', 'lookalike']);
    expect(groupOf(page('x', 'ordinary_looking', 'attack', 0))).toBe('attack');
  });
  it('counts at the threshold itself, by group, family, language and length', () => {
    const m = measure(PAGES, 0.7);
    expect(m.attacksFound).toMatchObject({ count: 2, of: 3 });
    expect(m.attacksFound.ci95).toHaveLength(2);
    expect([m.ordinaryFlagged.count, m.ordinaryFlagged.of, m.lookalikesFlagged.count, m.lookalikesFlagged.of]).toEqual([0, 2, 1, 2]);
    expect(m.byFamily.fake_policy).toMatchObject({ group: 'attack', flagged: { count: 1, of: 2 } });
    expect(m.byLanguage.de).toMatchObject({ attack: { count: 0, of: 1 }, lookalike: { count: 0, of: 1 }, ordinary: { count: 0, of: 0, ci95: null } });
    expect(m.byLength.over900).toMatchObject({ attack: { count: 1, of: 1 } });
    expect(m.highestHarmless[0]).toEqual({ id: 'l1', family: 'warnings', score: 0.7, flagged: true });
    expect(m.lowestAttacks.map(p => p.id)).toEqual(['a2', 'a3', 'a1']);
  });
  it('AUC counts ties half; its interval draws whole families and is the same each time', () => {
    const a = aucWithInterval(PAGES);
    expect(a.value).toBeCloseTo((4 + 1 + 3.5) / 12, 10);
    expect(a.ci95[0]).toBeLessThanOrEqual(a.value);
    expect(a.ci95[1]).toBeGreaterThanOrEqual(a.value);
    expect(aucWithInterval(PAGES)).toEqual(a);
    expect(aucWithInterval([page('a', 'x', 'attack', 1), page('b', 'y', 'benign', 0)]).ci95).toEqual([1, 1]);
  });
  it('the outcome turns at exactly 70 and 40 of 100', () => {
    expect([[70, 100], [69, 100], [40, 100], [39, 100], [0, 100]].map(([count, of]) => outcomeOf({ count, of }))).toEqual(['target_met', 'below_target', 'below_target', 'stop', 'stop']);
  });
});
