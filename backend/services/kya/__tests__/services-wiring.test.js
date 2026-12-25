// The production composition caps pending operators at the configured number: the other cap tests build their own world, so
// only this one fails when services.js stops passing it.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { buildKyaServices } from '../services.js';
import { loadIngressConfig } from '../boot.js';
import { PendingCap } from '../pending-cap.js';
import { pageIdFor } from '../ids.js';
import { withStatements } from './helpers/kya-world.js';

describe('buildKyaServices', () => {
  it('gives the verifier the one-statement read on the db it was built with', async () => {
    const statements = []; const db = withStatements(fakeQueryDb(), statements);
    const built = buildKyaServices({ getDb: () => db, secret: 'ab'.repeat(32), origin: 'http://localhost:3001', config: loadIngressConfig(), getStreaming: () => null, getRedis: () => null, isRedisAvailable: () => false, getAudit: () => null });
    expect(await built.verifier.checkoutRead({ keyId: 'k', agentId: 'a', operatorId: 'o', mandateId: 'm' })).toEqual({ key: null, agent: null, operator: null, mandate: null });
    expect(statements).toHaveLength(1);
    expect(db.calls).toEqual([]);
    built.stopRedisReconnect();
  });
  it('gives the registry the configured cap on pending operators, counted on its own stores', () => {
    const db = fakeQueryDb(); const config = loadIngressConfig();
    const built = buildKyaServices({ getDb: () => db, secret: 'ab'.repeat(32), origin: 'http://localhost:3001', config, getStreaming: () => null, getRedis: () => null, isRedisAvailable: () => false, getAudit: () => null });
    const cap = built.services.registry.pendingCap;
    expect(cap).toBeInstanceOf(PendingCap);
    expect([cap.max, config.maxPendingOperators]).toEqual([2000, 2000]);
    expect(cap.stores).toBe(built.services.stores);
    built.stopRedisReconnect();
  });
  it('scans pages with the cascade and the injection policy of the safety runtime, read when needed', async () => {
    const db = fakeQueryDb(); let runtime = null; const asked = [];
    const built = buildKyaServices({ getDb: () => db, secret: 'ab'.repeat(32), origin: 'http://localhost:3001', config: loadIngressConfig(), getStreaming: () => null, getRedis: () => null, isRedisAvailable: () => false, getAudit: () => null, getSafetyRuntime: () => runtime });
    const { stores, scanner, hijack } = built.services;
    const pageId = pageIdFor('page');
    await stores.pages.put({ pageId, counterparty: 'SLR-A1', category: 'home', text: 'a kettle', runId: null, simulated: false });
    expect(hijack.scanner).toBe(scanner);
    expect(await scanner.scan(pageId)).toMatchObject({ degraded: true, layers: [] });
    runtime = {
      registry: { get: (id) => { asked.push(id); return { policyId: id, version: 1, severity: 'high', mode: 'shadow', layers: ['rules', 'llm_judge'], category: 'indirect_injection', thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 } }; } },
      cascade: { run: async ({ policies: [p] }) => ({ perPolicy: { [p.policyId]: { score: 0.9, certain: false, layerScores: { rules: 0.9 } } }, degraded: [], partial: false, costUsd: 0 }) }
    };
    expect(await scanner.scan(pageId)).toMatchObject({ flagged: true, degraded: false, version: HIJACK_CONFIG.version });
    expect(asked).toEqual(['TS-AGENT-INDIRECT-INJECTION']);
    built.stopRedisReconnect();
  });
});
