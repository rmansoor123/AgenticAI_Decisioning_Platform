// backend/services/kya/simulator/seed-rules.js — the K1 seed rules the simulator applies (plan K1 R11). The simulator may not
// import evaluation code, so the ranges are restated here and pinned to evaluation/kya/seeds.js by floor-eval.test.js.
export const FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const isReservedSeed = (s) => (s >= 3101 && s <= 3106) || (s >= 3201 && s <= 3999);
