// Plan ATO-4 ruling 17 / R4: the benchmark runs fresh seeded episodes on private in-memory state with a frozen
// configuration; model configs read precomputed ONNX probabilities by event id (every scored event covered); paid agent
// configs are refused without --max-usd and above the cap; reports carry counts and rates only; writing is opt-in.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runBenchmark, CONFIGS, DEFAULT_CONFIGS, MAX_USD_PER_RUN, BENCHMARK_REVIEW_DEFAULTS, scoreWithOnnx, scoreWithTriton, benchmarkLookupBackend, aggregate, summarizeCampaigns, seedCheck, benchmarkLimitations } from '../benchmark.js';
import { readBenchmarkReport } from '../../../services/ato/benchmark-reports.js';
import { writeFileSync, existsSync } from 'fs';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { loadModelMeta } from '../../../services/ato/model/model-meta.js';
import { BACKEND, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { runBenchmarkCli } from '../benchmark-cli.js';
import { BENCHMARK_SEEDS, TRAINING_SPLITS, BOOST_SEEDS, CALIBRATION_SEEDS_USED } from '../seeds.js';

const episode = { sellers: 14, minutes: 60, historyDays: 6 };
const allHigh = (rows) => new Map(rows.map(r => [r.id, 0.99]));

describe('runBenchmark (offline, free)', () => {
  it('benchmark seeds are disjoint from calibration, training and boost seeds', () => {
    const others = new Set([...CALIBRATION_SEEDS_USED, ...Object.values(TRAINING_SPLITS).flatMap(s => s.seeds), ...BOOST_SEEDS]);
    expect(BENCHMARK_SEEDS.filter(s => others.has(s))).toEqual([]);
    expect(BENCHMARK_SEEDS).toEqual([601, 602, 603, 604, 605, 606]);
  });
  it('runs the default configurations with a frozen config and a raise-only model', async () => {
    const r = await runBenchmark({ seeds: [9201], configs: DEFAULT_CONFIGS, scoreVectors: allHigh, episode, write: false, log: () => {} });
    expect(Object.keys(r.configs)).toEqual(DEFAULT_CONFIGS);
    expect(r.frozen).toMatchObject({ weightsVersion: 'ato-weights-v4', featuresVersion: 'ato-features-v2', killChainVersion: 'kill-chain-v2', campaignVersion: 'ato-campaign-v1', modelVersion: 'ato-risk-v1' });
    expect(r.frozen.modelSha256).toMatch(/^[0-9a-f]{64}$/);
    const rules = r.configs.rules;
    const model = r.configs.rules_model;
    expect(model.model).toMatchObject({ unscoredEvents: 0, vectorMismatch: 0 });   // D-m1: pass 2 saw exactly the captured vectors
    expect(model.model.scoredEvents).toBeGreaterThan(0);
    for (const [t, v] of Object.entries(rules.detection.byType)) expect(model.detection.byType[t].detected).toBeGreaterThanOrEqual(v.detected);   // raise-only
    expect(model.friction.benignStepUps).toBeGreaterThanOrEqual(rules.friction.benignStepUps);
    expect(r.configs.rules_no_campaign.campaigns).toBeNull();
    expect(rules.campaigns.groundTruth).toBeGreaterThanOrEqual(1);
    expect(rules.detection.byType.takeover_ring.labels).toBeGreaterThanOrEqual(2);
    expect(rules.spendUsd).toBe(0);
    expect(rules.agent).toBeNull();
    expect(rules.model).toBeNull();
    expect(r.reportId).toMatch(/^ato-benchmark-\d{8}-[0-9a-f]{8}$/);
    expect(JSON.stringify(r)).not.toMatch(/SLR-|AEV-|SES-|ACX-|CMP-|GT-|btok_|@example\.test/);
  }, 180000);
  it('D-S3 + controller carry: per-attack-type stop-before-cash-out (the ring included), bank-change friction and false campaigns per configuration', async () => {
    const r = await runBenchmark({ seeds: [9201], configs: ['rules', 'rules_no_campaign'], episode, log: () => {} });
    const rules = r.configs.rules;
    const ring = rules.cashout.byType.takeover_ring;
    expect(ring.labels).toBe(rules.detection.byType.takeover_ring.labels);
    expect(ring.withCashout).toBeGreaterThanOrEqual(1);
    expect(ring.stoppedBeforeCashout).toBeLessThanOrEqual(ring.withCashout);
    // the account-takeover total stays the calibration definition (the four takeover types, ring excluded)
    const takeoverTotal = ['phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue'].reduce((n, t) => n + (rules.cashout.byType[t]?.withCashout ?? 0), 0);
    expect(rules.cashout.withCashout).toBe(takeoverTotal);
    for (const c of Object.values(r.configs)) {
      expect(c.friction.bankChange).toEqual({ benignEvents: expect.any(Number), benignWithAction: expect.any(Number), wouldBeStepUps: expect.any(Number) });
      expect(c.friction.bankChange.benignWithAction).toBeLessThanOrEqual(c.friction.bankChange.benignEvents);
    }
    expect(rules.friction.bankChange.benignEvents).toBeGreaterThan(0);
    expect(rules.campaigns).toMatchObject({ attackCampaigns: expect.any(Number), falseCampaigns: expect.any(Number), mixedCampaigns: expect.any(Number) });
    expect(rules.campaigns.attackCampaigns + rules.campaigns.falseCampaigns + rules.campaigns.mixedCampaigns).toBe(rules.campaigns.detected);
  }, 180000);
  it('refuses paid configurations without --max-usd and above the cap; never calls the agent factory then', async () => {
    const agentFactory = vi.fn();
    await expect(runBenchmark({ seeds: [9202], configs: ['rules_agent'], episode, agentFactory, log: () => {} })).rejects.toMatchObject({ code: 'paid_config_requires_max_usd' });
    await expect(runBenchmark({ seeds: [9202], configs: ['all'], maxUsd: MAX_USD_PER_RUN + 0.01, episode, agentFactory, scoreVectors: allHigh, log: () => {} })).rejects.toMatchObject({ code: 'max_usd_above_cap' });
    await expect(runBenchmark({ seeds: [9202], configs: ['nope'], episode, log: () => {} })).rejects.toMatchObject({ code: 'unknown_config' });
    await expect(runBenchmark({ seeds: [9202], configs: ['rules'], model: 'triton', episode, log: () => {} })).rejects.toMatchObject({ code: 'triton_client_required' });
    await expect(runBenchmark({ seeds: [9202], configs: ['rules_agent'], maxUsd: 0.5, review: { maxPerHour: -1 }, episode, agentFactory, log: () => {} })).rejects.toMatchObject({ code: 'invalid_review_config' });
    expect(agentFactory).not.toHaveBeenCalled();
    expect(Object.keys(CONFIGS)).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
  });
  it('the agent path is wired through the injected factory (a free stub here) and its spend is reported', async () => {
    const reviewer = { enqueue: (job, onSettled) => { void onSettled({ status: 'done', verdict: 'ALLOW', reason: null }); }, status: () => ({ chargedUsd: 0.04, queued: 0, inFlight: 0 }), stop: async () => {} };
    const agentFactory = vi.fn(async () => reviewer);
    const r = await runBenchmark({ seeds: [9203], configs: ['rules_agent'], maxUsd: 0.05, episode, agentFactory, log: () => {} });
    expect(agentFactory).toHaveBeenCalledWith(expect.objectContaining({ getDb: expect.any(Function), budget: expect.anything() }));
    expect(r.configs.rules_agent.spendUsd).toBeCloseTo(0.04, 6);
  }, 120000);
  it('D-S2: a configurable review rate limit (high by default), a fair budget share per episode, reviewed/skipped counts per configuration', async () => {
    let n = 0;
    const agentFactory = vi.fn(async () => {
      const done = ++n;
      return { enqueue: (job, cb) => { void cb({ status: 'done', verdict: 'ALLOW', reason: null }); }, stop: async () => {},
        status: () => ({ chargedUsd: 0.01, done: 3, skippedBy: { hourly_cap: done, 'agent_error:Bad Code!': 1 }, capSpentUsd: 0.02, capRefused: 0 }) };
    });
    const r = await runBenchmark({ seeds: [9203, 9204], configs: ['rules_agent'], maxUsd: 0.4, review: { maxPerHour: 77 }, episode, agentFactory, log: () => {} });
    expect(agentFactory).toHaveBeenCalledTimes(2);
    for (const [args] of agentFactory.mock.calls) {
      expect(args.review).toEqual({ ...BENCHMARK_REVIEW_DEFAULTS, maxPerHour: 77 });
      expect(args.shareUsd).toBeCloseTo(0.2, 9);   // $0.40 over 2 seeds x 1 paid configuration
      expect(args.cap).toBeTruthy();
    }
    expect(BENCHMARK_REVIEW_DEFAULTS.maxPerHour).toBeGreaterThanOrEqual(1000);
    expect(r.configs.rules_agent.agent).toEqual({ reviewed: 6, skippedBy: { hourly_cap: 3, other: 2 }, capRefused: 0 });
    expect(r.configs.rules_agent.spendUsd).toBeCloseTo(0.04, 6);   // the hard-cap meter wins over the reviewer's reserve accounting
    expect(r.configs.rules_agent.paid).toEqual({ maxUsd: 0.4, allocatedUsd: 0.4, spentUsd: 0.04, capRefused: 0 });   // fix 8
    expect(r.review).toEqual({ ...BENCHMARK_REVIEW_DEFAULTS, maxPerHour: 77 });
  }, 180000);
  it('write: one file per run in the reports directory, identical to the returned report', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-bench-'));
    const r = await runBenchmark({ seeds: [9204], configs: ['rules'], episode, write: true, reportsDir: dir, log: () => {} });
    expect(readdirSync(dir)).toEqual([`${r.reportId}.json`]);
    expect(JSON.parse(readFileSync(path.join(dir, `${r.reportId}.json`), 'utf8'))).toEqual(r);
    // final fix I2: the model card's leave-one-type-out caveat leads the limitations and survives the open view
    const served = readBenchmarkReport(r.reportId, { dir });
    expect(served.limitations[0]).toMatch(/absent from training/);
    const card = JSON.parse(readFileSync(path.join(process.cwd(), 'backend/ml-training/model-repository/ato-risk-v1/model_card.json'), 'utf8'));
    const cs = card.leaveOneTypeOut?.credential_stuffing?.auc;   // the committed card's value (changes when the model is retrained)
    expect(served.limitations[1]).toMatch(new RegExp(`^Model card leave-one-type-out AUC: credential_stuffing ${cs.toFixed(3).replace('.', '\\.')}`));
    expect(served.limitationsTruncated).toBe(false);
    expect(served.limitations).toEqual(r.limitations);
  }, 120000);
  it('final fix I2: benchmarkLimitations puts the card caveat (matched by content) and its per-type AUC first; no card -> base list', () => {
    const card = { limitations: ['unrelated', 'An attack type absent from training is detected far less well: see leaveOneTypeOut (x).'], leaveOneTypeOut: { b_type: { auc: 0.91234 }, a_type: { auc: 0.5 } } };
    const out = benchmarkLimitations(card);
    expect(out[0]).toBe(card.limitations[1]);
    expect(out[1]).toBe('Model card leave-one-type-out AUC: a_type 0.500, b_type 0.912 (a type the model never saw in training is caught far less well; the rules_model numbers are on known templates).');
    expect(out).not.toContain('unrelated');
    expect(out.length).toBe(2 + benchmarkLimitations(null).length);
    expect(benchmarkLimitations(null).some(l => /leave-one-type-out/i.test(l))).toBe(false);
  });
});

describe('model scoring: ONNX in process, Triton parity (stubbed backend, never the real Triton)', () => {
  const vec = (x) => Array.from({ length: 14 }, (_, i) => (i === 2 ? -1 : x));
  it('scoreWithOnnx scores the committed ONNX file in a local Python process (free, offline)', () => {
    const p = scoreWithOnnx([{ id: 'a', vector: vec(0) }, { id: 'b', vector: [1, 1, 5000, 1, 1, 1, 5, 5, 5, 1, 3, 1, 1, 0] }]);
    expect([...p.keys()]).toEqual(['a', 'b']);
    expect(p.get('a')).toBeGreaterThanOrEqual(0);
    expect(p.get('a')).toBeLessThan(0.1);
    expect(p.get('b')).toBeGreaterThan(0.9);
    expect(scoreWithOnnx([]).size).toBe(0);
  }, 60000);
  it('scoreWithTriton batches through the client and maps failures to codes', async () => {
    const calls = [];
    const client = { infer: async (vs) => { calls.push(vs.length); return { ok: true, probs: vs.map(v => v[0] / 10) }; } };
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `e${i}`, vector: vec(i) }));
    const out = await scoreWithTriton(rows, { client, batch: 2 });
    expect(calls).toEqual([2, 2, 1]);
    expect(out.get('e3')).toBeCloseTo(0.3, 9);
    await expect(scoreWithTriton(rows, { client: { infer: async () => ({ ok: false, reason: 'timeout' }) } })).rejects.toMatchObject({ code: 'triton_timeout' });
    await expect(scoreWithTriton(rows, { client: { infer: async () => ({ ok: true, probs: [0.1] }) } })).rejects.toMatchObject({ code: 'triton_bad_output' });
  });
  it('--triton-parity compares Triton with the in-process scores: equal stubs pass and are reported, a drift fails the run', async () => {
    const tritonClient = { infer: vi.fn(async (vs) => ({ ok: true, probs: vs.map(() => 0.42) })) };
    const scoreVectors = (rows) => new Map(rows.map(r => [r.id, 0.42]));
    const r = await runBenchmark({ seeds: [9205], configs: ['rules_model'], tritonParity: true, tritonClient, scoreVectors, episode, log: () => {} });
    expect(r.tritonParity.maxAbsDiff).toBe(0);
    expect(r.tritonParity.n).toBe(r.configs.rules_model.model.scoredEvents);
    expect(r.modelSource).toBe('onnx');
    expect(tritonClient.infer).toHaveBeenCalled();
    const drift = { infer: async (vs) => ({ ok: true, probs: vs.map(() => 0.43) }) };
    await expect(runBenchmark({ seeds: [9205], configs: ['rules_model'], tritonParity: true, tritonClient: drift, scoreVectors, episode, log: () => {} })).rejects.toMatchObject({ code: 'triton_parity_failed' });
  }, 180000);
  it('benchmarkLookupBackend serves the precomputed probabilities and counts vectors that differ from the captured ones (D-m1)', async () => {
    const b = benchmarkLookupBackend(new Map([['e1', 0.3], ['e2', 0.6]]), new Map([['e1', vec(0)], ['e2', vec(1)]]));
    expect(await b.predict([vec(0)], { eventIds: ['e1'] })).toEqual({ ok: true, probs: [0.3] });
    expect(await b.predict([vec(5)], { eventIds: ['e2'] })).toEqual({ ok: true, probs: [0.6] });
    expect(await b.predict([vec(0)], { eventIds: ['e9'] })).toEqual({ ok: false, reason: 'not_scored' });
    expect(b.stats).toEqual({ checked: 3, mismatches: 2 });
  });
});

describe('aggregate', () => {
  it('sums per-type cash-out across seeds and keeps the ring out of the takeover total', () => {
    const s = (ring) => ({ byType: {}, cashoutByType: { takeover_ring: { labels: 3, withCashout: 3, stoppedBeforeCashout: ring }, phishing: { labels: 1, withCashout: 1, stoppedBeforeCashout: 1 } },
      cashout: { labels: 1, withCashout: 1, stoppedBeforeCashout: 1 }, payoutHeldUsd: 0, attackPayoutUsd: 0, benignLogins: 10,
      friction: { benignStepUps: 1, benignHolds: 0, benignHeldUsd: 0, bankChange: { benignEvents: 2, benignWithAction: 1, wouldBeStepUps: 1 } }, falseLockRecommendations: 0, campaigns: null, model: null, agent: null, spendUsd: 0 });
    const a = aggregate([s(2), s(3)]);
    expect(a.cashout).toEqual({ labels: 2, withCashout: 2, stoppedBeforeCashout: 2, byType: { phishing: { labels: 2, withCashout: 2, stoppedBeforeCashout: 2 }, takeover_ring: { labels: 6, withCashout: 6, stoppedBeforeCashout: 5 } } });
    expect(a.friction.bankChange).toEqual({ benignEvents: 4, benignWithAction: 2, wouldBeStepUps: 2 });
    expect(a.friction.stepUpsPer1000BenignLogins).toBe(100);
  });
});

describe('benchmark CLI', () => {
  it('--help is free; Triton needs TRITON_URL; paid configs need --max-usd (refused before any episode)', async () => {
    const lines = [];
    expect(await runBenchmarkCli({ argv: ['node', 'cli', '--help'], env: {}, log: (l) => lines.push(l) })).toBe(0);
    expect(lines.join('\n')).toMatch(/--review-per-hour/);
    await expect(runBenchmarkCli({ argv: ['node', 'cli', '--triton-parity'], env: {}, log: () => {} })).rejects.toThrow(/TRITON_URL/);
    await expect(runBenchmarkCli({ argv: ['node', 'cli', '--configs', 'rules_agent'], env: {}, log: () => {} })).rejects.toMatchObject({ code: 'paid_config_requires_max_usd' });
    await expect(runBenchmarkCli({ argv: ['node', 'cli', '--bogus'], env: {}, log: () => {} })).rejects.toThrow(/unknown flag/);
  });
});

describe('fix round 1', () => {
  it('fix 1: the per-run cap is $1.00 (amendment D-S4) and the usage says so', async () => {
    expect(MAX_USD_PER_RUN).toBe(1);
    await expect(runBenchmark({ seeds: [9202], configs: ['rules_agent'], maxUsd: 1.01, episode, agentFactory: vi.fn(), log: () => {} })).rejects.toMatchObject({ code: 'max_usd_above_cap' });
    const lines = [];
    await runBenchmarkCli({ argv: ['node', 'cli', '--help'], env: {}, log: (l) => lines.push(l) });
    expect(lines.join('\n')).toMatch(/<= 1\.00/);
    expect(lines.join('\n')).not.toMatch(/1\.5/);
  });
  it('fix 2: a cap breach stops the run after the current episode, throws usd_cap_reached and writes no report', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-bench-stop-'));
    const agentFactory = vi.fn(async ({ onStop }) => ({
      enqueue: (job, cb) => { onStop('cap'); void cb({ status: 'skipped', reason: 'stopped' }); }, stop: async () => {}, status: () => ({ done: 0, capRefused: 1, capSpentUsd: 0 })
    }));
    await expect(runBenchmark({ seeds: [9203, 9204], configs: ['rules_agent'], maxUsd: 0.01, episode, agentFactory, write: true, reportsDir: dir, log: () => {} })).rejects.toMatchObject({ code: 'usd_cap_reached' });
    expect(agentFactory).toHaveBeenCalledTimes(1);   // the second seed never ran
    expect(readdirSync(dir)).toEqual([]);
    // the CLI surfaces it as a failure (the entry point exits 1 on any thrown code)
    await expect(runBenchmarkCli({ argv: ['node', 'cli', '--configs', 'rules_agent', '--max-usd', '0.01', '--seeds', '9203,9204'], env: {}, log: () => {},
      run: (o) => runBenchmark({ ...o, episode, agentFactory, reportsDir: dir }) })).rejects.toMatchObject({ code: 'usd_cap_reached' });
    expect(readdirSync(dir)).toEqual([]);
  }, 180000);
  it('fix 3: a paid run is refused while safety hooks are installed in the process (their paid layers would run outside the cap)', async () => {
    const agentFactory = vi.fn();
    setSafetyRuntime({ hooks: {} });
    try {
      await expect(runBenchmark({ seeds: [9202], configs: ['rules_agent'], maxUsd: 0.5, episode, agentFactory, log: () => {} })).rejects.toMatchObject({ code: 'safety_hooks_present' });
    } finally { setSafetyRuntime(null); }
    expect(agentFactory).not.toHaveBeenCalled();
  });
  it('no OpenAI credit stops the run with its own code; it never goes on with a local model', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-bench-'));
    const agentFactory = vi.fn(async ({ onStop }) => ({
      enqueue: (job, cb) => { onStop('no_credit'); void cb({ status: 'skipped', reason: 'stopped' }); }, stop: async () => {}, status: () => ({ done: 0, capRefused: 0, capSpentUsd: 0 })
    }));
    await expect(runBenchmark({ seeds: [9203, 9204], configs: ['rules_agent'], maxUsd: 0.01, episode, agentFactory, write: true, reportsDir: dir, log: () => {} })).rejects.toMatchObject({ code: 'openai_no_credit' });
    expect(agentFactory).toHaveBeenCalledTimes(1);
  });
  it('fix 4: the ONNX file actually scored is hashed, refused when it differs from meta.sha256, and the computed hash is recorded', async () => {
    const r = await runBenchmark({ seeds: [9205], configs: ['rules_model'], scoreVectors: allHigh, episode, log: () => {} });
    expect(r.frozen.onnxSha256).toBe(loadModelMeta().sha256);
    const fake = path.join(mkdtempSync(path.join(tmpdir(), 'ato-onnx-fake-')), 'model.onnx');
    writeFileSync(fake, 'not the committed model');
    const scoreVectors = vi.fn(allHigh);
    await expect(runBenchmark({ seeds: [9205], configs: ['rules_model'], onnxPath: fake, scoreVectors, episode, log: () => {} })).rejects.toMatchObject({ code: 'onnx_sha_mismatch' });
    expect(scoreVectors).not.toHaveBeenCalled();
    const free = await runBenchmark({ seeds: [9205], configs: ['rules'], episode, log: () => {} });
    expect(free.frozen.onnxSha256).toBeNull();   // nothing was scored in process
  }, 180000);
  it('fix 5: superseded and stale campaigns are reported apart from false campaigns', () => {
    const plan = { labels: [{ campaignId: 'GT-1', sellerId: 'A', eventIds: ['e1'] }, { campaignId: 'GT-1', sellerId: 'B', eventIds: ['e2'] }], events: [{ eventId: 'e1', ts: '2026-12-08T11:00:00.000Z' }, { eventId: 'e2', ts: '2026-12-08T11:01:00.000Z' }] };
    const c = (id, members, extra = {}) => ({ campaignId: id, members, status: 'ACTIVE', detectedAt: '2026-12-08T11:10:00.000Z', ...extra });
    const out = summarizeCampaigns({ plan, campaigns: [
      c('C1', ['A', 'B']),
      c('C2', ['A'], { status: 'CLOSED', closedReason: 'superseded', supersededBy: 'C1' }),
      c('C3', ['X', 'Y']),
      c('C4', ['X', 'Z'], { status: 'CLOSED', closedReason: 'superseded', supersededBy: 'C3' }),
      c('C5', ['Q', 'R'], { status: 'CLOSED', closedReason: 'stale' })
    ] });
    expect(out).toMatchObject({ groundTruth: 1, detected: 3, attackCampaigns: 1, falseCampaigns: 2, mixedCampaigns: 0, supersededCampaigns: 2, staleCampaigns: 1, staleFalseCampaigns: 1, meanJaccard: 1 });
    expect(out.ttdMinutes).toEqual([10]);
  });
  it('fix 9: a --seeds override that overlaps calibration, training or boost seeds is flagged', async () => {
    expect(seedCheck([601, 602, 603, 604, 605, 606])).toEqual({ seedsOverride: false, overlap: [] });
    expect(seedCheck([9201])).toEqual({ seedsOverride: true, overlap: [] });
    expect(seedCheck([611, 101, 501, 9201])).toEqual({ seedsOverride: true, overlap: [101, 501, 611] });
    const r = await runBenchmark({ seeds: [101], configs: ['rules'], episode, log: () => {} });
    expect(r).toMatchObject({ seedsOverride: true, overlap: [101] });
  }, 120000);
  it('fix 7: benchmark.js and its CLI never statically reach an LLM client, the db factory, Kafka or the gateway (paid deps load lazily)', () => {
    const STATIC = /(?:\bfrom\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
    const files = new Set();
    const importers = new Map();
    const visit = (f, from) => {
      if (from && from !== f) (importers.get(f) || importers.set(f, new Set()).get(f)).add(from);
      if (files.has(f) || !existsSync(f)) return;
      files.add(f);
      for (const m of readFileSync(f, 'utf8').matchAll(STATIC)) {
        const to = resolveImport(f, m[1]);
        if (to) visit(to.endsWith('.js') || to.endsWith('.json') ? to : `${to}.js`, f);
      }
    };
    for (const e of ['evaluation/ato/benchmark.js', 'evaluation/ato/benchmark-cli.js']) visit(path.join(BACKEND, e), null);
    const rel = [...files].map(f => path.relative(BACKEND, f));
    expect(rel).toContain('services/ato/prevention.js');   // the walk is real
    expect(rel.filter(f => /database-factory|postgres|streaming\/(?!private-topics\.js$)|kafka|llm|openai|anthropic|gateway\/|agents\/specialized\/|capped-llm|marketdojo|cost-tracker/i.test(f))).toEqual([]);
    const legacy = path.join(BACKEND, 'shared/common/database.js');
    expect([...(importers.get(legacy) || [])].map(f => path.relative(BACKEND, f))).toEqual(['agents/core/threshold-manager.js']);
  });
});
