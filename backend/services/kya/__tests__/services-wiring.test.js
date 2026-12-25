// The production composition caps pending operators at the configured number: the other cap tests build their own world, so
// only this one fails when services.js stops passing it.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { buildKyaServices } from '../services.js';
import { loadIngressConfig } from '../boot.js';
import { PendingCap } from '../pending-cap.js';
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
});
