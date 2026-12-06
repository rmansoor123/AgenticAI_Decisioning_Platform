import { describe, it, expect } from 'vitest';
import { PolicyRegistry, PolicyGateError, evaluateGates, policyFingerprint, normalizePolicy } from '../policy-registry.js';
import { DEFAULT_PROMOTION_GATES } from '../constants.js';

function memStore(initial = []) {
  const rows = new Map(initial.map(p => [p.policyId, structuredClone(p)]));
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
}
const base = { policyId: 'P1', name: 'Policy one', category: 'scam', severity: 'high', scope: { checkpoints: ['message'] }, layers: ['rules', 'llm_judge'], constitution: 'Defines scams.' };
const good = { precision: 0.95, recall: 0.8, f1: 0.87, sampleSize: 120, inDomainSamples: 25 };

async function registryWith(initial = []) {
  const r = new PolicyRegistry({ store: memStore(initial) });
  await r.init();
  return r;
}

describe('promotion gates: freshness (I3)', () => {
  it('recordMetrics stamps a 16-hex fingerprint of the behaviour fields', async () => {
    const r = await registryWith();
    await r.register(base);
    const p = await r.recordMetrics('P1', good, { source: 'golden-set:RUN-1:abc' });
    expect(p.metrics.policyFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(p.metrics.policyFingerprint).toBe(policyFingerprint(p));
    expect(evaluateGates(p)).toMatchObject({ passed: true, checks: { fresh: true, inDomain: true } });
  });

  it('a threshold edit after recording makes the gates fail on fresh', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', good, { source: 's' });
    const edited = await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana', reason: 'tuning' });
    const gate = evaluateGates(edited);
    expect(gate.checks.fresh).toBe(false);
    expect(gate.passed).toBe(false);
    await expect(r.setMode('P1', 'flag', { actor: 'ana' })).rejects.toBeInstanceOf(PolicyGateError);
  });

  it.each([
    ['layers', { layers: ['rules'] }],
    ['constitution', { constitution: 'Changed.' }],
    ['scope', { scope: { checkpoints: ['message', 'agent_input'] } }],
    ['severity', { severity: 'critical' }],
    ['category', { category: 'phishing' }],
    ['llamaGuardCategories', { llamaGuardCategories: ['S2'] }],
    ['moderationCategories', { moderationCategories: ['harassment'] }],
    ['failMode', { failMode: 'closed' }]
  ])('editing %s makes metrics stale', async (_field, change) => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', good, { source: 's' });
    expect(evaluateGates(await r.update('P1', change, { actor: 'ana' })).checks.fresh).toBe(false);
  });

  it('an unrelated description edit keeps the metrics fresh', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', good, { source: 's' });
    const edited = await r.update('P1', { description: 'clearer wording', name: 'Policy one (renamed)' }, { actor: 'ana' });
    expect(evaluateGates(edited)).toMatchObject({ passed: true, checks: { fresh: true } });
  });

  it('metrics without a fingerprint fail fresh', () => {
    const p = normalizePolicy({ ...base, mode: 'shadow', metrics: { ...good } });
    expect(evaluateGates(p).checks.fresh).toBe(false);
    expect(evaluateGates(p).passed).toBe(false);
  });

  it('a caller cannot supply its own fingerprint', async () => {
    const r = await registryWith();
    await r.register(base);
    const p = await r.recordMetrics('P1', { ...good, policyFingerprint: 'ffffffffffffffff' }, { source: 's' });
    expect(p.metrics.policyFingerprint).toBe(policyFingerprint(p));
  });

  it('a stale policy can still be promoted with overrideGates and a reason', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', good, { source: 's' });
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana' });
    await expect(r.setMode('P1', 'flag', { actor: 'ana', overrideGates: true })).rejects.toThrow(/reason/);
    expect((await r.setMode('P1', 'flag', { actor: 'ana', overrideGates: true, reason: 'incident' })).mode).toBe('flag');
  });
});

describe('promotion gates: in-domain evidence (I6)', () => {
  it('DEFAULT_PROMOTION_GATES requires 20 in-domain samples', () => {
    expect(DEFAULT_PROMOTION_GATES.minInDomainSamples).toBe(20);
  });

  it('normalizePolicy merges the new gate into stored policies that lack it', () => {
    const stored = normalizePolicy({ ...base, promotionGates: { minSamples: 50, minPrecision: 0.9, minRecall: 0.7 } });
    expect(stored.promotionGates.minInDomainSamples).toBe(20);
  });

  it('fails with 11 in-domain samples and passes at 20', async () => {
    const r = await registryWith();
    await r.register(base);
    const low = await r.recordMetrics('P1', { ...good, inDomainSamples: 11 }, { source: 's' });
    expect(evaluateGates(low)).toMatchObject({ passed: false, checks: { samples: true, precision: true, recall: true, fresh: true, inDomain: false } });
    await expect(r.setMode('P1', 'flag', { actor: 'ana' })).rejects.toBeInstanceOf(PolicyGateError);
    const ok = await r.recordMetrics('P1', { ...good, inDomainSamples: 20 }, { source: 's' });
    expect(evaluateGates(ok)).toMatchObject({ passed: true, checks: { inDomain: true } });
  });

  it('missing inDomainSamples counts as 0', () => {
    const p = normalizePolicy({ ...base });
    expect(evaluateGates(p).checks.inDomain).toBe(false);
  });

  it('validates inDomainSamples', async () => {
    const r = await registryWith();
    await r.register(base);
    await expect(r.recordMetrics('P1', { ...good, inDomainSamples: -1 }, { source: 's' })).rejects.toThrow('inDomainSamples');
    await expect(r.recordMetrics('P1', { ...good, inDomainSamples: 2.5 }, { source: 's' })).rejects.toThrow('inDomainSamples');
  });

  it('can still be overridden with a reason', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', { ...good, inDomainSamples: 3 }, { source: 's' });
    expect((await r.setMode('P1', 'flag', { actor: 'ana', overrideGates: true, reason: 'pilot' })).mode).toBe('flag');
  });
});
