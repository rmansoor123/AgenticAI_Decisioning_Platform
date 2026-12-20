// The free benchmark path never imports the LLM client (and so can never construct or cap one), never touches a live store,
// and constructs no cap / ledger entry (plan P4 ruling 17; Task 10 brief).
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

vi.mock('../../../agents/core/llm-client.js', () => { throw new Error('llm imported'); });
vi.mock('../../../agents/core/agent-judge.js', () => { throw new Error('agent judge imported'); });
vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const { runBenchmark } = await import('../benchmark.js');

describe('the free path', () => {
  it('runs every free configuration with the LLM client module unimportable and creates no ledger', async () => {
    const ledgerFile = path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-free-')), 'l.json');
    const r = await runBenchmark({ seeds: [9801], configs: ['rules', 'rules_no_campaign', 'rules_model'], dataset: { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 }, ledgerFile, log: () => {} });
    for (const rep of Object.values(r.reports)) {
      expect(rep.complete).toBe(true);
      expect(rep.model.vectorsChecked).toBeGreaterThan(0);
      expect(rep.paid).toBeNull();
    }
    expect(Object.keys(r.reports)).toEqual(['rules', 'rules_no_campaign', 'rules_model']);
    expect(existsSync(ledgerFile)).toBe(false);
  }, 300000);
  it('positive control: the paid path does reach the LLM modules (and so fails here)', async () => {
    const ledgerFile = path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-free-')), 'l.json');
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.1, dataset: { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 }, ledgerFile, runId: 'PBR-FREECTL', deps: { safetyHooks: () => null }, log: () => {} }))
      .rejects.toThrow(/error when mocking a module|imported/);   // vitest wraps the factory error
  }, 300000);
});
