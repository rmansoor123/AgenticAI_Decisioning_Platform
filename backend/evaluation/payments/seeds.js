// backend/evaluation/payments/seeds.js — every seed set Payments P1 uses, defined once (F5) and disjoint (ruling 16).
const range = (a, b) => Object.freeze(Array.from({ length: b - a + 1 }, (_, i) => a + i));
/** Fitting: the search sees only these. */
export const PAY_CALIBRATION_SEEDS = range(1101, 1106);
/** Seen by the plan-writer's offline prototype (plan ruling 16): reported, never used for selection. */
export const PAY_REFERENCE_SEEDS = range(1201, 1206);
/** SPENT: these held-out seeds decided the earlier pay-weights-v1 adoption (pay-calibration-v1, on the simulator before the
 *  final-review I1 fix). Their results are known, so they never judge a new candidate again. */
export const PAY_SPENT_HELD_OUT_SEEDS = range(1301, 1306);
/** The current held-out seeds (pay-calibration-v2, after the I1 simulator fix): evaluated ONCE, after the weights are frozen. */
export const PAY_HELD_OUT_SEEDS = range(1401, 1406);
/** The held-out set each calibration config is judged on (versioned; the CLI refuses a config not listed here). */
export const PAY_HELD_OUT_SETS = Object.freeze({ 'pay-calibration-v1': PAY_SPENT_HELD_OUT_SEEDS, 'pay-calibration-v2': PAY_HELD_OUT_SEEDS });
export const PAY_DATASET_ANCHOR = '2026-12-10T12:00:00.000Z';
export const PAY_DATASET_DEFAULTS = Object.freeze({ buyers: 150, merchants: 20, minutes: 60, historyDays: 14 });
/** Evaluation-only hash key (features depend on hash EQUALITY only, never on the key; never the live key). */
export const EVAL_SECRET = 'e7'.repeat(32);
/** P2 prevention (plan P2 ruling 18): thresholds are chosen on the calibration seeds only. */
export const PAY_PREVENTION_SELECTION_SEEDS = PAY_CALIBRATION_SEEDS;
/** P2 prevention held-out: fresh (never evaluated before P2 Task 9); evaluated ONCE, the report is write-once. */
export const PAY_PREVENTION_HELD_OUT_SEEDS = range(1501, 1506);
/** P3 disputes (plan P3 ruling 16): nothing is selected in P3; the calibration seeds give the reported baseline and the fresh
 *  held-out seeds 1601-1606 are evaluated ONCE (write-once report). */
export const PAY_DISPUTE_SEEDS = PAY_CALIBRATION_SEEDS;
export const PAY_DISPUTE_HELD_OUT_SEEDS = range(1601, 1606);
