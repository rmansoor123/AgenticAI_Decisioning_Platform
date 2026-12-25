import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runIntelligenceEvaluation, writeIntelligenceReport, intelligenceMetrics, finalTickIso, aucOf, averagePrecisionOf, INTELLIGENCE_DISCLOSURES, INTELLIGENCE_LIMITATIONS, INTELLIGENCE_EVAL_VERSION, HELD_OUT_REPORT, CALIBRATION_REPORT } from '../intelligence-eval.js';
import { verifyOnnxFile, STAGING_ONNX } from '../onnx-scoring.js';
import { loadModelMeta, STAGING_DIR } from '../../../services/payments/model/model-meta.js';
import { main } from '../intelligence-eval-cli.js';
import { assertPinnedModel, PINNED_MODEL_SHA256 } from '../benchmark-config.js';
import { BENCHMARK_CONFIG } from '../benchmark.js';
import { replayPaymentsPlan } from '../replay.js';
import { planFor } from '../datasets.js';
import { EVAL_SECRET } from '../seeds.js';
import { PAYMENTS_WEIGHTS } from '../../../services/payments/scoring.js';

vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };
// Review M4: a smoke-seed size that is known to boost (3 boosted checkouts at seed 9801), so the boost assertions can fire.
const BOOSTING = { buyers: 100, merchants: 5, minutes: 30, historyDays: 7 };

describe('model + boost evaluation (ruling 16)', () => {
  it('runs offline on a smoke seed with the staging ONNX; reports model, campaigns and boost friction; never live', async () => {
    expect(verifyOnnxFile(loadModelMeta(STAGING_DIR), STAGING_ONNX)).toMatch(/^[0-9a-f]{64}$/);
    const r = await runIntelligenceEvaluation({ seeds: [9801], heldOut: false, dataset: BOOSTING });
    expect(r.complete).toBe(true);
    expect(r.version).toBe(INTELLIGENCE_EVAL_VERSION);
    expect(r.model).toHaveProperty('perPattern');
    expect(r.model.vectorMismatches).toBe(0);
    expect(r.model.vectorsChecked).toBeGreaterThan(0);
    expect(r.model.checkouts).toBeGreaterThan(0);
    expect(r.campaigns).toHaveProperty('falseCampaigns');
    expect(r.campaigns.ticks).toBeGreaterThan(0);
    expect(r.boost.asConfigured).toHaveProperty('benignGreyPer1000');
    expect(r.boost.asConfigured).toHaveProperty('benignBoostedByPersona');
    expect(r.boost.bandMismatches).toBe(0);
    // Boost off is exactly the deterministic band (no boost reason anywhere); on can only raise.
    expect(r.boost.asConfigured.off.boostedCheckouts).toBe(0);
    // Positive control (review M4): the boost fired, so the on/off comparisons below are not vacuous.
    expect(r.boost.asConfigured.on.boostedCheckouts).toBeGreaterThan(0);
    expect(r.boost.enforced.on.boostedCheckouts).toBe(r.boost.asConfigured.on.boostedCheckouts);
    const boostedByPersona = Object.values(r.boost.asConfigured.benignBoostedByPersona).reduce((n, x) => n + x.checkouts, 0);
    expect(boostedByPersona).toBe(r.boost.asConfigured.on.benignBoosted);
    if (r.boost.asConfigured.on.benignBoosted > 0) expect(r.boost.asConfigured.on.benignGrey).toBeGreaterThan(r.boost.asConfigured.off.benignGrey);
    expect(r.boost.asConfigured.on.benignGrey + r.boost.asConfigured.on.benignHighPlus).toBeGreaterThanOrEqual(r.boost.asConfigured.off.benignGrey + r.boost.asConfigured.off.benignHighPlus);
    expect(r.boost.asConfigured.on.benignHighPlus).toBe(r.boost.asConfigured.off.benignHighPlus);   // capped at grey: never adds high
    expect(r.disclosures).toEqual(INTELLIGENCE_DISCLOSURES);
    expect(r.limitations).toEqual(INTELLIGENCE_LIMITATIONS);
    expect(JSON.stringify(r)).not.toMatch(/BYR-|CHK-|PCX-|pia_|pid_|pis_|cfp_|dvk_/);
  }, 300000);
  it('refuses held-out / spent / benchmark seeds outside --held-out; held-out is write-once and incomplete runs write nothing', async () => {
    await expect(runIntelligenceEvaluation({ seeds: [1701], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runIntelligenceEvaluation({ seeds: [1801], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runIntelligenceEvaluation({ seeds: [1401], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runIntelligenceEvaluation({ seeds: [2001], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runIntelligenceEvaluation({ seeds: [1101], heldOut: true })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-int-'));
    const file = path.join(dir, 'held.json');
    expect(() => writeIntelligenceReport({ complete: false }, { heldOut: true, file })).toThrow(/intelligence_eval_incomplete/);
    expect(existsSync(file)).toBe(false);
    writeIntelligenceReport({ complete: true, seeds: [1] }, { heldOut: true, file });
    expect(readFileSync(file, 'utf8').endsWith('}\n')).toBe(true);
    expect(() => writeIntelligenceReport({ complete: true, seeds: [1] }, { heldOut: true, file })).toThrow(/held_out_spent/);
    const cal = path.join(dir, 'cal.json');
    writeIntelligenceReport({ complete: true, seeds: [2] }, { heldOut: false, file: cal });
    writeIntelligenceReport({ complete: true, seeds: [3] }, { heldOut: false, file: cal });   // calibration may be rewritten
    expect(JSON.parse(readFileSync(cal, 'utf8')).seeds).toEqual([3]);
    expect(HELD_OUT_REPORT).toMatch(/reports\/intelligence\/pay-intelligence-held-out-1701-1706\.json$/);
    expect(CALIBRATION_REPORT).toMatch(/reports\/intelligence\/pay-intelligence-calibration\.json$/);
  });
  it('the CLI prints usage without running anything', async () => {
    const out = [];
    expect(await main(['--help'], { log: (m) => out.push(m) })).toBe(0);
    expect(out.join('\n')).toMatch(/--held-out/);
  });
  it('the CLI rejects unknown flags, a missing seed list and --held-out combined with --seeds, before running anything', async () => {
    const log = () => {};
    await expect(main(['--nope'], { log })).rejects.toMatchObject({ code: 'bad_flag' });
    await expect(main(['--seeds'], { log })).rejects.toMatchObject({ code: 'bad_flag' });
    await expect(main(['--seeds', 'a,b'], { log })).rejects.toMatchObject({ code: 'bad_flag' });
    await expect(main(['--held-out', '--seeds', '1101'], { log })).rejects.toMatchObject({ code: 'bad_flag' });
    await expect(main(['--held-out', '--write'], { log })).rejects.toMatchObject({ code: 'bad_flag' });
    await expect(main(['--seeds', '1701'], { log })).rejects.toMatchObject({ code: 'seed_not_allowed' });
  });
});

describe('held-out guard in the library (review M1) and the final tick (review M3)', () => {
  // The injected episode throws, so none of these can ever evaluate a held-out seed: each must refuse before running.
  const never = async () => { throw Object.assign(new Error('a held-out episode ran'), { code: 'ran' }); };
  it('runIntelligenceEvaluation({ heldOut: true }) refuses an existing report and any dataset override before running', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-int-ho-'));
    const spent = path.join(dir, 'spent.json');
    writeFileSync(spent, '{}\n');
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: spent, episode: never })).rejects.toMatchObject({ code: 'held_out_spent' });
    const fresh = path.join(dir, 'fresh.json');
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: fresh, dataset: SMALL, episode: never })).rejects.toMatchObject({ code: 'held_out_dataset' });
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: fresh, dataset: { buyers: 150 }, episode: never })).rejects.toMatchObject({ code: 'held_out_dataset' });
    await expect(runIntelligenceEvaluation({ heldOut: true, seeds: [1701, 1702], reportFile: fresh, episode: never })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    expect(existsSync(fresh)).toBe(false);
    // Positive control: past every guard the (injected) episode does run, proving the refusals above came from the guards.
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: fresh, episode: never })).rejects.toMatchObject({ code: 'ran' });
    expect(existsSync(fresh)).toBe(false);
  });
  it('final review M1: the held-out run refuses model_sha_mismatch before any work when the model differs from the benchmark pin', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-int-sha-'));
    const fresh = path.join(dir, 'fresh.json');
    const meta = loadModelMeta(STAGING_DIR);
    expect(meta.sha256).toBe(PINNED_MODEL_SHA256);   // the committed staging model is the pinned one
    const other = () => ({ ...meta, sha256: 'ab'.repeat(32) });
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: fresh, episode: never, loadMeta: other })).rejects.toMatchObject({ code: 'model_sha_mismatch' });
    expect(existsSync(fresh)).toBe(false);
    // the one pin and check, shared with the benchmark (not a copy)
    expect(() => assertPinnedModel(other())).toThrow(/model_sha_mismatch/);
    expect(PINNED_MODEL_SHA256).toBe(BENCHMARK_CONFIG.frozen.modelSha256);
    const src = readFileSync(new URL('../intelligence-eval.js', import.meta.url), 'utf8');
    expect(src).toMatch(/assertPinnedModel\(/);
    expect(src).not.toMatch(/[0-9a-f]{64}/);
    // positive control: the pinned model passes the check and the (injected) episode runs; a calibration run is not pinned
    await expect(runIntelligenceEvaluation({ heldOut: true, reportFile: fresh, episode: never, loadMeta: () => meta })).rejects.toMatchObject({ code: 'ran' });
    await expect(runIntelligenceEvaluation({ seeds: [9801], heldOut: false, episode: never, loadMeta: other })).rejects.toMatchObject({ code: 'ran' });
    expect(existsSync(fresh)).toBe(false);
  });
  it('the CLI writes before it prints: a failing calibration write prints nothing', async () => {
    const out = [];
    const report = { complete: true, seeds: [9801] };
    await expect(main(['--seeds', '9801', '--write'], { log: (m) => out.push(m), run: async () => report, write: () => { throw Object.assign(new Error('disk'), { code: 'disk' }); } })).rejects.toMatchObject({ code: 'disk' });
    expect(out).toEqual([]);
    const ok = [];
    expect(await main(['--seeds', '9801', '--write'], { log: (m) => ok.push(m), run: async () => report, write: () => '/tmp/x.json' })).toBe(0);
    expect(ok).toHaveLength(2);
  });
  it('the final tick runs after the last checkout, never before the anchor', () => {
    const anchor = '2026-12-10T12:00:00.000Z';
    const ev = (ts) => ({ topic: 'payments.checkout', value: { ts } });
    expect(finalTickIso({ windows: { anchor }, events: [ev('2026-12-10T11:00:00.000Z')] })).toBe(anchor);
    expect(finalTickIso({ windows: { anchor }, events: [ev('2026-12-10T11:00:00.000Z'), ev('2026-12-10T12:01:54.000Z'), { topic: 'payments.issuer', value: { ts: '2026-12-10T13:00:00.000Z' } }] })).toBe('2026-12-10T12:01:54.001Z');
    // Seed 1106 (calibration) has a checkout after its anchor: the final tick still sees every checkout.
    const { plan } = planFor(1106);
    const last = plan.events.filter(e => e.topic === 'payments.checkout').map(e => e.value.ts).sort().at(-1);
    expect(last > plan.windows.anchor).toBe(true);
    expect(finalTickIso(plan) > last).toBe(true);
  });
});

describe('replay hooks (A8)', () => {
  it('intelligence is a factory called on the private db before ingestion; onBeforeIngest sees every event with ctx', async () => {
    const { plan, fixture } = planFor(9801, SMALL);
    const calls = [];
    const seen = [];
    const hook = { observe: vi.fn(async () => ({ version: 'pay-campaign-v1', hits: [] })) };
    const res = await replayPaymentsPlan({
      plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
      intelligence: ({ getDb, clock }) => { calls.push({ db: getDb(), clock: clock() }); return { hook, service: { tag: 'svc' } }; },
      onBeforeIngest: async ({ topic, value, ctx }) => { seen.push({ topic, id: value.checkoutId, svc: ctx?.service?.tag }); }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].db).toBe(res.db);
    expect(calls[0].clock).toBe(Date.parse(plan.windows.anchor));
    expect(seen.length).toBe(plan.events.length);
    expect(seen.every(s => s.svc === 'svc')).toBe(true);
    expect(hook.observe).toHaveBeenCalledTimes(res.ingestion.stats.ingested);
    expect(res.ingestion.stats.ingested).toBeGreaterThan(0);
    expect(res.intelligence.service.tag).toBe('svc');
    // A factory answering null attaches nothing.
    const off = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, intelligence: () => null });
    expect(off.intelligence).toBeNull();
  }, 120000);
});

describe('intelligenceMetrics and the rank metrics', () => {
  it('AUC and AP handle ties and degenerate inputs', () => {
    expect(aucOf([0.9, 0.8], [0.1, 0.2])).toBe(1);
    expect(aucOf([0.1], [0.9])).toBe(0);
    expect(aucOf([0.5], [0.5])).toBe(0.5);
    expect(aucOf([], [0.5])).toBeNull();
    expect(averagePrecisionOf([0.9, 0.8], [0.1])).toBe(1);
    expect(averagePrecisionOf([0.5], [0.5])).toBe(0.5);
    expect(averagePrecisionOf([0.2], [0.9])).toBe(0.5);
    expect(averagePrecisionOf([], [0.1])).toBeNull();
  });
  it('builds every section from episodes; campaigns are classified by ground truth; codes and counts only', () => {
    const row = (o) => ({ checkoutId: 'x', pattern: null, persona: null, amount: 120, issuerApproved: true, fired: [], state: null, challenge: null, challengeSimulated: false, challengeRequired: false, netNewChallenge: false, review: false, reviewOutcome: null, stopped: false, stoppedBy: null, blockBasis: null, authorized: true, carrier: 'merchant', band: 'low', boosted: false, accountKey: 'k1', ...o });
    const ep = {
      seed: 1, vectorsChecked: 4, vectorMismatches: 0, bandMismatches: 0, ticks: 3,
      model: [
        { pattern: null, labelId: null, persona: 'regular', p: 0.01, value: 1, band: 'low' },
        { pattern: null, labelId: null, persona: 'household', p: 0.2, value: 20, band: 'grey' },
        { pattern: 'card_testing', labelId: 'L1', persona: null, p: 0.95, value: 95, band: 'high' },
        { pattern: 'card_testing', labelId: 'L1', persona: null, p: 0.5, value: 50, band: 'grey' }
      ],
      campaigns: [
        { members: ['a1', 'a2', 'a3'], detectedAt: '2026-12-10T11:10:00.000Z' },
        { members: ['b1', 'b2', 'b3'], detectedAt: '2026-12-10T11:00:00.000Z' },
        { members: ['a1', 'b1', 'a4'], detectedAt: '2026-12-10T11:00:00.000Z' }
      ],
      accounts: { a1: { attack: true }, a2: { attack: true }, a3: { attack: true }, a4: { attack: true }, b1: { attack: false, persona: 'household' }, b2: { attack: false, persona: 'household' }, b3: { attack: false, persona: 'gifter' } },
      attackLabels: [{ pattern: 'reshipping_ring', accounts: ['a1', 'a2', 'a3', 'a4'], firstTs: '2026-12-10T11:00:00.000Z' }, { pattern: 'stolen_card', accounts: ['z1', 'z2'], firstTs: '2026-12-10T11:00:00.000Z' }],
      replays: {
        as_configured: {
          off: { rows: [row({ persona: 'household' })] },
          on: { rows: [row({ persona: 'household', band: 'grey', boosted: true, challengeRequired: true, netNewChallenge: true, fired: [{ policyId: 'TS-PAY-3DS', outcome: 'would_have' }] })] }
        },
        enforced: { off: { rows: [] }, on: { rows: [] } }
      }
    };
    const m = intelligenceMetrics([ep]);
    expect(m.model.perPattern.card_testing).toMatchObject({ checkouts: 2, labels: 1, auc: 1, labelDetectedGrey: 1, labelDetectedHigh: 1 });
    expect(m.model.benignGreyRate).toBe(0.5);
    expect(m.model.benignHighRate).toBe(0);
    expect(m.campaigns).toMatchObject({ detected: 3, attack: 1, falseCampaigns: 1, mixed: 1 });
    expect(m.campaigns.benignAccountsInCampaignsByPersona).toEqual({ gifter: 1, household: 2 });
    expect(m.campaigns.perLabel).toEqual([{ pattern: 'reshipping_ring', accounts: 4, jaccard: 0.75, minutesToDetect: 0 }, { pattern: 'stolen_card', accounts: 2, jaccard: 0, minutesToDetect: null }]);
    expect(m.boost.asConfigured.benignGreyPer1000).toEqual({ off: 0, on: 1000 });
    expect(m.boost.asConfigured.benignThreeDsPer1000).toEqual({ off: 0, on: 1000 });
    expect(m.boost.asConfigured.benignBoostedByPersona).toEqual({ household: { checkouts: 1, accounts: 1 } });
    expect(m.boost.enforced.falseDeclines).toEqual({ off: 0, on: 0 });
    expect(JSON.stringify(m)).not.toMatch(/a1|b1|L1|k1/);
  });
});
