// plan K5 Task 7: the seeds of the held-out purchases, by purpose, and refused by everything else.
import { describe, it, expect } from 'vitest';
import * as S from '../seeds.js';
import { assertSeeds } from '../farm-eval.js';
import { assertDevelopmentSeeds } from '../farm-dev.js';
import { parseOptions } from '../../../services/kya/simulator/cli.js';

const HELD_OUT = [3801, 3802, 3803, 3804, 3805, 3806];
describe('K5 seeds', () => {
  it('are those of the brief', () => {
    expect(S.KYA_K5_SEEDS).toEqual({ held_out_k5: HELD_OUT, smoke: [3811] });
    for (const set of [S.KYA_K5_SEEDS, ...Object.values(S.KYA_K5_SEEDS)]) expect(Object.isFrozen(set)).toBe(true);
  });
  it('open for their own purpose, as a whole set', () => {
    expect(S.assertK5Seeds(HELD_OUT, 'held_out_k5')).toEqual(HELD_OUT);
    expect(S.assertK5Seeds([3811], 'smoke')).toEqual([3811]);
    for (const [seeds, purpose] of [[[3801], 'held_out_k5'], [[...HELD_OUT, 3811], 'held_out_k5'], [[3801, 3801, 3802, 3803, 3804, 3805], 'held_out_k5'], [[3811], 'held_out_k5'], [HELD_OUT, 'smoke'], [[3801], 'smoke'], [[3201], 'smoke'], [undefined, 'smoke']]) {
      expect(() => S.assertK5Seeds(seeds, purpose), `${seeds} as ${purpose}`).toThrow(`seeds_not_the_${purpose}_set`);
    }
    for (const purpose of [undefined, 'held_out', 'toString']) expect(() => S.assertK5Seeds([3811], purpose)).toThrow('purpose_unknown');
  });
  it('are refused by every other guard', () => {
    for (const seed of [...HELD_OUT, 3811]) {
      const guards = [
        () => S.assertK1Seed(seed), ...['smoke', 'calibration', 'held_out'].map(p => () => S.assertK2EvalSeeds([seed], p)), ...['train', 'validation', 'test', 'calibration', 'held_out', 'benchmark', 'parity', 'live', 'integration', 'smoke'].map(p => () => S.assertK3Seed(seed, p)),
        ...Object.keys(S.KYA_K4_SEEDS).map(p => () => S.assertK4Seed(seed, p)), ...['smoke', 'calibration', 'held_out'].map(p => () => assertSeeds([seed], p)), () => assertDevelopmentSeeds([seed]),
        ...[undefined, 'k1', 'k2', 'k4'].map(profile => () => parseOptions({ seed: String(seed), 'dry-run': true, ...(profile ? { profile } : {}) }))
      ];
      guards.forEach((guard, i) => expect(guard, `${seed}, guard ${i}`).toThrow(/seed/));
    }
  });
});
