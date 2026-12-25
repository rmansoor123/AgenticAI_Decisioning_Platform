// plan K3 Task 1: the K3 seed ranges, named once, opened only through assertK3Seed by purpose.
import { describe, it, expect } from 'vitest';
import * as S from '../seeds.js';
import { assertDevelopmentSeeds } from '../farm-dev.js';
import { assertSeeds } from '../farm-eval.js';
import { KEPT_SEEDS, isReservedSeed, FLOOR_SEEDS, K3_NOT_LIVE_SEEDS } from '../../../services/kya/simulator/seed-rules.js';
import { parseOptions } from '../../../services/kya/simulator/cli.js';

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const SETS = {
  train: S.KYA_TRAIN_SEEDS, validation: S.KYA_VALIDATION_SEEDS, test: S.KYA_TEST_SEEDS, calibration: S.KYA_CALIBRATION_SEEDS,
  held_out: S.KYA_K3_HELD_OUT_SEEDS, benchmark: S.KYA_K3_BENCHMARK_SEEDS, parity: [S.KYA_PARITY_SEED],
  live: [S.KYA_K3_SEEDS.live], integration: [S.KYA_K3_SEEDS.integration], smoke: [S.KYA_K3_SEEDS.smoke]
};

describe('K3 seeds', () => {
  it('are the ranges of the plan', () => {
    expect(S.KYA_TRAIN_SEEDS).toEqual([...range(3501, 3540), ...range(4001, 4080)]);   // ruling S30
    expect(S.KYA_VALIDATION_SEEDS).toEqual(range(3541, 3550));
    expect(S.KYA_TEST_SEEDS).toEqual(range(3551, 3560));
    expect(S.KYA_K3_HELD_OUT_SEEDS).toEqual(range(3301, 3306));
    expect(S.KYA_K3_BENCHMARK_SEEDS).toEqual(range(3701, 3706));
    expect(S.KYA_PARITY_SEED).toBe(3590);
    expect(S.KYA_K3_SEEDS).toEqual({ live: 3060, integration: 3063, smoke: 9331 });
    for (const set of [S.KYA_TRAIN_SEEDS, S.KYA_VALIDATION_SEEDS, S.KYA_TEST_SEEDS, S.KYA_K3_HELD_OUT_SEEDS, S.KYA_K3_BENCHMARK_SEEDS, S.KYA_K3_SEEDS]) expect(Object.isFrozen(set)).toBe(true);
  });
  it('are pairwise disjoint and disjoint from the K1 and K2 seeds (calibration is shared with K2 by design)', () => {
    const all = [...Object.values(SETS).flat(), ...S.KYA_FLOOR_SEEDS, ...Object.values(S.KYA_KEPT_SEEDS), ...S.KYA_HELD_OUT_K2_SEEDS, ...Object.values(S.KYA_K2_SEEDS), S.KYA_IT_DEFAULT_SEED, S.KYA_SMOKE_SEED];
    expect(new Set(all).size).toBe(all.length);
  });
  it('a seed is accepted for its own purpose only', () => {
    for (const [purpose, set] of Object.entries(SETS)) {
      for (const seed of set) expect(S.assertK3Seed(seed, purpose)).toBe(seed);
      for (const [other, otherSet] of Object.entries(SETS)) if (other !== purpose) for (const seed of otherSet) expect(() => S.assertK3Seed(seed, purpose), `${seed} as ${purpose}`).toThrow(/seed_purpose_mismatch/);
      for (const seed of [0, 2999, 3011, 3201, 9311]) expect(() => S.assertK3Seed(seed, purpose)).toThrow(/seed_purpose_mismatch/);
    }
    for (const bad of [-1, 10000, 1.5, '3501', undefined]) expect(() => S.assertK3Seed(bad, 'train'), String(bad)).toThrow(/seed_out_of_range/);
    for (const bad of [undefined, 'dry_run', 'toString']) expect(() => S.assertK3Seed(3501, bad), String(bad)).toThrow(/purpose_unknown/);
  });
  it('the K1 and K2 guards keep refusing the K3 ranges, and K2 smoke takes no K3 seed', () => {
    for (const seed of [...SETS.train, ...SETS.validation, ...SETS.test, ...SETS.held_out, ...SETS.benchmark, S.KYA_PARITY_SEED]) {
      expect(() => S.assertK1Seed(seed)).toThrow(/seed_reserved_for_k2_k4/);
      expect(() => S.assertK2EvalSeeds([seed], 'smoke')).toThrow(/seed_reserved/);
    }
    const refusals = [[S.assertK1Seed, /seed_reserved/], [s => assertSeeds([s], 'smoke'), /seed_reserved/], [s => assertSeeds([s], 'calibration'), /seeds_not_the/], [s => assertSeeds([s], 'held_out'), /seeds_not_the/], [s => assertDevelopmentSeeds([s]), /seed_not/]];
    for (const seed of range(4001, 4080)) for (const [guard, error] of refusals) expect(() => guard(seed), String(seed)).toThrow(error);   // Task 7's commands too
    for (const seed of Object.values(S.KYA_K3_SEEDS)) expect(() => S.assertK2EvalSeeds([seed], 'smoke'), String(seed)).toThrow(/seed_reserved/);
  });
  it('seed-rules.js says what seeds.js says; 3060 is kept', () => {
    expect(KEPT_SEEDS).toEqual([...Object.values(S.KYA_KEPT_SEEDS), S.KYA_K2_SEEDS.live, S.KYA_K3_SEEDS.live, ...S.KYA_K4_SEEDS.live]);
    expect(FLOOR_SEEDS).toEqual(S.KYA_FLOOR_SEEDS);
    for (let s = 0; s <= 9999; s++) if (isReservedSeed(s) !== S.isReservedForLaterPhases(s)) throw new Error(`differ at ${s}`);
    expect(KEPT_SEEDS).toContain(3060);
  });
  it('the live CLI refuses the K3 integration and smoke seeds: of the named K3 seeds it takes only the live one', () => {
    for (const seed of Object.values(S.KYA_K3_SEEDS).filter(x => x !== S.KYA_K3_SEEDS.live)) {
      expect(() => parseOptions({ seed: String(seed), 'dry-run': true }), String(seed)).toThrow(/seed_purpose_mismatch/);
      expect(() => S.assertK3Seed(seed, 'live')).toThrow(/seed_purpose_mismatch/);
    }
    expect([...K3_NOT_LIVE_SEEDS]).toEqual([S.KYA_K3_SEEDS.integration, S.KYA_K3_SEEDS.smoke]);
  });
  it('the live CLI takes the K3 live seed and refuses the held-out, training and benchmark seeds', () => {
    expect(parseOptions({ seed: '3060', 'dry-run': true }).seed).toBe(3060);
    for (const seed of [...SETS.held_out, ...SETS.train.filter(s => s < 4000), ...SETS.validation, ...SETS.test, ...SETS.benchmark]) {
      expect(() => parseOptions({ seed: String(seed), 'dry-run': true }), String(seed)).toThrow(/seed_reserved_for_k2_k4/);
    }
  });
});
