// backend/evaluation/payments/seeds.js — every seed set Payments P1 uses, defined once (F5) and disjoint (ruling 16).
const range = (a, b) => Object.freeze(Array.from({ length: b - a + 1 }, (_, i) => a + i));
export const PAY_CALIBRATION_SEEDS = range(1101, 1106);
/** Seen by the plan-writer's offline prototype (plan ruling 16): reported, never used for selection. */
export const PAY_REFERENCE_SEEDS = range(1201, 1206);
export const PAY_HELD_OUT_SEEDS = range(1301, 1306);
export const PAY_DATASET_ANCHOR = '2026-12-10T12:00:00.000Z';
export const PAY_DATASET_DEFAULTS = Object.freeze({ buyers: 150, merchants: 20, minutes: 60, historyDays: 14 });
/** Evaluation-only hash key (features depend on hash EQUALITY only, never on the key; never the live key). */
export const EVAL_SECRET = 'e7'.repeat(32);
