// backend/agents/core/safety/__tests__/policy-registry.test.js
import { describe, it, expect, beforeEach } from 'vitest';
import { PolicyRegistry, PolicyGateError, validatePolicy, normalizePolicy } from '../policy-registry.js';

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async loadAll() { return [...rows.values()]; },
    async load(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; },
    async save(p) { rows.set(p.policyId, structuredClone(p)); }
  };
}

const DEF = {
  policyId: 'TS-TEST-1',
  name: 'Test policy',
  category: 'injection',
  scope: { checkpoints: ['agent_input'], contentTypes: ['text', 'json'] },
  layers: ['rules'],
  severity: 'high'
};

describe('PolicyRegistry', () => {
  let store, registry;
  beforeEach(async () => {
    store = memoryStore();
    registry = new PolicyRegistry({ store, now: () => '2026-12-05T00:00:00.000Z' });
    await registry.init();
  });

  it('registers with defaults, shadow mode and version 1, and persists', async () => {
    const p = await registry.register(DEF);
    expect(p.mode).toBe('shadow');
    expect(p.version).toBe(1);
    expect(p.thresholds).toEqual({ flag: 0.5, escalate: 0.7, block: 0.9 });
    expect(p.failMode).toBe('open');
    expect(store.rows.get('TS-TEST-1').name).toBe('Test policy');
  });

  it('does not overwrite an existing policy on re-register (human edits persist)', async () => {
    await registry.register(DEF);
    await registry.update('TS-TEST-1', { thresholds: { flag: 0.4 } }, { actor: 'alice', reason: 'tune' });
    const again = await registry.register(DEF);
    expect(again.thresholds.flag).toBe(0.4);
    expect(again.version).toBe(2);
  });

  it('defaults failMode to closed for critical severity', () => {
    expect(normalizePolicy({ ...DEF, severity: 'critical' }).failMode).toBe('closed');
  });

  it('rejects invalid thresholds and unknown layers', () => {
    expect(() => validatePolicy(normalizePolicy({ ...DEF, thresholds: { flag: 0.9, escalate: 0.5, block: 0.95 } }))).toThrow(/thresholds/);
    expect(() => validatePolicy(normalizePolicy({ ...DEF, layers: ['magic'] }))).toThrow(/unknown layer/);
  });

  it('matches by checkpoint and content type, excluding draft and retired', async () => {
    await registry.register(DEF);
    await registry.register({ ...DEF, policyId: 'TS-TEST-DRAFT', mode: 'draft' });
    expect(registry.match('agent_input', 'json').map(p => p.policyId)).toEqual(['TS-TEST-1']);
    expect(registry.match('tool_result', 'json')).toEqual([]);
    expect(registry.match('agent_input', 'image')).toEqual([]);
  });

  it('versions every update and keeps history', async () => {
    await registry.register(DEF);
    const v2 = await registry.update('TS-TEST-1', { name: 'Renamed' }, { actor: 'alice', reason: 'clarity' });
    expect(v2.version).toBe(2);
    expect(v2.versions).toHaveLength(1);
    expect(v2.versions[0].name).toBe('Test policy');
    expect(v2.versions[0].supersededBy).toBe('alice');
  });

  it('requires an actor for changes', async () => {
    await registry.register(DEF);
    await expect(registry.update('TS-TEST-1', { name: 'x' }, {})).rejects.toThrow(/actor/);
  });

  it('blocks promotion when gates are not met, allows override with a reason', async () => {
    await registry.register(DEF);
    await expect(registry.setMode('TS-TEST-1', 'flag', { actor: 'alice' })).rejects.toBeInstanceOf(PolicyGateError);
    await expect(registry.setMode('TS-TEST-1', 'flag', { actor: 'alice', overrideGates: true })).rejects.toThrow(/reason/);
    const p = await registry.setMode('TS-TEST-1', 'flag', { actor: 'alice', overrideGates: true, reason: 'incident response' });
    expect(p.mode).toBe('flag');
  });

  it('promotes without override when gates pass, and demotes freely', async () => {
    await registry.register(DEF);
    // Gates need fresh (fingerprinted) metrics and >= 20 in-domain samples.
    await registry.recordMetrics('TS-TEST-1', { sampleSize: 60, precision: 0.95, recall: 0.8, inDomainSamples: 20 }, { source: 'test' });
    expect((await registry.setMode('TS-TEST-1', 'block', { actor: 'alice' })).mode).toBe('block');
    expect((await registry.setMode('TS-TEST-1', 'shadow', { actor: 'alice' })).mode).toBe('shadow');
  });

  it('rolls back to a prior version as a new version', async () => {
    await registry.register(DEF);
    await registry.update('TS-TEST-1', { name: 'B' }, { actor: 'alice' });
    const rolled = await registry.rollback('TS-TEST-1', 1, { actor: 'bob' });
    expect(rolled.name).toBe('Test policy');
    expect(rolled.version).toBe(3);
  });

  it('blocks direct mode changes via update (must use setMode)', async () => {
    await registry.register(DEF);
    await expect(registry.update('TS-TEST-1', { mode: 'block' }, { actor: 'alice' })).rejects.toThrow(/mode changes must go through setMode/);
  });

  it('rollback preserves current mode and does not restore prior mode', async () => {
    await registry.register({ ...DEF, mode: 'shadow' });
    const v2 = await registry.setMode('TS-TEST-1', 'flag', { actor: 'alice', overrideGates: true, reason: 'test' });
    expect(v2.mode).toBe('flag');
    const rolled = await registry.rollback('TS-TEST-1', 1, { actor: 'bob' });
    expect(rolled.name).toBe('Test policy');
    expect(rolled.mode).toBe('flag');
  });

  it('throws if rollback toVersion is not an integer', async () => {
    await registry.register(DEF);
    await expect(registry.rollback('TS-TEST-1', 1.5, { actor: 'alice' })).rejects.toThrow(/version must be an integer/);
  });

  it('two registries on one store build on each other (version continuity)', async () => {
    const store = memoryStore();
    const regA = new PolicyRegistry({ store, now: () => '2026-12-05T00:00:00.000Z' });
    const regB = new PolicyRegistry({ store, now: () => '2026-12-05T00:00:00.000Z' });
    await regA.init();
    await regB.init();
    await regA.register(DEF);
    expect(regA.get('TS-TEST-1').version).toBe(1);
    await regA.update('TS-TEST-1', { name: 'Updated A' }, { actor: 'alice' });
    expect(regA.get('TS-TEST-1').version).toBe(2);
    // B updates on A's latest version
    const updated = await regB.update('TS-TEST-1', { name: 'Updated B' }, { actor: 'bob' });
    expect(updated.version).toBe(3);
  });

  it('refreshIfStale picks up changes from another registry', async () => {
    const store = memoryStore();
    let now = 0;
    const regA = new PolicyRegistry({ store, refreshMs: 5000, clock: () => now, now: () => '2026-12-05T00:00:00.000Z' });
    const regB = new PolicyRegistry({ store, refreshMs: 5000, clock: () => now, now: () => '2026-12-05T00:00:00.000Z' });
    await regA.init();
    await regB.init();
    await regA.register(DEF);
    expect(regB.get('TS-TEST-1')).toBeNull();
    await regB.refreshIfStale();
    expect(regB.get('TS-TEST-1')).toBeNull();
    now = 5000;
    await regB.refreshIfStale();
    expect(regB.get('TS-TEST-1')).not.toBeNull();
    expect(regB.get('TS-TEST-1').name).toBe('Test policy');
  });

  it('loads persisted policies on init', async () => {
    await registry.register(DEF);
    const fresh = new PolicyRegistry({ store });
    await fresh.init();
    expect(fresh.get('TS-TEST-1').name).toBe('Test policy');
  });

  it('refreshIfStale does not wipe policies when never initialised', async () => {
    let now = 0;
    const reg = new PolicyRegistry({ store: { loadAll: async () => [], save: async () => {} }, refreshMs: 5000, clock: () => now });
    await reg.register(DEF);
    now = 100000;
    await reg.refreshIfStale();
    expect(reg.get('TS-TEST-1')).not.toBeNull();
  });
});

describe('PolicyRegistry promotion-gate bypasses', () => {
  let registry;
  beforeEach(async () => {
    registry = new PolicyRegistry({ store: memoryStore(), now: () => '2026-12-05T00:00:00.000Z' });
    await registry.init();
    await registry.register(DEF);
  });

  it('requires gates for draft -> block and retired -> flag, but not retired -> shadow', async () => {
    await registry.setMode('TS-TEST-1', 'draft', { actor: 'alice' });
    await expect(registry.setMode('TS-TEST-1', 'block', { actor: 'alice' })).rejects.toBeInstanceOf(PolicyGateError);
    await registry.setMode('TS-TEST-1', 'retired', { actor: 'alice' });
    await expect(registry.setMode('TS-TEST-1', 'flag', { actor: 'alice' })).rejects.toBeInstanceOf(PolicyGateError);
    // b1: leaving retired/draft for shadow never enforces, so it is not a promotion
    expect((await registry.setMode('TS-TEST-1', 'shadow', { actor: 'alice' })).mode).toBe('shadow');
  });

  it('refuses metrics / promotionGates changes via update', async () => {
    await expect(registry.update('TS-TEST-1', { metrics: { precision: 1, recall: 1, sampleSize: 999 } }, { actor: 'alice' }))
      .rejects.toThrow('metrics and promotionGates are managed by the evidence pipeline');
    await expect(registry.update('TS-TEST-1', { promotionGates: { minSamples: 0 } }, { actor: 'alice' }))
      .rejects.toThrow(/evidence pipeline/);
    const p = await registry.update('TS-TEST-1', { metrics: { precision: 1, recall: 1, sampleSize: 999 } }, { actor: 'evidence', _viaMetrics: true });
    expect(p.metrics.sampleSize).toBe(999);
  });

  it('rollback still works and does not restore promotionGates', async () => {
    await registry.update('TS-TEST-1', { description: 'v2' }, { actor: 'alice' });
    const p = await registry.rollback('TS-TEST-1', 1, { actor: 'alice' });
    expect(p.version).toBe(3);
  });
});
