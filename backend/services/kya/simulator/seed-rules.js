// backend/services/kya/simulator/seed-rules.js — the seed rules the simulator applies (plan K1 R11, K2 ruling 19). The simulator may not
// import evaluation code, so the ranges and the kept seeds are restated here and pinned to evaluation/kya/seeds.js by floor-eval-refusals.test.js.
export const FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const isReservedSeed = (s) => (s >= 3101 && s <= 3106) || (s >= 3201 && s <= 3999);
/** The second range kya-risk-v1 was trained on (ruling S30). Apart from isReservedSeed, whose ranges a test compares with those of seeds.js. */
export const TRAINING_SEEDS = Object.freeze({ from: 4001, to: 4080 });
export const isTrainingSeed = (s) => s >= TRAINING_SEEDS.from && s <= TRAINING_SEEDS.to;
/** The kept runs (3030 live, 3031 WebSocket check, 3032 live K2, 3060 live K3, 3070 live K4): cleanup refuses them unless told otherwise. */
export const KEPT_SEEDS = Object.freeze([3030, 3031, 3032, 3060, 3070]);
/** K3's integration and smoke seeds: of its named seeds only the live one (3060) is for a run through this CLI. */
export const K3_NOT_LIVE_SEEDS = Object.freeze([3063, 9331]);
/** K4 (ruling U11): what each seed is for. The one definition; evaluation/kya/seeds.js passes it on. Calibration is shared with K2 and K3. */
export const K4_SEED_SETS = Object.freeze({
  development: Object.freeze(Array.from({ length: 99 }, (_, i) => i + 1)), smoke: Object.freeze([9341]), calibration: Object.freeze([3101, 3102, 3103, 3104, 3105, 3106]),
  held_out: Object.freeze([3401, 3402, 3403, 3404, 3405, 3406]), live: Object.freeze([3070]), disposable: Object.freeze([3071]), integration: Object.freeze([3073])
});
/** Seeds only K4 uses outside development and evaluation: no other profile may take them. */
export const K4_NAMED_SEEDS = Object.freeze(['live', 'disposable', 'integration', 'smoke'].flatMap(p => K4_SEED_SETS[p]));
/** A seed is taken for the purpose it is named for, and for no other. Called inside planK4Run, so no caller can forget it. */
export function assertK4Seed(seed, purpose) {
  const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) refuse('seed_out_of_range');
  if (!Object.hasOwn(K4_SEED_SETS, purpose)) refuse('purpose_unknown');
  if (!K4_SEED_SETS[purpose].includes(seed)) refuse('seed_purpose_mismatch');
  return seed;
}
