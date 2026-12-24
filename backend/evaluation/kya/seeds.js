// backend/evaluation/kya/seeds.js — the KYA seed block, named once (spec §11, plan K1 R11, ruling 20). K1 evaluates the
// cryptographic floor on 3011-3016 (not a held-out set: K1 tunes nothing; the report is write-once anyway). Calibration
// 3101-3106 and every held-out range 3201+ (3201-3206 K2, 3301-3306 K3, 3401-3406 K4, the rest of the block unassigned)
// belong to K2-K4 and are refused for every run and evaluation. Kept live run 3030, WS check 3031, integration default 3047.
export const KYA_FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const KYA_CALIBRATION_SEEDS = Object.freeze([3101, 3102, 3103, 3104, 3105, 3106]);
export const KYA_KEPT_SEEDS = Object.freeze({ live: 3030, ws: 3031 });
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
