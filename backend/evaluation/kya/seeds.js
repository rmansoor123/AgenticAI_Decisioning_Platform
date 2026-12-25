// backend/evaluation/kya/seeds.js — the KYA seed block, named once (spec §11, plan K1 R11, ruling 20). K1 evaluates the
// cryptographic floor on 3011-3016 (not a held-out set: K1 tunes nothing; the report is write-once anyway). Calibration
// 3101-3106 and every held-out range 3201+ (3201-3206 K2, 3301-3306 K3, 3401-3406 K4, the rest of the block unassigned)
// belong to K2-K4 and are refused for every run and evaluation. Kept live run 3030, WS check 3031, integration default 3047.
export const KYA_FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const KYA_CALIBRATION_SEEDS = Object.freeze([3101, 3102, 3103, 3104, 3105, 3106]);
export const KYA_KEPT_SEEDS = Object.freeze({ live: 3030, ws: 3031 });
/** K2: used once, by the held-out evaluation. */
export const KYA_HELD_OUT_K2_SEEDS = Object.freeze([3201, 3202, 3203, 3204, 3205, 3206]);
/** K2 on the real stack: the kept live run, a disposable one, the integration suite. */
export const KYA_K2_SEEDS = Object.freeze({ live: 3032, disposable: 3033, integration: 3048 });
export const KYA_IT_DEFAULT_SEED = 3047;
export const KYA_SMOKE_SEED = 9311;
export const KYA_EVAL_ANCHOR = '2026-12-21T12:00:00.000Z';
/** K1 refuses calibration and every held-out seed of the KYA block. */
export const isReservedForLaterPhases = (seed) => (seed >= 3101 && seed <= 3106) || (seed >= 3201 && seed <= 3999);
export function assertK1Seed(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) throw Object.assign(new Error('seed_out_of_range'), { code: 'seed_out_of_range' });
  if (isReservedForLaterPhases(seed)) throw Object.assign(new Error('seed_reserved_for_k2_k4'), { code: 'seed_reserved_for_k2_k4' });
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
    const taken = [...KYA_FLOOR_SEEDS, ...Object.values(KYA_KEPT_SEEDS), ...Object.values(KYA_K2_SEEDS), KYA_IT_DEFAULT_SEED];
    if (seeds.some(s => isReservedForLaterPhases(s) || taken.includes(s))) refuse('seed_reserved');
  } else refuse('purpose_unknown');
  return seeds;
}
