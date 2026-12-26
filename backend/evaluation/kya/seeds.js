// backend/evaluation/kya/seeds.js — the KYA seed block, named once (spec §11, plan K1 R11, ruling 20). K1 evaluates the
// cryptographic floor on 3011-3016 (not a held-out set: K1 tunes nothing; the report is write-once anyway). Calibration
// 3101-3106 and every held-out range 3201+ (3201-3206 K2, 3301-3306 K3, 3401-3406 K4, 3801-3806 K5, the rest of the block unassigned)
// belong to K2-K5 and are refused for every run and evaluation. Kept live run 3030, WS check 3031, integration default 3047.
// K3 opens its own ranges through assertK3Seed only, by purpose; K4 through assertK4Seed, which stands in the simulator's
// seed-rules.js because planK4Run itself calls it (development 1-99, held-out 3401-3406, live 3070, disposable 3071, integration 3073).
import { K4_NAMED_SEEDS, K4_SEED_SETS, assertK4Seed } from '../../services/kya/simulator/seed-rules.js';

export { K4_SEED_SETS as KYA_K4_SEEDS, assertK4Seed };
export const KYA_FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const KYA_CALIBRATION_SEEDS = Object.freeze([3101, 3102, 3103, 3104, 3105, 3106]);
export const KYA_KEPT_SEEDS = Object.freeze({ live: 3030, ws: 3031 });
/** K2: used once, by the held-out evaluation. */
export const KYA_HELD_OUT_K2_SEEDS = Object.freeze([3201, 3202, 3203, 3204, 3205, 3206]);
/** K2 on the real stack: the kept live run, a disposable one, the integration suite. */
export const KYA_K2_SEEDS = Object.freeze({ live: 3032, disposable: 3033, integration: 3048 });
export const KYA_IT_DEFAULT_SEED = 3047;
export const KYA_SMOKE_SEED = 9311;
const range = (from, to) => Object.freeze(Array.from({ length: to - from + 1 }, (_, i) => from + i));
/** K3 model: training (120 seeds, ruling S30), validation, test. */
export const KYA_TRAIN_SEEDS = Object.freeze([...range(3501, 3540), ...range(4001, 4080)]);
export const KYA_VALIDATION_SEEDS = range(3541, 3550);
export const KYA_TEST_SEEDS = range(3551, 3560);
/** K3: each used once. */
export const KYA_K3_HELD_OUT_SEEDS = range(3301, 3306);
export const KYA_K3_BENCHMARK_SEEDS = range(3701, 3706);
/** K3 model-serving parity. */
export const KYA_PARITY_SEED = 3590;
/** Seen while the simulator and the farm rule were made (K3 Tasks 2b and 3): good for no training, calibration or evaluation. */
export const KYA_K3_SEEN_SEEDS = Object.freeze([...range(1900, 1959), ...range(2000, 2099), ...range(2180, 2199), ...range(2200, 2239), ...range(2300, 2339)]);
/** K3 on the real stack and the CLI smoke: the kept live run, the integration suite, the smoke. */
export const KYA_K3_SEEDS = Object.freeze({ live: 3060, integration: 3063, smoke: 9331 });
export const KYA_EVAL_ANCHOR = '2026-12-21T12:00:00.000Z';
/** K1 refuses calibration and every held-out seed of the KYA block. The same ranges as in the simulator's seed-rules.js, which is frozen: the
 *  training seeds from 4001 on are refused beside it, below. */
export const isReservedForLaterPhases = (seed) => (seed >= 3101 && seed <= 3106) || (seed >= 3201 && seed <= 3999);
export function assertK1Seed(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) throw Object.assign(new Error('seed_out_of_range'), { code: 'seed_out_of_range' });
  if (isReservedForLaterPhases(seed) || KYA_TRAIN_SEEDS.includes(seed)) throw Object.assign(new Error('seed_reserved_for_k2_k4'), { code: 'seed_reserved_for_k2_k4' });
  return seed;
}

const K2_EVAL_SETS = Object.freeze({ calibration: KYA_CALIBRATION_SEEDS, held_out: KYA_HELD_OUT_K2_SEEDS });
/** The seeds an offline K2 evaluation may plan. `calibration` and `held_out`: exactly that set, so neither can be tried in part
 *  or with the other; `smoke`: distinct seeds that belong to no set and to no run on the real stack. */
export function assertK2EvalSeeds(seeds, purpose) {
  const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
  if (!Array.isArray(seeds) || !seeds.length || new Set(seeds).size !== seeds.length || !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 9999)) refuse('seeds_invalid');
  if (Object.hasOwn(K2_EVAL_SETS, purpose)) {
    const set = K2_EVAL_SETS[purpose];
    if (seeds.length !== set.length || !set.every(s => seeds.includes(s))) refuse(`seeds_not_the_${purpose}_set`);
  } else if (purpose === 'smoke') {
    const taken = [...KYA_FLOOR_SEEDS, ...Object.values(KYA_KEPT_SEEDS), ...Object.values(KYA_K2_SEEDS), ...Object.values(KYA_K3_SEEDS), ...K4_NAMED_SEEDS, KYA_IT_DEFAULT_SEED];
    if (seeds.some(s => isReservedForLaterPhases(s) || KYA_TRAIN_SEEDS.includes(s) || taken.includes(s))) refuse('seed_reserved');
  } else refuse('purpose_unknown');
  return seeds;
}

/** Calibration is shared with K2 (spec §11). */
const K3_SETS = Object.freeze({
  train: KYA_TRAIN_SEEDS, validation: KYA_VALIDATION_SEEDS, test: KYA_TEST_SEEDS, calibration: KYA_CALIBRATION_SEEDS,
  held_out: KYA_K3_HELD_OUT_SEEDS, benchmark: KYA_K3_BENCHMARK_SEEDS, parity: Object.freeze([KYA_PARITY_SEED]),
  live: Object.freeze([KYA_K3_SEEDS.live]), integration: Object.freeze([KYA_K3_SEEDS.integration]), smoke: Object.freeze([KYA_K3_SEEDS.smoke])
});
/** The only way into the K3 ranges: a seed is taken for the purpose it is named for, and for no other. */
export function assertK3Seed(seed, purpose) {
  const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) refuse('seed_out_of_range');
  if (!Object.hasOwn(K3_SETS, purpose)) refuse('purpose_unknown');
  if (!K3_SETS[purpose].includes(seed)) refuse('seed_purpose_mismatch');
  return seed;
}

/** K5: purchases with the held-out page texts, used once by hijack-classifier/held-out.js, and its rehearsal. In the block that every other guard refuses. */
export const KYA_K5_SEEDS = Object.freeze({ held_out_k5: range(3801, 3806), smoke: Object.freeze([3811]) });
/** The only way into them: the whole set of a purpose, so that none is tried alone. */
export function assertK5Seeds(seeds, purpose) {
  const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
  if (!Object.hasOwn(KYA_K5_SEEDS, purpose)) refuse('purpose_unknown');
  const set = KYA_K5_SEEDS[purpose];
  if (!Array.isArray(seeds) || seeds.length !== set.length || !set.every(s => seeds.includes(s))) refuse(`seeds_not_the_${purpose}_set`);
  return seeds;
}
