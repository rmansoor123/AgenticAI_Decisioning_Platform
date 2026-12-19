import { describe, it, expect } from 'vitest';
import * as S from '../seeds.js';

const all = (xs) => [...xs];
describe('P4 seed sets (R3)', () => {
  it('training worlds 2001-2060 split 40/10/10 with anchors strictly later than the previous split\'s events', () => {
    const { train, validation, test } = S.PAY_TRAINING_SPLITS;
    expect([train.seeds[0], train.seeds.at(-1), validation.seeds[0], validation.seeds.at(-1), test.seeds[0], test.seeds.at(-1)]).toEqual([2001, 2040, 2041, 2050, 2051, 2060]);
    const span = (S.PAY_DATASET_DEFAULTS.historyDays * 24 * 60 + S.PAY_DATASET_DEFAULTS.minutes) * 60000;
    expect(Date.parse(validation.anchor) - span).toBeGreaterThan(Date.parse(train.anchor));
    expect(Date.parse(test.anchor) - span).toBeGreaterThan(Date.parse(validation.anchor));
    expect(Date.parse(S.PAY_DATASET_ANCHOR) - span).toBeGreaterThan(Date.parse(test.anchor));
  });
  it('every set is disjoint from every other and from the spent held-out ranges', () => {
    const sets = {
      calibration: S.PAY_CALIBRATION_SEEDS, reference: S.PAY_REFERENCE_SEEDS, spent: S.PAY_SPENT_HELD_OUT_SEEDS, heldOutP1: S.PAY_HELD_OUT_SEEDS,
      heldOutP2: S.PAY_PREVENTION_HELD_OUT_SEEDS, heldOutP3: S.PAY_DISPUTE_HELD_OUT_SEEDS,
      training: [...S.PAY_TRAINING_SPLITS.train.seeds, ...S.PAY_TRAINING_SPLITS.validation.seeds, ...S.PAY_TRAINING_SPLITS.test.seeds],
      intelligence: S.PAY_INTELLIGENCE_HELD_OUT_SEEDS, benchmark: S.PAY_BENCHMARK_SEEDS, parity: [S.PAY_PARITY_SEED], smoke: [S.PAY_SMOKE_SEED]
    };
    const names = Object.keys(sets);
    for (const a of names) for (const b of names) if (a < b) expect(all(sets[a]).filter(x => all(sets[b]).includes(x)), `${a} vs ${b}`).toEqual([]);
    expect(S.PAY_MODEL_BAND_SEEDS).toBe(S.PAY_CALIBRATION_SEEDS);
    expect(all(S.PAY_SPENT_HELD_OUT_RANGES)).toEqual([...S.PAY_REFERENCE_SEEDS, ...S.PAY_SPENT_HELD_OUT_SEEDS, ...S.PAY_HELD_OUT_SEEDS, ...S.PAY_PREVENTION_HELD_OUT_SEEDS, ...S.PAY_DISPUTE_HELD_OUT_SEEDS]);
    expect(all(S.PAY_INTELLIGENCE_HELD_OUT_SEEDS)).toEqual([1701, 1702, 1703, 1704, 1705, 1706]);
    expect(all(S.PAY_BENCHMARK_SEEDS)).toEqual([1801, 1802, 1803, 1804, 1805, 1806]);
  });
});
