// backend/evaluation/ato/seeds.js
/** Every seed set ATO-4 uses, defined once (F5) and disjoint (plan ATO-4 rulings 4, 15, 17). Seeds already used before
 *  ATO-4: calibration train 101-106, reference 201-206 and 301-306, held-out 401-406 (CLAUDE.md, ATO-2). */
const range = (a, b) => Object.freeze(Array.from({ length: b - a + 1 }, (_, i) => a + i));
export const CALIBRATION_SEEDS_USED = Object.freeze([...range(101, 106), ...range(201, 206), ...range(301, 306), ...range(401, 406)]);
export const PARITY_SEED = 777;
export const TRAINING_SPLITS = Object.freeze({
  // anchors > 14 days + 60 min apart: each split's events (history included) are strictly later than the previous split's
  train: Object.freeze({ seeds: range(501, 540), anchor: '2026-10-11T12:00:00.000Z' }),
  validation: Object.freeze({ seeds: range(541, 550), anchor: '2026-10-26T12:00:00.000Z' }),
  test: Object.freeze({ seeds: range(551, 560), anchor: '2026-11-10T12:00:00.000Z' })
});
export const BOOST_SEEDS = range(611, 616);
export const BENCHMARK_SEEDS = range(601, 606);
export const BENCHMARK_ANCHOR = '2026-12-08T12:00:00.000Z';
