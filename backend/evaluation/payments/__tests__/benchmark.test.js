// Plan P4 rulings 17-19 (R5): isolated (no live db / Redis / Neo4j / LLM), frozen, complete-or-nothing, paid refused without a
// cap, a cap breach writes no report.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runBenchmark, writeBenchmarkReport, CONFIGS, FREE_CONFIGS, PAID_CONFIGS, BENCHMARK_CONFIG } from '../benchmark.js';
import { readLedger } from '../paid-ledger.js';
import { main } from '../benchmark-cli.js';

vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };

describe('payments benchmark', () => {
  it('free configurations run offline on a smoke seed with complete, id-free metrics and network thresholds marked unverified', async () => {
    const r = await runBenchmark({ seeds: [9801], configs: FREE_CONFIGS, dataset: SMALL, write: false, log: () => {} });
    expect(Object.keys(r.reports).sort()).toEqual([...FREE_CONFIGS].sort());
    for (const rep of Object.values(r.reports)) {
      expect(rep.complete).toBe(true);
      expect(rep.frozen).toMatchObject({ weightsVersion: 'pay-weights-v0', actionsVersion: 'pay-actions-v2', campaignVersion: 'pay-campaign-v1' });
      expect(rep.metrics).toHaveProperty('detectionByPattern');
      expect(rep.metrics).toHaveProperty('fraudBlockedUsd');
      expect(rep.metrics).toHaveProperty('threeDsPer1000Legit');
      expect(rep.metrics).toHaveProperty('falseDeclines');
      expect(rep.metrics).toHaveProperty('chargebackRate');
      expect(rep.metrics).toHaveProperty('disputeWinRate');
      expect(rep.networkThresholds.every(t => t.verification === 'unverified')).toBe(true);
      expect(JSON.stringify(rep)).not.toMatch(/BYR-|CHK-|PCX-|pia_|pid_|cfp_|dvk_|PSIM-/);
    }
    expect(r.reports.rules_no_campaign.campaigns.detected).toBe(0);
    expect(r.reports.rules.model.vectorMismatches).toBe(0);
  }, 600000);
  it('paid configurations are refused without --max-usd, above $1.00, or with safety hooks installed', async () => {
    expect(CONFIGS).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
    expect(PAID_CONFIGS).toEqual(['rules_agent', 'all']);
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], dataset: SMALL, log: () => {} })).rejects.toMatchObject({ code: 'paid_requires_max_usd' });
    await expect(runBenchmark({ seeds: [9801], configs: ['all'], maxUsd: 1.5, dataset: SMALL, log: () => {} })).rejects.toMatchObject({ code: 'run_cap_too_high' });
  });
  it.each([['cap', 'usd_cap_reached'], ['no_credit', 'openai_no_credit']])('a stop by %s ends the run (%s): no result, no report, the run marked cap_reached in the durable ledger', async (reason, code) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-bench-'));
    const ledgerFile = path.join(dir, 'paid-ledger.json');
    // a reviewer whose capped client refuses on the first review (what capLlmClient does when cap.fits() is false)
    const createReviewer = async ({ onStop }) => ({ enqueue: (_job, cb) => { onStop(reason); cb({ status: 'skipped', reason: 'stopped' }); }, status: () => ({ queued: 0, inFlight: 0, done: 0, skipped: 1, capRefused: 1 }), stop: async () => {} });
    const writeReport = vi.fn();
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-CAPTEST', deps: { createReviewer, writeReport, safetyHooks: () => null, capShared: async () => [] }, log: () => {} })).rejects.toMatchObject({ code });
    expect(writeReport).not.toHaveBeenCalled();
    expect(readLedger(ledgerFile).runs['PBR-CAPTEST-rules_agent'].status).toBe('cap_reached');
  }, 600000);
  it('writeBenchmarkReport refuses an incomplete report and an existing file (write-once)', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-')), 'r.json');
    expect(() => writeBenchmarkReport({ complete: false }, { file })).toThrow(/benchmark_incomplete/);
    expect(existsSync(file)).toBe(false);
    writeBenchmarkReport({ complete: true }, { file });
    expect(() => writeBenchmarkReport({ complete: true }, { file })).toThrow(/held_out_spent/);
  });
  it('refuses spent / intelligence held-out seeds and a write outside the benchmark seeds; the CLI prints usage only', async () => {
    await expect(runBenchmark({ seeds: [1701], configs: ['rules'], log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], write: true, log: () => {} })).rejects.toMatchObject({ code: 'write_requires_benchmark_seeds' });
    const out = [];
    expect(await main(['--help'], { log: (m) => out.push(m) })).toBe(0);
    expect(out.join('\n')).toMatch(/--max-usd/);
    expect(BENCHMARK_CONFIG.version).toBe('pay-benchmark-v1');
  });
});
