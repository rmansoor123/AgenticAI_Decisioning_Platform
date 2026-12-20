// Held-out guards inside runBenchmark (Task 9 review lessons; A10), each with a positive control. No test here evaluates the
// benchmark seeds 1801-1806: a guard's positive control injects an episode that THROWS (reaching it proves the guard let the
// run through), and the write-path cases use a canned episode that never plans, replays or scores any seed.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runBenchmark, writeBenchmarkReport, benchmarkMetrics, checkSeeds, validateBenchmarkConfig, BENCHMARK_CONFIG, BENCHMARK_DISCLOSURES } from '../benchmark.js';
import { readLedger } from '../paid-ledger.js';
import { main, parseArgs } from '../benchmark-cli.js';
import { PAY_BENCHMARK_SEEDS } from '../seeds.js';
import { PATTERNS } from '../../../services/payments/simulator/plan.js';

vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };
const tmp = () => mkdtempSync(path.join(tmpdir(), 'pay-bench-g-'));
const REACHED = Object.assign(new Error('episode reached'), { code: 'episode_reached' });
const throwing = vi.fn(async () => { throw REACHED; });
const pathsIn = (dir) => (config) => path.join(dir, `pay-benchmark-${config}-1801-1806.json`);
const quiet = () => {};

/** A canned episode: fixed counts, never plans, replays or scores anything (so no seed is evaluated). */
function canned({ vectorMismatches = 0, modelUnavailable = 0, disputeComplete = true, reviewer = null } = {}) {
  return vi.fn(async ({ seed, config }) => ({
    seed, skipped: [],
    rows: [
      { pattern: null, amount: 40, issuerApproved: true, fired: [], state: null, challenge: null, challengeSimulated: false, challengeRequired: false, netNewChallenge: false, review: false, reviewOutcome: null, stopped: false, stoppedBy: null, blockBasis: null, authorized: true, carrier: 'merchant', boosted: false },
      { pattern: 'card_testing', amount: 2, issuerApproved: true, fired: [{ policyId: 'TS-PAY-DECLINE', outcome: 'executed' }], state: 'declined', challenge: null, challengeSimulated: false, challengeRequired: false, netNewChallenge: false, review: false, reviewOutcome: null, stopped: true, stoppedBy: 'TS-PAY-DECLINE', blockBasis: 'observed', authorized: false, carrier: 'none', boosted: false }
    ],
    labels: [{ pattern: 'card_testing', detected: true }, { pattern: 'stolen_card', detected: false }],
    chargebacks: [{ pattern: 'benign', coverage: true }],
    disputes: [{ decidedBy: 'simulated_issuer', state: 'won' }],
    checks: { vectorMismatches, modelUnavailable, disputeComplete },
    model: { vectorsChecked: 2, vectorMismatches, modelUnavailable, raised: 0, wouldRaise: 0 },
    campaigns: config === 'rules_no_campaign' ? null : { detected: 1, attack: 1, falseCampaigns: 0, mixed: 0, ticks: 3, boostedCheckouts: 0, benignBoosted: 0 },
    reviewer
  }));
}

describe('held-out guards live inside runBenchmark (A10)', () => {
  it('a benchmark seed without write is refused (held_out_requires_write) before any episode; positive control: a writing run reaches the episode', async () => {
    throwing.mockClear();
    await expect(runBenchmark({ seeds: [1801], configs: ['rules'], deps: { episode: throwing }, log: quiet })).rejects.toMatchObject({ code: 'held_out_requires_write' });
    await expect(runBenchmark({ configs: ['rules'], deps: { episode: throwing }, log: quiet })).rejects.toMatchObject({ code: 'held_out_requires_write' });   // the defaults
    expect(throwing).not.toHaveBeenCalled();
    const dir = tmp();
    await expect(runBenchmark({ write: true, configs: ['rules'], deps: { episode: throwing, reportPathFor: pathsIn(dir) }, log: quiet })).rejects.toBe(REACHED);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(existsSync(pathsIn(dir)('rules'))).toBe(false);   // a failed run writes nothing
  });
  it('an existing report refuses the whole run (held_out_spent) before any episode; positive control: no report -> the episode runs', async () => {
    throwing.mockClear();
    const dir = tmp();
    writeFileSync(pathsIn(dir)('rules_model'), '{}\n');
    await expect(runBenchmark({ write: true, configs: ['rules', 'rules_model'], deps: { episode: throwing, reportPathFor: pathsIn(dir) }, log: quiet })).rejects.toMatchObject({ code: 'held_out_spent' });
    expect(throwing).not.toHaveBeenCalled();
    await expect(runBenchmark({ write: true, configs: ['rules'], deps: { episode: throwing, reportPathFor: pathsIn(dir) }, log: quiet })).rejects.toBe(REACHED);
  });
  it('a writing run refuses a dataset override (held_out_dataset) and other seeds (write_requires_benchmark_seeds); positive control: the frozen dataset passes', async () => {
    throwing.mockClear();
    const dir = tmp();
    const deps = { episode: throwing, reportPathFor: pathsIn(dir) };
    await expect(runBenchmark({ write: true, configs: ['rules'], dataset: SMALL, deps, log: quiet })).rejects.toMatchObject({ code: 'held_out_dataset' });
    await expect(runBenchmark({ write: true, seeds: [1801, 1802], configs: ['rules'], deps, log: quiet })).rejects.toMatchObject({ code: 'write_requires_benchmark_seeds' });
    expect(throwing).not.toHaveBeenCalled();
    await expect(runBenchmark({ write: true, configs: ['rules'], dataset: { ...BENCHMARK_CONFIG.dataset }, deps, log: quiet })).rejects.toBe(REACHED);
  });
  it('spent, training and intelligence held-out seeds are refused; positive control: the smoke seed passes checkSeeds', () => {
    for (const s of [1201, 1301, 1401, 1501, 1601, 1701, 2001, 2060]) expect(() => checkSeeds({ seeds: [s], write: false })).toThrow(expect.objectContaining({ code: 'seed_not_allowed' }));
    expect(() => checkSeeds({ seeds: [1.5], write: false })).toThrow(expect.objectContaining({ code: 'invalid_seeds' }));
    expect(() => checkSeeds({ seeds: [9801, 9801], write: false })).toThrow(expect.objectContaining({ code: 'invalid_seeds' }));
    expect(() => checkSeeds({ seeds: [9801], write: false })).not.toThrow();
    expect(() => checkSeeds({ seeds: [...PAY_BENCHMARK_SEEDS], write: true })).not.toThrow();
  });
  it('an incomplete episode throws benchmark_incomplete: no report, no numbers; positive control: a complete one returns a complete report', async () => {
    for (const bad of [{ vectorMismatches: 1 }, { modelUnavailable: 2 }, { disputeComplete: false }]) {
      const writeReport = vi.fn();
      const err = await runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: canned(bad), writeReport }, log: quiet }).catch(e => e);
      expect(err.code).toBe('benchmark_incomplete');
      expect(writeReport).not.toHaveBeenCalled();
      expect(err.message).not.toMatch(/fraudBlocked|detection|\$/);   // check counts only, never a metric
    }
    const ok = await runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: canned() }, log: quiet });
    expect(ok.reports.rules.complete).toBe(true);
    expect(ok.written).toEqual({});
  });
  it('a complete writing run writes each configuration INSIDE runBenchmark before returning; an incomplete one writes nothing', async () => {
    const dir = tmp();
    const r = await runBenchmark({ write: true, configs: ['rules', 'rules_no_campaign'], deps: { episode: canned(), reportPathFor: pathsIn(dir) }, log: quiet });
    for (const c of ['rules', 'rules_no_campaign']) {
      expect(r.written[c]).toBe(pathsIn(dir)(c));
      const onDisk = JSON.parse(readFileSync(pathsIn(dir)(c), 'utf8'));
      expect(onDisk).toEqual(r.reports[c]);
      expect(onDisk.seeds).toEqual([...PAY_BENCHMARK_SEEDS]);
    }
    await expect(runBenchmark({ write: true, configs: ['rules'], deps: { episode: canned(), reportPathFor: pathsIn(dir) }, log: quiet })).rejects.toMatchObject({ code: 'held_out_spent' });
    const dir2 = tmp();
    await expect(runBenchmark({ write: true, configs: ['rules'], deps: { episode: canned({ vectorMismatches: 1 }), reportPathFor: pathsIn(dir2) }, log: quiet })).rejects.toMatchObject({ code: 'benchmark_incomplete' });
    expect(existsSync(pathsIn(dir2)('rules'))).toBe(false);
  });
});

describe('paid guards and the durable ledger status', () => {
  it('safety hooks refuse a paid run (safety_hooks_present); positive control: no hooks -> the episode runs, the ledger marks the run failed and the shared caps are restored', async () => {
    const dir = tmp();
    const ledgerFile = path.join(dir, 'l.json');
    throwing.mockClear();
    const undo = vi.fn();
    const capShared = vi.fn(async () => [undo]);
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-HOOKS', deps: { safetyHooks: () => ({}), episode: throwing, capShared }, log: quiet })).rejects.toMatchObject({ code: 'safety_hooks_present' });
    expect(throwing).not.toHaveBeenCalled();
    expect(capShared).not.toHaveBeenCalled();
    expect(existsSync(ledgerFile)).toBe(false);   // refused before any cap is created
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-HOOKS', deps: { safetyHooks: () => null, episode: throwing, capShared }, log: quiet })).rejects.toBe(REACHED);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(throwing.mock.calls[0][0].cap).toBeTruthy();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(readLedger(ledgerFile).runs['PBR-HOOKS-rules_agent'].status).toBe('failed');
  });
  it('a complete paid run is marked complete in the ledger with its spend; free configurations never construct a cap', async () => {
    const dir = tmp();
    const ledgerFile = path.join(dir, 'l.json');
    const reviewer = { queued: 3, done: 2, escalated: 2, skipped: 1, skippedBy: { run_cap: 1 }, stored: 3, raised: 0, capRefused: 0 };
    const episode = vi.fn(async (a) => { a.cap?.record(0.01); return canned({ reviewer: a.cap ? reviewer : null })(a); });
    const r = await runBenchmark({ seeds: [9801], configs: ['rules', 'all'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-OK', deps: { safetyHooks: () => null, episode, capShared: async () => [] }, log: quiet });
    expect(episode.mock.calls.find(([a]) => a.config === 'rules')[0].cap).toBeNull();
    expect(Object.keys(readLedger(ledgerFile).runs)).toEqual(['PBR-OK-all']);
    expect(readLedger(ledgerFile).runs['PBR-OK-all']).toMatchObject({ status: 'complete', spentUsd: 0.01, config: 'all' });
    expect(r.reports.all.paid).toMatchObject({ maxUsd: 0.5, spentUsd: 0.01, capRefused: 0 });
    expect(r.reports.all.reviewer).toMatchObject({ done: 2, escalated: 2, skippedBy: { run_cap: 1 }, maxPerRun: 8 });
    expect(r.reports.rules.paid).toBeNull();
    expect(r.reports.rules.reviewer).toBeNull();
  });
});

describe('metrics, report shape and config', () => {
  it('benchmarkMetrics computes the six metrics from rows (detection by label, chargebacks on authorized checkouts, simulated win rate)', () => {
    const eps = [{ seed: 1, rows: [], labels: [], chargebacks: [], disputes: [], model: {}, campaigns: null, reviewer: null }];
    const empty = benchmarkMetrics(eps, { config: 'rules_no_campaign' });
    expect(Object.keys(empty.detectionByPattern)).toEqual([...PATTERNS]);
    expect(empty.chargebackRate.rate).toBeNull();
    expect(empty.campaigns).toMatchObject({ enabled: false, detected: 0 });
    // Positive control: a canned episode produces non-trivial numbers.
    return canned()({ seed: 9801, config: 'rules' }).then((e) => {
      const m = benchmarkMetrics([e], { config: 'rules' });
      expect(m.detectionByPattern.card_testing).toEqual({ labels: 1, detected: 1, rate: 1 });
      expect(m.detectionByPattern.stolen_card).toEqual({ labels: 1, detected: 0, rate: 0 });
      expect(m.fraudBlockedUsd).toMatchObject({ total: 2, observed: 2, simulated: 0, count: 1 });
      expect(m.chargebackRate).toMatchObject({ chargebacks: 1, coverageForced: 1, authorizedApproved: 1, rate: 1, rateNatural: 0 });
      expect(m.disputeWinRate).toEqual({ disputes: 1, decided: 1, won: 1, rate: 1, decidedBy: 'simulated_issuer' });
      expect(m.falseDeclines).toEqual({ count: 0, per1000: 0, usd: 0 });
      expect(m.campaigns).toMatchObject({ enabled: true, detected: 1, attack: 1, precision: 1 });
    });
  });
  it('the report carries frozen versions, disclosures, the model card limitations and the unverified thresholds', async () => {
    const r = await runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: canned(), readCard: () => ({ limitations: ['card limitation A'] }) }, log: quiet });
    const rep = r.reports.rules;
    expect(rep.frozen.modelSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rep.frozen.bandsModel).toHaveProperty('greyFrom');
    expect(rep.disclosures).toEqual([...BENCHMARK_DISCLOSURES]);
    expect(rep.disclosures).toContain('agent_escalated_by_platform_calibrator_pol_004');
    expect(rep.disclosures).toContain('3ds_counterfactual_label_derived');
    expect(rep.limitations[0]).toBe('card limitation A');
    expect(rep.limitations).toContain('Six seeds; per-pattern detection counts are small.');
    expect(rep.networkThresholds.map(t => t.verification)).toEqual(['unverified', 'unverified', 'unverified']);
    expect(rep.networkThresholds[1].threshold).toEqual({ rate: 0.009, count: 100 });
  });
  it('the frozen configuration is validated against the code it freezes', () => {
    expect(() => validateBenchmarkConfig({ ...BENCHMARK_CONFIG })).not.toThrow();
    expect(() => validateBenchmarkConfig({ ...BENCHMARK_CONFIG, frozen: { ...BENCHMARK_CONFIG.frozen, weightsVersion: 'pay-weights-v2' } })).toThrow(/frozen_versions/);
    expect(() => validateBenchmarkConfig({ ...BENCHMARK_CONFIG, seeds: [1801] })).toThrow(/seeds/);
    expect(() => validateBenchmarkConfig({ ...BENCHMARK_CONFIG, networkThresholds: [{ ...BENCHMARK_CONFIG.networkThresholds[0], verification: 'verified' }] })).toThrow(/network_thresholds/);
  });
  it('writeBenchmarkReport writes JSON once and creates the directory', () => {
    const file = path.join(tmp(), 'nested', 'r.json');
    expect(writeBenchmarkReport({ complete: true, x: 1 }, { file })).toBe(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ complete: true, x: 1 });
  });
});

describe('Triton parity (controller only; stubbed backend here)', () => {
  it('fails above 1e-5 before any episode runs; positive control: an exact backend passes and the parity lands in the report', async () => {
    throwing.mockClear();
    let probs = null;
    const capture = { predict: async (vs) => ({ ok: true, probs: vs.map(() => 0.5) }) };
    // A backend that answers what the in-process ONNX answered (read back through the scorer under test).
    const { tritonParity } = await import('../benchmark.js');
    const { loadModelMeta, STAGING_DIR } = await import('../../../services/payments/model/model-meta.js');
    const meta = loadModelMeta(STAGING_DIR);
    await expect(tritonParity({ seed: 9801, dataset: SMALL, meta, backend: capture })).rejects.toMatchObject({ code: 'triton_parity_failed' });
    const { planFor } = await import('../datasets.js');
    const { onnxLookupScorer } = await import('../onnx-scoring.js');
    const { plan, fixture } = planFor(9801, SMALL);
    ({ probs } = await onnxLookupScorer({ plan, fixture, meta }));
    const exact = { predict: async (_vs, { checkoutIds }) => ({ ok: true, probs: checkoutIds.map(id => probs.get(id)) }) };
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, tritonParity: true, deps: { tritonBackend: capture, episode: throwing }, log: quiet })).rejects.toMatchObject({ code: 'triton_parity_failed' });
    expect(throwing).not.toHaveBeenCalled();
    const r = await runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, tritonParity: true, deps: { tritonBackend: exact, episode: canned() }, log: quiet });
    expect(r.reports.rules.tritonParity).toMatchObject({ maxAbsDiff: 0, tolerance: 1e-5 });
    expect(r.reports.rules.tritonParity.n).toBeGreaterThan(0);
  }, 300000);
});

describe('the CLI', () => {
  it('accepts --no-write as an explicit no-op (A9), rejects unknown flags and contradictions before running anything', async () => {
    expect(parseArgs(['--seeds', '9801', '--configs', 'rules,rules_model', '--no-write'])).toMatchObject({ seeds: [9801], configs: ['rules', 'rules_model'], write: false, noWrite: true });
    const run = vi.fn();
    for (const argv of [['--bogus'], ['--write', '--no-write'], ['--configs', 'nope'], ['--seeds', 'x'], ['--max-usd', '-1'], ['--seeds']]) {
      await expect(main(argv, { log: quiet, run })).rejects.toMatchObject({ code: 'bad_flag' });
    }
    expect(run).not.toHaveBeenCalled();
  });
  it('prints only after the library call returned (writes happen inside it); a failing run prints nothing; one summary line per configuration', async () => {
    const out = [];
    const failing = vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'benchmark_incomplete' }); });
    await expect(main(['--seeds', '9801', '--no-write'], { log: (m) => out.push(m), run: failing })).rejects.toMatchObject({ code: 'benchmark_incomplete' });
    expect(out).toEqual([]);
    const r = await runBenchmark({ seeds: [9801], configs: ['rules', 'rules_model'], dataset: SMALL, deps: { episode: canned() }, log: quiet });
    const passing = vi.fn(async (opts) => { expect(opts).toMatchObject({ seeds: [9801], write: false }); return r; });
    expect(await main(['--seeds', '9801', '--configs', 'rules,rules_model'], { log: (m) => out.push(m), run: passing })).toBe(0);
    expect(out.filter(l => /^rules(_model)?: labels detected/.test(l))).toHaveLength(2);
    expect(out.join('\n')).toMatch(/chargeback rate/);
    expect(out.join('\n')).toMatch(/not stored/);
  });
});

describe('fix round 1', () => {
  it('I1: an episode is incomplete while a timed-out agent call is still running, and the shared clients then stay capped; positive control: once it settles the run completes and they are restored', async () => {
    const mk = (busyForMs) => async ({ onStop: _s }) => {
      const r = { agentBusy: true, enqueue: (_job, cb) => { cb({ status: 'skipped', reason: 'timeout' }); }, status: () => ({ queued: 0, inFlight: 0, done: 0, escalated: 0, skipped: 1, skippedBy: { timeout: 1 }, capRefused: 0 }), stop: async () => {} };
      if (Number.isFinite(busyForMs)) setTimeout(() => { r.agentBusy = false; }, busyForMs).unref?.();
      return r;
    };
    const dir = tmp();
    const ledgerFile = path.join(dir, 'l.json');
    const undo = vi.fn();
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-BUSY', deps: { createReviewer: mk(Infinity), safetyHooks: () => null, capShared: async () => [undo], agentSettleMs: 150 }, log: quiet })).rejects.toMatchObject({ code: 'benchmark_incomplete' });
    expect(undo).not.toHaveBeenCalled();                                   // shared clients stay capped
    expect(readLedger(ledgerFile).runs['PBR-BUSY-rules_agent'].status).toBe('failed');
    const undo2 = vi.fn();
    const r = await runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-SETTLES', deps: { createReviewer: mk(300), safetyHooks: () => null, capShared: async () => [undo2], agentSettleMs: 10000 }, log: quiet });
    expect(r.reports.rules_agent.complete).toBe(true);
    expect(undo2).toHaveBeenCalledTimes(1);
    expect(readLedger(ledgerFile).runs['PBR-SETTLES-rules_agent'].status).toBe('complete');
  }, 300000);
  it('M1: model raise / would-raise and boost are counted on every scored checkout, also one with no action', async () => {
    const { episodeRows } = await import('../intelligence-eval.js');
    const { createMemoryQueryDb } = await import('../../shared/memory-query-db.js');
    const { createKeyedHasher } = await import('../../../agents/core/payment-risk/hashing.js');
    const db = createMemoryQueryDb({ recordCalls: false });
    const runId = 'PCAL-9801';
    const base = { runId, simulated: true, ts: '2026-12-10T11:00:00.000Z', amount: 40, buyerId: 'BYR-AAAAAAAAAA', issuer: { decision: 'approved', threeDS: 'not_attempted' } };
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-NOACTIONMODEL', { ...base, checkoutId: 'CHK-NOACTIONMODEL', eventId: 'E1' });
    await db.insert('pay_scores', 'checkout_id', 'CHK-NOACTIONMODEL', { checkoutId: 'CHK-NOACTIONMODEL', runId, value: 10, band: 'low', model: { version: 'pay-risk-v1', value: 50, band: 'grey', status: 'ok', reason: null, ms: 1 } });
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-NOACTIONBOOST', { ...base, checkoutId: 'CHK-NOACTIONBOOST', eventId: 'E2', ts: '2026-12-10T11:01:00.000Z' });
    await db.insert('pay_scores', 'checkout_id', 'CHK-NOACTIONBOOST', { checkoutId: 'CHK-NOACTIONBOOST', runId, value: 10, band: 'low', model: { version: 'pay-risk-v1', value: 1, band: 'low', status: 'ok', reason: null, ms: 1 } });
    const hookResults = new Map([['CHK-NOACTIONBOOST', { version: 'pay-campaign-v1', hits: ['graph:device'], boost: { counterPoints: 15, capBand: 'grey', graphMinBand: 'grey' } }]]);
    const args = { db, plan: { runId }, seed: 9801, hookResults, patternOf: new Map(), personaOf: new Map(), hasher: createKeyedHasher('e7'.repeat(32)) };
    const shadow = await episodeRows({ ...args, stats: { modelUnavailable: 0, bandMismatches: 0 }, modelMode: 'shadow' });
    expect(shadow.every(r => r.fired.length === 0)).toBe(true);           // neither checkout has an action record
    expect(shadow.map(r => [r.modelWouldRaise, r.modelRaised, r.boosted, r.band])).toEqual([[true, false, false, 'low'], [false, false, true, 'grey']]);
    const block = await episodeRows({ ...args, stats: { modelUnavailable: 0, bandMismatches: 0 }, modelMode: 'block' });
    expect(block.map(r => [r.modelRaised, r.band])).toEqual([[true, 'grey'], [false, 'grey']]);
    const none = await episodeRows({ ...args, stats: { modelUnavailable: 0, bandMismatches: 0 } });   // Task 9 shape unchanged
    expect(none[0]).not.toHaveProperty('modelWouldRaise');
  });
  it('M2: an unreadable or empty model card refuses the run before any episode; positive control: the committed card loads', async () => {
    throwing.mockClear();
    for (const readCard of [() => { throw new Error('ENOENT'); }, () => ({ limitations: [] }), () => ({ limitations: ['ok', 3] }), () => ({})]) {
      await expect(runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: throwing, readCard }, log: quiet })).rejects.toMatchObject({ code: 'model_card_unreadable' });
    }
    expect(throwing).not.toHaveBeenCalled();
    const { benchmarkLimitations } = await import('../benchmark.js');
    expect(benchmarkLimitations().length).toBeGreaterThan(3);
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: throwing }, log: quiet })).rejects.toBe(REACHED);
  });
  it('M4: the model sha256 is pinned in the frozen config; a different loaded model refuses the run; positive control: the staging model passes', async () => {
    const { loadModelMeta, STAGING_DIR } = await import('../../../services/payments/model/model-meta.js');
    const meta = loadModelMeta(STAGING_DIR);
    expect(BENCHMARK_CONFIG.frozen.modelSha256).toBe(meta.sha256);
    expect(() => validateBenchmarkConfig({ ...BENCHMARK_CONFIG, frozen: { ...BENCHMARK_CONFIG.frozen, modelSha256: 'abc' } })).toThrow(/model_sha256/);
    throwing.mockClear();
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: throwing, loadMeta: () => ({ ...meta, sha256: 'ab'.repeat(32) }) }, log: quiet })).rejects.toMatchObject({ code: 'model_sha_mismatch' });
    expect(throwing).not.toHaveBeenCalled();
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: throwing }, log: quiet })).rejects.toBe(REACHED);
    const r = await runBenchmark({ seeds: [9801], configs: ['rules'], dataset: SMALL, deps: { episode: canned() }, log: quiet });
    expect(r.reports.rules.frozen.modelSha256).toBe(meta.sha256);
  });
});
