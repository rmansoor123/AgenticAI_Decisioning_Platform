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
/** P4 (plan P4 rulings 5-6, R3): model training worlds, each seed its own world; anchors put every split strictly after the
 *  previous one's events (history + live window = 14 d + 60 min). Fit on train only; validation / test are reported. */
export const PAY_TRAINING_SPLITS = Object.freeze({
  train: Object.freeze({ seeds: range(2001, 2040), anchor: '2026-09-10T12:00:00.000Z' }),
  validation: Object.freeze({ seeds: range(2041, 2050), anchor: '2026-10-01T12:00:00.000Z' }),
  test: Object.freeze({ seeds: range(2051, 2060), anchor: '2026-10-22T12:00:00.000Z' })
});
/** Model bands (and the one permitted campaign-threshold check) are chosen on the calibration seeds only (R3). */
export const PAY_MODEL_BAND_SEEDS = PAY_CALIBRATION_SEEDS;
/** Fresh held-out seeds, each evaluated ONCE (write-once reports): the model + boost evaluation and the benchmark episode. */
export const PAY_INTELLIGENCE_HELD_OUT_SEEDS = range(1701, 1706);
export const PAY_BENCHMARK_SEEDS = range(1801, 1806);
/** The Node <-> Python parity fixture is captured on this seed only. */
export const PAY_PARITY_SEED = 1990;
/** Free smoke runs of the benchmark / evaluation CLIs (never a held-out seed; tests and subagents use it). */
export const PAY_SMOKE_SEED = 9801;
/** Every range already seen or spent before P4 (reference 1201-1206 and the held-out sets of P1-P3): never reused. */
export const PAY_SPENT_HELD_OUT_RANGES = Object.freeze([...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS, ...PAY_PREVENTION_HELD_OUT_SEEDS, ...PAY_DISPUTE_HELD_OUT_SEEDS]);
