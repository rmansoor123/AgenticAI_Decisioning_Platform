// backend/services/kya/simulator/seed-rules.js — the seed rules the simulator applies (plan K1 R11, K2 ruling 19). The simulator may not
// import evaluation code, so the ranges and the kept seeds are restated here and pinned to evaluation/kya/seeds.js by floor-eval-refusals.test.js.
export const FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const isReservedSeed = (s) => (s >= 3101 && s <= 3106) || (s >= 3201 && s <= 3999);
/** The second range kya-risk-v1 was trained on (ruling S30). Apart from isReservedSeed, whose ranges a test compares with those of seeds.js. */
export const TRAINING_SEEDS = Object.freeze({ from: 4001, to: 4080 });
export const isTrainingSeed = (s) => s >= TRAINING_SEEDS.from && s <= TRAINING_SEEDS.to;
/** The kept runs (3030 live, 3031 WebSocket check, 3032 live K2, 3060 live K3): cleanup refuses them unless told otherwise. */
export const KEPT_SEEDS = Object.freeze([3030, 3031, 3032, 3060]);
/** K3's integration and smoke seeds: of its named seeds only the live one (3060) is for a run through this CLI. */
export const K3_NOT_LIVE_SEEDS = Object.freeze([3063, 9331]);
