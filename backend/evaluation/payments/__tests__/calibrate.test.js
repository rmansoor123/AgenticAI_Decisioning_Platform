// R7 / ruling 16: rowScore IS the production scoring core (valueAndBand); the search is deterministic and bounded; targets
// and seeds are fixed before the run; the CLI never overwrites a weights file or the active version.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { buildDataset } from '../datasets.js';
import { rowScore, evaluateWeights, searchWeights, meetsTargets, objective, toWeightsFile, OBJECTIVE_PATTERNS } from '../calibrate.js';
import { loadCalibrationConfig, validateCalibrationConfig, assertWritable, reportPathFor, DEFAULT_CONFIG } from '../calibrate-cli.js';
import { PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_HELD_OUT_SEEDS, PAY_SPENT_HELD_OUT_SEEDS, PAY_HELD_OUT_SETS } from '../seeds.js';
import { scoreFeatures, valueAndBand, validateWeights } from '../../../agents/core/payment-risk/scorer.js';
import { FEATURE_IDS } from '../../../agents/core/payment-risk/features.js';
import { PAYMENTS_WEIGHTS, ACTIVE_WEIGHTS_FILE, loadPaymentsWeights, weightsUrl } from '../../../services/payments/scoring.js';
import { PATTERNS } from '../../../services/payments/simulator/plan.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };
const V0 = loadPaymentsWeights(weightsUrl('pay-weights-v0.json'));   // fixed numbers for the hand-built cases (independent of adoption)
let ds;
const data = async () => (ds ||= [await buildDataset(1104, SMALL)]);

describe('calibration', () => {
  it('rowScore equals scoreFeatures on every row', async () => {
    for (const r of (await data())[0].rows) {
      const s = scoreFeatures({ raw: r.raw, signal: r.signal }, PAYMENTS_WEIGHTS);
      expect(rowScore(r, PAYMENTS_WEIGHTS)).toEqual({ value: s.value, band: s.band });
    }
  });
  it('rowScore and the core valueAndBand agree on hand-built edge cases (cap, half-up rounding, floors, missing signals)', () => {
    const zero = Object.fromEntries(FEATURE_IDS.map(id => [id, 0]));
    const cases = [
      { raw: { ...zero }, signal: { ...zero } },                                                                      // low
      { raw: { ...zero }, signal: Object.fromEntries(FEATURE_IDS.map(id => [id, 1])) },                                // capped at 100
      { raw: { ...zero, device_cards_h24: 12 }, signal: { ...zero } },                                                 // critical floor on a 0 score
      { raw: { ...zero, bin_small_m15: 10 }, signal: { ...zero, card_velocity_h1: 0.25 } },                           // high floor
      { raw: { ...zero }, signal: { ...zero, card_velocity_h1: 0.25, device_cards_h24: null, ip_cards_h1: Number.NaN } } // 2.5 rounds half up; null / NaN skipped
    ];
    const seen = new Set();
    for (const c of cases) {
      const core = valueAndBand(c, V0);
      expect(rowScore(c, V0)).toEqual({ value: core.value, band: core.band });
      seen.add(core.band);
    }
    expect([...seen].sort()).toEqual(['critical', 'high', 'low']);
    expect(rowScore(cases[1], V0).value).toBe(100);
    expect(rowScore(cases[4], V0).value).toBe(3);
  });
  it('evaluateWeights reports every pattern, benign rates and per-persona rates (not vacuous)', async () => {
    const m = evaluateWeights(PAYMENTS_WEIGHTS, await data());
    for (const p of PATTERNS) expect(m.patterns[p].checkouts).toBeGreaterThan(0);
    expect(m.benign.n).toBeGreaterThan(100);
    expect(Object.keys(m.benign.byPersona).sort()).toEqual(['bulk_digital', 'gifter', 'household', 'new_legit', 'privacy', 'regular', 'traveller']);
    for (const k of ['highPlusRate', 'criticalRate', 'falseDeclinePer1000', 'challengePer1000']) expect(Number.isFinite(m.benign[k])).toBe(true);
    for (const q of Object.values(m.benign.byPersona)) for (const k of ['greyRate', 'highPlusRate', 'criticalRate']) expect(Number.isFinite(q[k])).toBe(true);
    expect(Object.values(m.benign.byPersona).reduce((s, q) => s + q.n, 0)).toBe(m.benign.n);
    expect(m.precisionHighPlus === null || (m.precisionHighPlus >= 0 && m.precisionHighPlus <= 1)).toBe(true);
    expect(OBJECTIVE_PATTERNS).not.toContain('friendly_fraud');
  });
  it('the margin tightens only the benign terms of the objective', () => {
    const t = { benignHighPlusMax: 0.02, benignCriticalMax: 0.002 };
    const m = { benign: { highPlusRate: 0.015, criticalRate: 0 }, patterns: {} };
    expect(objective(m, t, 1)).toBeCloseTo(0);
    expect(objective(m, t, 0.5)).toBeCloseTo(-100 * 0.005);
  });
  it('the search is deterministic, bounded and never worse than its start', async () => {
    const targets = loadCalibrationConfig('pay-calibration-v2').targets;
    const d = await data();
    const a = searchWeights(PAYMENTS_WEIGHTS, d, { targets, rounds: 2, steps: [8, 4] });
    const b = searchWeights(PAYMENTS_WEIGHTS, d, { targets, rounds: 2, steps: [8, 4] });
    expect(a).toEqual(b);
    expect(a.score).toBeGreaterThanOrEqual(objective(evaluateWeights(PAYMENTS_WEIGHTS, d), targets));
    for (const w of Object.values(a.weights.weights)) { expect(w).toBeGreaterThanOrEqual(0); expect(w).toBeLessThanOrEqual(40); }
    const file = toWeightsFile(a.weights, { version: 'pay-weights-vtest', base: 'pay-weights-v0', calibrationSeeds: [1104], heldOutSeeds: [1204] });
    expect(validateWeights(file).version).toBe('pay-weights-vtest');
    expect(JSON.stringify(file)).not.toMatch(/buyer|seller|marketplace/i);
  });
  it('meetsTargets names every failed target', () => {
    const t = { benignHighPlusMax: 0.02, benignCriticalMax: 0.002, labelDetection: { card_testing: 0.9 }, checkoutRecallHighPlus: { stolen_card: 0.5 } };
    const m = { benign: { highPlusRate: 0.03, criticalRate: 0.001 }, patterns: { card_testing: { labelDetection: 1 }, stolen_card: { recallHighPlus: 0.4 } } };
    expect(meetsTargets(m, t)).toEqual({ ok: false, failed: ['benignHighPlusMax', 'checkoutRecallHighPlus.stolen_card'] });
  });
  it('the config fixes seeds, targets and the margin before the run; the seed sets are disjoint and named once', () => {
    const c = loadCalibrationConfig('pay-calibration-v2');
    expect(c.calibrationSeeds).toEqual([...PAY_CALIBRATION_SEEDS]);
    expect(c.referenceSeeds).toEqual([...PAY_REFERENCE_SEEDS]);
    expect(c.heldOutSeeds).toEqual([...PAY_HELD_OUT_SEEDS]);
    expect([...PAY_HELD_OUT_SEEDS]).toEqual([1401, 1402, 1403, 1404, 1405, 1406]);
    const all = [...c.calibrationSeeds, ...c.referenceSeeds, ...PAY_SPENT_HELD_OUT_SEEDS, ...c.heldOutSeeds];
    expect(new Set(all).size).toBe(all.length);
    expect(c.search.trainMargin).toBe(0.5);
    expect(c).toMatchObject({ candidate: 'pay-weights-v2', base: 'pay-weights-v0' });
    expect(() => loadCalibrationConfig('../x')).toThrow();
  });
  it('held-out seeds are versioned per config in seeds.js; spent seeds can never judge a new candidate (final review minor 8)', () => {
    expect(PAY_HELD_OUT_SETS['pay-calibration-v1']).toEqual([...PAY_SPENT_HELD_OUT_SEEDS]);
    expect(PAY_HELD_OUT_SETS['pay-calibration-v2']).toEqual([...PAY_HELD_OUT_SEEDS]);
    expect(loadCalibrationConfig('pay-calibration-v1').heldOutSeeds).toEqual([...PAY_SPENT_HELD_OUT_SEEDS]);   // the earlier decision stays reproducible
    // the CLI reads the held-out set from seeds.js (no pinned literal): v2 with the spent seeds, or an unregistered config, is refused
    const cli = readFileSync(new URL('../calibrate-cli.js', import.meta.url), 'utf8');
    expect(cli).toMatch(/PAY_HELD_OUT_SETS\[/);
    expect(cli).not.toMatch(/same\(c\.heldOutSeeds, PAY_HELD_OUT_SEEDS\)/);
    expect(cli).not.toMatch(/1301|1401/);
    expect(() => validateCalibrationConfig({ ...loadCalibrationConfig('pay-calibration-v2'), heldOutSeeds: [...PAY_SPENT_HELD_OUT_SEEDS] }, 'pay-calibration-v2')).toThrow(/invalid calibration config/);
    expect(() => validateCalibrationConfig({ ...loadCalibrationConfig('pay-calibration-v2'), version: 'pay-calibration-v9' }, 'pay-calibration-v9')).toThrow(/invalid calibration config/);
    expect(validateCalibrationConfig(loadCalibrationConfig('pay-calibration-v2'), 'pay-calibration-v2').heldOutSeeds).toEqual([...PAY_HELD_OUT_SEEDS]);
  });
  it('the active weights follow the adoption rule of the current calibration report (candidate only if every held-out target held, else the base)', () => {
    const c = loadCalibrationConfig(DEFAULT_CONFIG);
    const report = JSON.parse(readFileSync(reportPathFor(c.candidate), 'utf8'));
    expect(report).toMatchObject({ version: c.candidate, base: c.base, config: c.version, heldOutSeeds: c.heldOutSeeds });
    expect(report.accepted).toBe(report.failedTargets.length === 0);
    expect(ACTIVE_WEIGHTS_FILE).toBe(`${report.accepted ? c.candidate : c.base}.json`);
    expect(PAYMENTS_WEIGHTS.version).toBe(report.accepted ? c.candidate : c.base);
  });
  it('assertWritable refuses an existing file and the active version', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'paycal-'));
    const w = path.join(dir, 'w.json'); const r = path.join(dir, 'r.json');
    expect(() => assertWritable({ candidate: 'pay-weights-v9', weightsPath: w, reportPath: r })).not.toThrow();
    writeFileSync(w, '{}');
    expect(() => assertWritable({ candidate: 'pay-weights-v9', weightsPath: w, reportPath: r })).toThrow(/exists/);
    expect(() => assertWritable({ candidate: ACTIVE_WEIGHTS_FILE.replace('.json', ''), weightsPath: path.join(dir, 'n.json'), reportPath: r })).toThrow(/active/);
  });
});
