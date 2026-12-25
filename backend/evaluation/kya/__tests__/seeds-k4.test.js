// plan K4 Task 5 (ruling U11): the K4 seeds, by purpose, and the guard inside planning and playing. Planning is a stub here: this file
// names reserved seeds, and they must never be planned.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const planned = vi.hoisted(() => []);
vi.mock('../../../services/kya/simulator/plan-k2.js', async (original) => ({ ...await original(), planK2Run: ({ seed }) => { planned.push(seed); throw Object.assign(new Error('planned'), { code: 'planned' }); } }));
const S = await import('../seeds.js');
const { KEPT_SEEDS, isReservedSeed } = await import('../../../services/kya/simulator/seed-rules.js');
const { planK4Run } = await import('../../../services/kya/simulator/plan-k4.js');
const { runEpisode } = await import('../friendly-fraud/episode.js');
const { parseOptions } = await import('../../../services/kya/simulator/cli.js');

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const RESERVED = [...S.KYA_CALIBRATION_SEEDS, ...S.KYA_HELD_OUT_K2_SEEDS, ...S.KYA_K3_HELD_OUT_SEEDS, ...S.KYA_K4_SEEDS.held_out, ...S.KYA_K3_BENCHMARK_SEEDS, S.KYA_PARITY_SEED, 4001, 4080, 3999];
beforeEach(() => { planned.length = 0; });

describe('K4 seeds', () => {
  it('are those of the rulings', () => {
    expect(S.KYA_K4_SEEDS).toEqual({ development: range(1, 99), smoke: [9341], calibration: [...S.KYA_CALIBRATION_SEEDS], held_out: range(3401, 3406), live: [3070], disposable: [3071], integration: [3073] });
    for (const set of [S.KYA_K4_SEEDS, ...Object.values(S.KYA_K4_SEEDS)]) expect(Object.isFrozen(set)).toBe(true);
    expect(KEPT_SEEDS).toContain(3070);
  });
  it('belong to nobody else (calibration is shared)', () => {
    const { calibration: _shared, ...own } = S.KYA_K4_SEEDS;
    const others = [...S.KYA_FLOOR_SEEDS, ...Object.values(S.KYA_KEPT_SEEDS), ...S.KYA_CALIBRATION_SEEDS, ...S.KYA_HELD_OUT_K2_SEEDS, ...Object.values(S.KYA_K2_SEEDS), ...S.KYA_TRAIN_SEEDS, ...S.KYA_VALIDATION_SEEDS, ...S.KYA_TEST_SEEDS, ...S.KYA_K3_HELD_OUT_SEEDS, ...S.KYA_K3_BENCHMARK_SEEDS, S.KYA_PARITY_SEED, ...S.KYA_K3_SEEN_SEEDS, ...Object.values(S.KYA_K3_SEEDS), S.KYA_IT_DEFAULT_SEED, S.KYA_SMOKE_SEED];
    const all = [...Object.values(own).flat(), ...new Set(others)];
    expect(new Set(all).size).toBe(all.length);
  });
  it('a seed is accepted for its own purpose only', () => {
    for (const [purpose, set] of Object.entries(S.KYA_K4_SEEDS)) {
      for (const seed of set) expect(S.assertK4Seed(seed, purpose)).toBe(seed);
      for (const seed of [0, 100, 3030, 3060, 3201, 3301, 9311, ...Object.entries(S.KYA_K4_SEEDS).filter(([k]) => k !== purpose).flatMap(([, s]) => s)]) expect(() => S.assertK4Seed(seed, purpose), `${seed} as ${purpose}`).toThrow('seed_purpose_mismatch');
    }
    for (const bad of [-1, 10000, 1.5, '7', undefined]) expect(() => S.assertK4Seed(bad, 'development')).toThrow('seed_out_of_range');
    for (const bad of [undefined, 'toString', 'k4']) expect(() => S.assertK4Seed(7, bad)).toThrow('purpose_unknown');
  });
  it('planning and playing refuse a reserved seed before anything is planned, whatever the caller says it is for', async () => {
    for (const seed of RESERVED) {
      for (const purpose of ['development', 'smoke', 'live', undefined]) {
        expect(() => planK4Run({ runId: `KSIM-${seed}_20261221T1200`, seed, purpose })).toThrow(/seed_purpose_mismatch|purpose_unknown/);
        await expect(runEpisode({ seed, purpose })).rejects.toThrow(/seed_purpose_mismatch|purpose_unknown/);
      }
    }
    for (const seed of [3070, 3071, 3073, 9341]) expect(() => planK4Run({ runId: `KSIM-${seed}_20261221T1200`, seed, purpose: 'development' })).toThrow('seed_purpose_mismatch');
    expect(planned).toEqual([]);
    expect(() => planK4Run({ runId: 'KSIM-7_20261221T1200', seed: 7, purpose: 'development' })).toThrow('planned');   // the stub is where planning happens
    expect(planned).toEqual([7]);
  });
  it('the simulator: --profile k4 takes the live, the disposable and the development seeds; no other profile takes a K4 seed', () => {
    const options = (seed, profile) => parseOptions({ seed: String(seed), 'dry-run': true, ...(profile ? { profile } : {}) });
    for (const seed of [3070, 3071, 7]) expect(options(seed, 'k4')).toMatchObject({ seed, profile: 'k4' });
    for (const seed of RESERVED.filter(s => isReservedSeed(s) || s >= 4001)) expect(() => options(seed, 'k4'), String(seed)).toThrow('seed_reserved_for_k2_k4');
    for (const seed of [3073, 9341, 3030, 3032, 3060, 3047, 0, 100]) expect(() => options(seed, 'k4'), String(seed)).toThrow('seed_purpose_mismatch');
    for (const seed of [3070, 3071, 3073, 9341]) for (const profile of [undefined, 'k1', 'k2']) expect(() => options(seed, profile)).toThrow('seed_purpose_mismatch');
    expect(planned).toEqual([]);
  });
  it('a K2 smoke run takes no K4 seed', () => {
    for (const seed of [3070, 3071, 3073, 9341]) expect(() => S.assertK2EvalSeeds([seed], 'smoke')).toThrow('seed_reserved');
  });
});
