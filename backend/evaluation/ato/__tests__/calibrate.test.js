// Weight calibration (R3; plan ATO-2 ruling 3): exact parity with the live scorer, explicit objective and targets,
// deterministic bounded search, held-out seeds disjoint and default-sized.
import { describe, it, expect } from 'vitest';
import { FEATURE_DEFS, FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { scoreFeatures } from '../../../agents/core/account-security/scorer.js';
import { ATO_WEIGHTS_V1 } from '../../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../../services/ato/kill-chain.js';
import { REPLAY_BANDS } from '../replay.js';
import { buildDataset } from '../datasets.js';
import { TARGETS, criticalList, eventBand, evaluateWeights, meetsTargets, objective, searchWeights, toWeightsFile, violatesPriors } from '../calibrate.js';
import { loadCalibrationConfig, parseCalibrateOptions, runCalibrateCli, assertWritable } from '../calibrate-cli.js';
import { ACTIVE_WEIGHTS_FILE } from '../../../services/ato/scoring.js';

const ZERO = Object.fromEntries(FEATURE_DEFS.map(d => [d.id, 0]));
const W = (over, critical = []) => ({ version: 'w-test', featuresVersion: FEATURES_VERSION, weights: { ...ZERO, ...over }, critical });
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const row = (eventId, sellerId, type, min, signal = {}, raw = {}, labelId = null) => ({ eventId, sellerId, type, ts: new Date(T0 + min * 60e3).toISOString(), signal, raw, labelId });
const OPTS = { bands: REPLAY_BANDS, chainConfig: KILL_CHAIN_CONFIG };
// S1 benign (10 routine logins); S2 phishing (new-device login, then a bank change); S3 stuffing (failed logins from a busy IP)
const DS = [{
  seed: 1,
  labels: [{ labelId: 'L1', attackType: 'phishing', sellerId: 'S2' }, { labelId: 'L2', attackType: 'credential_stuffing', sellerId: 'S3' }],
  rows: [
    ...Array.from({ length: 10 }, (_, i) => row(`B${i}`, 'S1', 'LOGIN_SUCCESS', i, { device_new: 0 })),
    row('A1', 'S2', 'LOGIN_SUCCESS', 20, { device_new: 1 }, {}, 'L1'),
    row('A2', 'S2', 'BANK_CHANGED', 25, { device_new: 1, action_sensitivity: 1 }, {}, 'L1'),
    row('C1', 'S3', 'LOGIN_FAILED', 30, { fail_velocity_ip: 1, fail_velocity_account: 1 }, {}, 'L2')
  ]
}];

describe('eventBand', () => {
  it('matches scoreFeatures exactly on a replayed dataset, for v1 and for a variant with other critical factors', async () => {
    const ds = await buildDataset(11, { sellers: 8, minutes: 30, historyDays: 6 });
    const variant = { ...ATO_WEIGHTS_V1, weights: Object.fromEntries(Object.entries(ATO_WEIGHTS_V1.weights).map(([k, v]) => [k, Math.min(60, v * 2)])), critical: criticalList({ travel: 2000, mismatch: false }) };
    for (const w of [ATO_WEIGHTS_V1, variant]) {
      for (const r of ds.rows) {
        const s = scoreFeatures({ raw: r.raw, signal: r.signal }, w, REPLAY_BANDS);
        expect(eventBand(r, w, REPLAY_BANDS)).toEqual({ value: s.value, band: s.band });
      }
    }
  });
  it('critical options: travel threshold and the in-session device switch', () => {
    const r = row('X', 'S9', 'LOGIN_SUCCESS', 0, {}, { travel_kmh: 1500, session_mismatch: 'device' });
    expect(eventBand(r, W({}, criticalList({ travel: 1000, mismatch: false })), REPLAY_BANDS).band).toBe('high');
    expect(eventBand(r, W({}, criticalList({ travel: 2000, mismatch: false })), REPLAY_BANDS).band).toBe('low');
    expect(eventBand(r, W({}, criticalList({ travel: null, mismatch: true })), REPLAY_BANDS).band).toBe('high');
    expect(criticalList({ travel: null, mismatch: false })).toEqual([]);
  });
});

describe('evaluateWeights', () => {
  it('low weights: no attack reaches grey', () => {
    const m = evaluateWeights(W({ device_new: 20, action_sensitivity: 10, fail_velocity_ip: 15, fail_velocity_account: 15 }), DS, OPTS);
    expect(m).toMatchObject({ benignScored: 10, benignHighRate: 0, benignGreyRate: 0, labels: 2, attackGreyCoverage: 0, accountTakeoverHighRate: 0, stuffing: { labels: 1, greyRate: 0, highRate: 0 } });
  });
  it('a risky login opens ACCESS; the event or the chain makes the takeover high; stuffing is reported apart', () => {
    const m = evaluateWeights(W({ device_new: 40, action_sensitivity: 50, fail_velocity_ip: 35 }), DS, OPTS);
    expect(m).toMatchObject({ benignHighRate: 0, attackGreyCoverage: 1, accountTakeoverHighRate: 1, stuffing: { labels: 1, greyRate: 1, highRate: 0 } });
    expect(m.byType).toEqual({ credential_stuffing: { labels: 1, grey: 1, high: 0 }, phishing: { labels: 1, grey: 1, high: 1 } });
  });
  it('counts benign chains made high by a grey login then changes spread across the week (no compression)', () => {
    const DAY = 24 * 60;
    const spread = [{
      seed: 2, labels: [],
      rows: [
        row('G1', 'S4', 'LOGIN_SUCCESS', 0, { device_new: 1 }),
        row('G2', 'S4', 'EMAIL_CHANGED', 2 * DAY),
        row('G3', 'S4', 'BANK_CHANGED', 4 * DAY),
        row('G4', 'S4', 'PAYOUT_REQUESTED', 6 * DAY),
        row('G5', 'S5', 'LOGIN_SUCCESS', 0, { device_new: 0 })
      ]
    }];
    const m = evaluateWeights(W({ device_new: 40 }), spread, OPTS);
    // ACCESS 20 + PERSISTENCE 15 + CASHOUT_SETUP 20 + CASHOUT 15 + bank->payout (48 h) 15 = 85 >= 80, no compression
    expect(m.benignSpreadChain).toEqual({ highEvents: 1, rate: 1 / 5, sellers: 1, cleanSellers: 2 });
    expect(m.benignHighRate).toBeCloseTo(1 / 5, 10);
    // the same chain compressed into one hour is not counted as "spread"
    const fast = [{ ...spread[0], rows: spread[0].rows.map((r, i) => ({ ...r, ts: new Date(T0 + i * 10 * 60e3).toISOString() })) }];
    expect(evaluateWeights(W({ device_new: 40 }), fast, OPTS).benignSpreadChain.highEvents).toBe(0);
  });
});

describe('objective and targets', () => {
  it('penalises benign highs, uncovered attacks and missed takeovers; meetsTargets is the acceptance rule', () => {
    const good = { benignHighRate: 0.01, benignGreyRate: 0.05, attackGreyCoverage: 1, accountTakeoverHighRate: 0.9 };
    const start = W({});
    expect(meetsTargets(good)).toBe(true);
    expect(meetsTargets({ ...good, benignHighRate: 0.021 })).toBe(false);
    expect(meetsTargets({ ...good, attackGreyCoverage: 0.99 })).toBe(false);
    expect(meetsTargets({ ...good, accountTakeoverHighRate: 0.79 })).toBe(false);
    const j = (m) => objective(m, start, start);
    expect(j(good)).toBeCloseTo(0.25, 6);
    expect(j({ ...good, benignHighRate: 0.05 })).toBeGreaterThan(j(good));
    expect(j({ ...good, attackGreyCoverage: 0.5 })).toBeGreaterThan(j(good));
    expect(j({ ...good, accountTakeoverHighRate: 0.5 })).toBeGreaterThan(j(good));
    expect(TARGETS).toEqual({ benignHighRateMax: 0.02, attackGreyCoverageMin: 1, accountTakeoverHighRateMin: 0.8 });
  });
});

describe('searchWeights', () => {
  const start = W({ device_new: 20, action_sensitivity: 10, fail_velocity_ip: 15, fail_velocity_account: 15 });   // every attack row just below grey (30)
  it('improves the objective deterministically, within bounds, keeping the reserved feature at 0', () => {
    const args = { datasets: DS, start, ...OPTS, seed: 3, restarts: 1, maxRounds: 6, steps: [10, 5] };
    const a = searchWeights(args);
    const b = searchWeights(args);
    expect(b).toEqual(a);
    expect(a.j).toBeLessThan(objective(evaluateWeights(start, DS, OPTS), start, start));
    expect(a.m.attackGreyCoverage).toBe(1);
    for (const v of Object.values(a.weights.weights)) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(60); }
    expect(a.weights.weights.campaign_infra).toBe(0);
    expect(['travel', 'mismatch'].every(k => k in a.critical)).toBe(true);
  });
  it('toWeightsFile produces a valid, versioned weights file with its calibration record', () => {
    const best = searchWeights({ datasets: DS, start, ...OPTS, seed: 3, restarts: 1, maxRounds: 2, steps: [10] });
    const file = toWeightsFile(best, { start, trainSeeds: [1], heldOutSeeds: [2], train: best.m, heldOut: best.m, bands: REPLAY_BANDS, killChainVersion: 'kill-chain-v2' });
    expect(file).toMatchObject({ version: 'ato-weights-v2', featuresVersion: FEATURES_VERSION, calibration: { trainSeeds: [1], heldOutSeeds: [2], killChainVersion: 'kill-chain-v2', targets: TARGETS } });
    expect(Object.keys(file.weights).sort()).toEqual(FEATURE_DEFS.map(d => d.id).sort());
  });
});

describe('calibrate CLI options', () => {
  it('defaults (config ato-calibration-v4): train 101-106, fresh held-out 401-406, reference 201-206 + 301-306, 30 sellers; disjoint seeds; --write needs >= 30 sellers', () => {
    expect(parseCalibrateOptions({})).toMatchObject({ config: 'ato-calibration-v4', train: [101, 102, 103, 104, 105, 106], heldOut: [401, 402, 403, 404, 405, 406], reference: [201, 202, 203, 204, 205, 206, 301, 302, 303, 304, 305, 306], sellers: 30, restarts: 2, rounds: 12, write: false });
    expect(parseCalibrateOptions({ config: 'ato-calibration-v3' })).toMatchObject({ heldOut: [301, 302, 303, 304, 305, 306], reference: [201, 202, 203, 204, 205, 206] });
    expect(() => parseCalibrateOptions({ 'held-out': '301,302' })).toThrow(/reference/);
    expect(parseCalibrateOptions({ config: 'ato-calibration-v2' })).toMatchObject({ train: [101, 102, 103, 104, 105, 106], heldOut: [201, 202, 203, 204, 205, 206], reference: [] });
    expect(() => parseCalibrateOptions({ config: '../x' })).toThrow(/--config/);
    expect(() => parseCalibrateOptions({ 'held-out': '201,202' })).toThrow(/reference/);   // already-seen seeds are never the held-out set
    expect(() => parseCalibrateOptions({ train: '1,2', 'held-out': '2,3' })).toThrow(/disjoint/);
    expect(() => parseCalibrateOptions({ sellers: '8', write: true })).toThrow(/at least 30 sellers/);
    expect(() => parseCalibrateOptions({ train: '1,x' })).toThrow(/integers/);
    expect(parseCalibrateOptions({ sellers: '8' }).sellers).toBe(8);   // allowed for a quick look, never written
  });
});

describe('runCalibrateCli', () => {
  const build = async (seed) => ({ ...DS[0], seed, events: DS[0].rows.length, skipped: [] });
  it('reports v1 and v2 on train and held-out, writes nothing without --write, exit 0/2 by the held-out verdict', async () => {
    const lines = [];
    const writes = [];
    const code = await runCalibrateCli({ argv: ['node', 'cli', '--train', '1', '--held-out', '2', '--sellers', '8', '--restarts', '1', '--rounds', '1'], log: (l) => lines.push(l), write: (p) => writes.push(p), build });
    expect([0, 2]).toContain(code);
    expect(writes).toEqual([]);
    for (const v of ['v1', 'v2', 'v3', 'v4']) for (const k of ['train:', 'held-out:', 'reference:']) expect(lines.some(l => l.startsWith(`${v} ${k}`))).toBe(true);
    expect(lines.some(l => l.startsWith('v4 critical: travel'))).toBe(true);
    expect(lines.at(-1)).toBe(code === 0 ? 'held-out targets MET' : 'held-out targets NOT met (v1 stays active; the controller decides)');
    expect(lines.join('\n')).not.toMatch(/S[123]\b/);   // counts and rates only, no seller ids
  });
  it('--write refuses the active version (default config candidate ato-weights-v4), before any replay', async () => {
    expect(ACTIVE_WEIGHTS_FILE).toBe('ato-weights-v4.json');
    const writes = []; let built = 0;
    await expect(runCalibrateCli({ argv: ['node', 'cli', '--write'], log: () => {}, write: (p) => writes.push(p), build: async (s) => { built++; return build(s); }, exists: () => false }))
      .rejects.toThrow(/refusing to write the active weights version ato-weights-v4: choose a new version/);
    expect(writes).toEqual([]);
    expect(built).toBe(0);
  });
  it('--write refuses an existing weights file or report: choose a new version (stubbed and real filesystem)', async () => {
    const writes = [];
    await expect(runCalibrateCli({ argv: ['node', 'cli', '--candidate', 'ato-weights-v9', '--write'], log: () => {}, write: (p) => writes.push(p), build, exists: (p) => p.endsWith('ato-weights-v9.json') }))
      .rejects.toThrow(/weights file exists: choose a new version/);
    expect(() => assertWritable('ato-weights-v9', { exists: (p) => p.endsWith('ato-weights-v9-calibration.json') })).toThrow(/weights file exists/);
    expect(() => assertWritable('ato-weights-v2')).toThrow(/weights file exists: choose a new version \(ato-weights-v2\.json\)/);   // real file
    expect(() => assertWritable('ato-weights-v9', { exists: () => false })).not.toThrow();
    expect(() => parseCalibrateOptions({ candidate: '../x' })).toThrow(/--candidate/);
    expect(writes).toEqual([]);
  });
  it('--write --candidate writes a new version: the weights file and the calibration report', async () => {
    const writes = new Map();
    await runCalibrateCli({ argv: ['node', 'cli', '--train', '1', '--held-out', '2', '--restarts', '1', '--rounds', '1', '--candidate', 'ato-weights-v9', '--write'], log: () => {}, write: (p, t) => writes.set(p, JSON.parse(t)), build, exists: () => false });
    expect([...writes.keys()].map(p => p.split('/').slice(-2).join('/'))).toEqual(['config/ato-weights-v9.json', 'reports/ato-weights-v9-calibration.json']);
    const [weights, report] = [...writes.values()];
    expect(weights).toMatchObject({ version: 'ato-weights-v9', featuresVersion: FEATURES_VERSION });
    expect(report).toMatchObject({ config: 'ato-calibration-v4', candidate: 'ato-weights-v9', featuresVersion: FEATURES_VERSION, trainSeeds: [1], heldOutSeeds: [2], referenceSeeds: [201, 202, 203, 204, 205, 206, 301, 302, 303, 304, 305, 306], targets: TARGETS, trainTargets: { accountTakeoverHighRateMin: 0.9 }, killChainVersion: KILL_CHAIN_CONFIG.version });
    for (const v of ['ato-weights-v1', 'ato-weights-v2', 'ato-weights-v3', 'ato-weights-v4', 'ato-weights-v9']) {   // v4: the active version
      expect(report.versions[v].heldOut.benignSpreadChain).toBeDefined();
      expect(report.versions[v].reference.benignScored).toBeGreaterThan(0);
    }
    expect(violatesPriors(weights, report.priors)).toEqual([]);
    expect(report.moves[0]).toEqual(expect.objectContaining({ feature: expect.any(String), from: expect.any(Number), to: expect.any(Number) }));
  });
});

// Fix round 1 (controller ruling 1): domain-prior floors. The simulator under-represents travel and in-session device
// switches in its attacks, so an unconstrained search zeroes them; the search space must never allow that.
describe('domain priors', () => {
  const PRIORS = { minWeights: { travel_kmh: 12.5 }, travelCriticalMaxKmh: 1500, requireDeviceSwitchCritical: true };
  const benign = Array.from({ length: 20 }, (_, i) => row(`N${i}`, 'S1', 'LOGIN_SUCCESS', i, { travel_kmh: 1, login_hour_deviation: 1 }, { travel_kmh: 3000, session_mismatch: 'device' }));
  const SIM = [{ seed: 7, labels: [{ labelId: 'L1', attackType: 'phishing', sellerId: 'S2' }], rows: [...benign, row('A1', 'S2', 'LOGIN_SUCCESS', 40, { device_new: 1 }, {}, 'L1'), row('A2', 'S2', 'BANK_CHANGED', 45, { device_new: 1, action_sensitivity: 1 }, {}, 'L1')] }];
  const start = W({ device_new: 40, action_sensitivity: 50, travel_kmh: 25, login_hour_deviation: 8 }, criticalList({ travel: 1000, mismatch: true }));
  const args = { datasets: SIM, start, ...OPTS, seed: 1, restarts: 2, maxRounds: 6, steps: [10, 5, 2, 1] };

  it('without priors the search lowers the travel weight and drops both critical factors (the overfit the ruling forbids)', () => {
    const free = searchWeights(args);
    expect(free.weights.weights.travel_kmh).toBeLessThan(25);
    expect(free.critical.travel === null || free.critical.travel > 1500).toBe(true);
    expect(free.critical.mismatch).toBe(false);
    expect(violatesPriors(free.weights, PRIORS).length).toBeGreaterThan(0);
  });
  it('with priors the search never returns a config that violates them, and is still deterministic', () => {
    const a = searchWeights({ ...args, priors: PRIORS });
    expect(searchWeights({ ...args, priors: PRIORS })).toEqual(a);
    expect(violatesPriors(a.weights, PRIORS)).toEqual([]);
    expect(a.weights.weights.travel_kmh).toBeGreaterThanOrEqual(12.5);
    expect(a.critical.travel).not.toBeNull();
    expect(a.critical.travel).toBeLessThanOrEqual(1500);
    expect(a.critical.mismatch).toBe(true);
    expect(a.weights.critical).toEqual(expect.arrayContaining([{ feature: 'session_mismatch', rawEq: 'device' }]));
  });
  it('a binding weight floor holds: the search wants travel below grey, the floor keeps it at the floor', () => {
    const free = searchWeights(args);
    expect(free.weights.weights.travel_kmh + free.weights.weights.login_hour_deviation).toBeLessThan(31);   // benign rows pushed below grey
    const tight = { ...PRIORS, minWeights: { travel_kmh: 32 } };
    const a = searchWeights({ ...args, priors: tight });
    expect(a.weights.weights.travel_kmh).toBe(32);
    expect(violatesPriors(a.weights, tight)).toEqual([]);
  });
  it('violatesPriors names each violation', () => {
    expect(violatesPriors(W({ travel_kmh: 12 }, criticalList({ travel: 2000, mismatch: false })), PRIORS)).toEqual(['travel_kmh weight 12 < 12.5', 'travel critical 2000 > 1500 km/h', 'session_mismatch device critical missing']);
    expect(violatesPriors(W({ travel_kmh: 13 }, criticalList({ travel: null, mismatch: true })), PRIORS)).toEqual(['travel critical missing (max 1500 km/h)']);
    expect(violatesPriors(W({}, []), null)).toEqual([]);
  });
});

// Fix round 1 (controller ruling 2): train-side headroom; acceptance unchanged.
describe('train targets', () => {
  it('the training objective can demand more takeover coverage than acceptance', () => {
    const m = { benignHighRate: 0.01, benignGreyRate: 0.05, attackGreyCoverage: 1, accountTakeoverHighRate: 0.85 };
    const start = W({});
    expect(objective(m, start, start, { accountTakeoverHighRateMin: 0.9 }) - objective(m, start, start)).toBeCloseTo(30 * 0.05, 6);
    expect(meetsTargets(m)).toBe(true);
  });
  it('config ato-calibration-v3 declares the ruling values; v2 config reproduces the first candidate', () => {
    expect(loadCalibrationConfig('ato-calibration-v3')).toMatchObject({
      candidate: 'ato-weights-v3', trainSeeds: [101, 102, 103, 104, 105, 106], heldOutSeeds: [301, 302, 303, 304, 305, 306], referenceSeeds: [201, 202, 203, 204, 205, 206],
      compare: ['ato-weights-v2'], trainTargets: { accountTakeoverHighRateMin: 0.9 },
      priors: { minWeights: { travel_kmh: 12.5 }, travelCriticalMaxKmh: 1500, requireDeviceSwitchCritical: true }
    });
    expect(loadCalibrationConfig('ato-calibration-v2')).toMatchObject({ candidate: 'ato-weights-v2', heldOutSeeds: [201, 202, 203, 204, 205, 206], priors: null, trainTargets: { accountTakeoverHighRateMin: 0.8 } });
  });
  it('config ato-calibration-v4 (fix round 2): same priors and train target, fresh held-out 401-406, all earlier held-out sets as references', () => {
    const v3 = loadCalibrationConfig('ato-calibration-v3');
    expect(loadCalibrationConfig('ato-calibration-v4')).toMatchObject({
      candidate: 'ato-weights-v4', trainSeeds: v3.trainSeeds, heldOutSeeds: [401, 402, 403, 404, 405, 406], referenceSeeds: [201, 202, 203, 204, 205, 206, 301, 302, 303, 304, 305, 306],
      compare: ['ato-weights-v2', 'ato-weights-v3'], trainTargets: v3.trainTargets, priors: v3.priors
    });
  });
  it('toWeightsFile takes the candidate version and records the current features version', () => {
    const best = searchWeights({ datasets: DS, start: W({ device_new: 40, action_sensitivity: 50 }), ...OPTS, seed: 3, restarts: 1, maxRounds: 1, steps: [10] });
    expect(toWeightsFile(best, { version: 'ato-weights-v3', start: { ...W({}), featuresVersion: 'ato-features-v1' }, trainSeeds: [1], heldOutSeeds: [2], train: best.m, heldOut: best.m, bands: REPLAY_BANDS, killChainVersion: 'kill-chain-v2' })).toMatchObject({ version: 'ato-weights-v3', featuresVersion: FEATURES_VERSION });
  });
});
