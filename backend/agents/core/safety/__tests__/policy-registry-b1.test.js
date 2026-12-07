import { describe, it, expect } from 'vitest';
import { PolicyRegistry, PolicyGateError, diffVersions, evaluateGates } from '../policy-registry.js';

function memStore(initial = []) {
  const rows = new Map(initial.map(p => [p.policyId, structuredClone(p)]));
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
}
const base = { policyId: 'P1', name: 'Policy one', category: 'scam', scope: { checkpoints: ['message'] }, layers: ['rules'] };

async function registryWith(initial = []) {
  const r = new PolicyRegistry({ store: memStore(initial) });
  await r.init();
  return r;
}

describe('PolicyRegistry b1', () => {
  it('create() always starts in draft and refuses duplicates', async () => {
    const r = await registryWith();
    const p = await r.create({ ...base, mode: 'block' }, { actor: 'ana' });
    expect(p.mode).toBe('draft');
    expect(p.constitution).toBe('');
    expect(p.packVersion).toBe(1);
    await expect(r.create(base, { actor: 'ana' })).rejects.toThrow('already exists');
    await expect(r.create({ ...base, policyId: 'P2' }, {})).rejects.toThrow('actor');
  });

  it('draft/retired -> shadow is not gated; draft -> flag is', async () => {
    const r = await registryWith();
    await r.create(base, { actor: 'ana' });
    expect((await r.setMode('P1', 'shadow', { actor: 'ana' })).mode).toBe('shadow');
    await r.setMode('P1', 'retired', { actor: 'ana' });
    expect((await r.setMode('P1', 'shadow', { actor: 'ana' })).mode).toBe('shadow');
    await r.setMode('P1', 'draft', { actor: 'ana' });
    await expect(r.setMode('P1', 'flag', { actor: 'ana' })).rejects.toThrow('Promotion gates');
  });

  it('recordMetrics validates and stamps provenance', async () => {
    const r = await registryWith();
    await r.register(base);
    const p = await r.recordMetrics('P1', { precision: 0.93, recall: 0.81, sampleSize: 64, f1: 0.87 }, { source: 'golden-set:RUN-1' });
    expect(p.metrics).toMatchObject({ precision: 0.93, recall: 0.81, sampleSize: 64, f1: 0.87, source: 'golden-set:RUN-1' });
    expect(p.metrics.measuredAt).toBeTruthy();
    expect(p.updatedBy).toBe('evidence-pipeline');
    await expect(r.recordMetrics('P1', { precision: 1.2, recall: 0.5, sampleSize: 1 }, { source: 's' })).rejects.toThrow('precision');
    await expect(r.recordMetrics('P1', { precision: 0.5, recall: 0.5, sampleSize: 1.5 }, { source: 's' })).rejects.toThrow('sampleSize');
    await expect(r.recordMetrics('P1', { precision: 0.5, recall: 0.5, sampleSize: 1 }, {})).rejects.toThrow('source');
  });

  it('register() applies additive pack upgrades to shadow policies and preserves human edits', async () => {
    const r = await registryWith();
    await r.register({ ...base, packVersion: 1 });
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana', reason: 'tuning' });
    const upgraded = await r.register({ ...base, packVersion: 2, layers: ['rules', 'llm_judge'], constitution: 'Defines scams.', thresholds: { flag: 0.9 }, mode: 'block' });
    expect(upgraded.layers).toEqual(['rules', 'llm_judge']);
    expect(upgraded.pendingPackLayers).toBeUndefined();
    expect(upgraded.constitution).toBe('Defines scams.');
    expect(upgraded.packVersion).toBe(2);
    expect(upgraded.thresholds.flag).toBe(0.4);
    expect(upgraded.mode).toBe('shadow');
    expect(upgraded.updatedBy).toBe('policy-pack');
    const again = await r.register({ ...base, packVersion: 2, layers: ['rules', 'similarity'] });
    expect(again.layers).toEqual(['rules', 'llm_judge']);
  });

  it('register() leaves layers of an enforcing policy unchanged and records pendingPackLayers', async () => {
    const r = await registryWith();
    await r.register({ ...base, packVersion: 1 });
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana', reason: 'tuning' });
    await r.setMode('P1', 'flag', { actor: 'ana', overrideGates: true, reason: 'pilot' });
    const upgraded = await r.register({ ...base, packVersion: 2, layers: ['rules', 'llm_judge'], constitution: 'Defines scams.' });
    expect(upgraded.layers).toEqual(['rules']);
    expect(upgraded.pendingPackLayers).toEqual(['llm_judge']);
    expect(upgraded.constitution).toBe('Defines scams.');
    expect(upgraded.packVersion).toBe(2);
    expect(upgraded.mode).toBe('flag');
    expect(upgraded.thresholds.flag).toBe(0.4);
  });

  it('create() ignores supplied metrics and promotionGates', async () => {
    const r = await registryWith();
    const p = await r.create({ ...base, metrics: { precision: 1, recall: 1, sampleSize: 999 }, promotionGates: { minSamples: 0, minPrecision: 0, minRecall: 0 } }, { actor: 'ana' });
    expect(p.metrics).toMatchObject({ precision: null, recall: null, sampleSize: 0 });
    expect(p.promotionGates.minSamples).toBeGreaterThan(0);
    await expect(r.setMode('P1', 'flag', { actor: 'ana' })).rejects.toBeInstanceOf(PolicyGateError);
  });

  it('recordMetrics rejects non-object metrics and ignores unknown keys', async () => {
    const r = await registryWith();
    await r.register(base);
    await expect(r.recordMetrics('P1', null, { source: 's' })).rejects.toThrow('metrics must be an object');
    const p = await r.recordMetrics('P1', { precision: 0.5, recall: 0.5, sampleSize: 2, junk: 1 }, { source: 's' });
    expect(p.metrics.junk).toBeUndefined();
  });

  it('register() never overwrites a human-written constitution', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.update('P1', { constitution: 'Human text' }, { actor: 'ana' });
    const up = await r.register({ ...base, packVersion: 2, constitution: 'Pack text' });
    expect(up.constitution).toBe('Human text');
  });

  it('validates constitution and llamaGuardCategories', async () => {
    const r = await registryWith();
    await expect(r.register({ ...base, constitution: 'x'.repeat(8001) })).rejects.toThrow('constitution');
    await expect(r.register({ ...base, policyId: 'P9', llamaGuardCategories: ['S99'] })).rejects.toThrow('llamaGuardCategories');
    await expect(r.register({ ...base, policyId: 'P8', llamaGuardCategories: [['S1']] })).rejects.toThrow('llamaGuardCategories');
  });

  it('getVersion and diffVersions expose history', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.update('P1', { thresholds: { flag: 0.3 }, name: 'Renamed' }, { actor: 'ana' });
    const v1 = r.getVersion('P1', 1);
    const v2 = r.getVersion('P1', 2);
    expect(v1.name).toBe('Policy one');
    expect(v2.name).toBe('Renamed');
    expect(r.getVersion('P1', 7)).toBeNull();
    expect(diffVersions(v1, v2)).toEqual(expect.arrayContaining([
      { path: 'name', from: 'Policy one', to: 'Renamed' },
      { path: 'thresholds.flag', from: 0.5, to: 0.3 },
      { path: 'version', from: 1, to: 2 }
    ]));
    expect(diffVersions(v1, v2).find(d => d.path.startsWith('updated'))).toBeUndefined();
  });

  it('recordMetrics replaces earlier metric fields instead of inheriting them', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', { precision: 0.9, recall: 0.8, sampleSize: 60, inDomainSamples: 25 }, { source: 's1' });
    const p = await r.recordMetrics('P1', { precision: 0.5, recall: 0.5, sampleSize: 10 }, { source: 's2' });
    expect(p.metrics.inDomainSamples).toBeUndefined();
    expect(p.metrics.source).toBe('s2');
  });
  it('production evidence counts toward in-domain samples only while the policy is unchanged', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.recordMetrics('P1', { precision: 0.95, recall: 0.8, sampleSize: 80, inDomainSamples: 10 }, { source: 'golden' });
    await r.recordProductionEvidence('P1', { samples: 12, precision: 0.92, recall: 0.75, windowDays: 7 });
    expect(evaluateGates(r.get('P1')).checks.inDomain).toBe(true);
    const same = await r.recordProductionEvidence('P1', { samples: 12, precision: 0.92, recall: 0.75, windowDays: 7 });
    expect(same.version).toBe(r.get('P1').version);
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana' });
    expect(evaluateGates(r.get('P1')).checks.inDomain).toBe(false);
    // A production refresh after the edit must not make the old golden metrics look fresh.
    await r.recordProductionEvidence('P1', { samples: 30, precision: 0.95, recall: 0.9, windowDays: 7 });
    const gates = evaluateGates(r.get('P1'));
    expect(gates.checks.fresh).toBe(false);
    expect(gates.checks.inDomain).toBe(true);
  });
  it('production evidence adds no version or history, and survives a concurrent update', async () => {
    const r = await registryWith();
    await r.register(base);
    const v = r.get('P1').version;
    await Promise.all([
      r.recordProductionEvidence('P1', { samples: 5, precision: 0.9, recall: 0.8, positives: 4 }),
      r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana' })
    ]);
    const p = r.get('P1');
    expect(p.version).toBe(v + 1);
    expect(p.versions).toHaveLength(1);
    expect(p.thresholds.flag).toBe(0.4);
    expect(p.metrics.production.samples).toBe(5);
  });

  it('maps every version to its fingerprint; mode-only changes keep it', async () => {
    const r = await registryWith();
    await r.register(base);
    await r.setMode('P1', 'shadow', { actor: 'ana' });
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana' });
    const fp = r.fingerprintsByVersion('P1');
    expect(Object.keys(fp).sort()).toEqual(['1', '2', '3']);
    expect(fp[1]).toBe(fp[2]);
    expect(fp[3]).not.toBe(fp[2]);
  });

  it('fresh production precision below the gate blocks promotion', async () => {
    const r = await registryWith();
    await r.register({ ...base, mode: 'shadow' });
    await r.recordMetrics('P1', { precision: 0.95, recall: 0.9, sampleSize: 80, inDomainSamples: 30 }, { source: 'golden' });
    expect(evaluateGates(r.get('P1')).passed).toBe(true);
    await r.recordProductionEvidence('P1', { samples: 60, precision: 0.5, recall: 0.9, positives: 60 });
    expect(evaluateGates(r.get('P1')).checks.precision).toBe(false);
    await expect(r.setMode('P1', 'flag', { actor: 'ana' })).rejects.toThrow(PolicyGateError);
  });

  it('C1: production precision blocks promotion from 20 positives (minProductionPositives), not 50', async () => {
    const r = await registryWith();
    await r.register({ ...base, mode: 'shadow' });
    await r.recordMetrics('P1', { precision: 0.95, recall: 0.9, sampleSize: 80, inDomainSamples: 30 }, { source: 'golden' });
    await r.recordProductionEvidence('P1', { samples: 25, precision: 0.5, recall: 0.9, positives: 19 });
    expect(evaluateGates(r.get('P1')).checks.precision).toBe(true);
    await r.recordProductionEvidence('P1', { samples: 25, precision: 0.5, recall: 0.9, positives: 20 });
    expect(evaluateGates(r.get('P1')).checks.precision).toBe(false);
    expect(evaluateGates(r.get('P1')).gates.minProductionPositives).toBe(20);
  });

  it('D1: setMode({ expectedFrom }) checks the stored mode and a strictly downward move under the lock', async () => {
    const { PolicyModeConflictError } = await import('../policy-registry.js');
    const store = memStore();
    const r = new PolicyRegistry({ store });
    await r.init();
    await r.register({ ...base, mode: 'flag' });
    await expect(r.setMode('P1', 'shadow', { actor: 'a', expectedFrom: 'block' })).rejects.toThrow(PolicyModeConflictError);
    await expect(r.setMode('P1', 'escalate', { actor: 'a', expectedFrom: 'flag', overrideGates: true, reason: 'x' })).rejects.toThrow('not a demotion');
    store.rows.set('P1', { ...store.rows.get('P1'), mode: 'shadow' });
    await expect(r.setMode('P1', 'shadow', { actor: 'a', expectedFrom: 'flag' })).rejects.toThrow(PolicyModeConflictError);
    store.rows.set('P1', { ...store.rows.get('P1'), mode: 'flag' });
    const out = await r.setMode('P1', 'shadow', { actor: 'auto-demotion', expectedFrom: 'flag', markAutoDemoted: true });
    expect(out).toMatchObject({ mode: 'shadow', lastAutoDemotedAt: expect.any(String) });
  });

  it('D1: recordMetrics keeps production evidence from the record re-read inside the lock', async () => {
    const store = memStore();
    const r = new PolicyRegistry({ store });
    await r.init();
    await r.register(base);
    // Production evidence written by another instance: in the store, not in this registry's cache.
    const stored = store.rows.get('P1');
    store.rows.set('P1', { ...stored, metrics: { ...stored.metrics, production: { samples: 9, precision: 0.4, recall: 1, positives: 9, windowDays: 7, policyFingerprint: 'x', measuredAt: 't' } } });
    expect(r.get('P1').metrics.production).toBeUndefined();
    const p = await r.recordMetrics('P1', { precision: 0.9, recall: 0.9, sampleSize: 60, production: { samples: 1 } }, { source: 'golden' });
    expect(p.metrics.production).toMatchObject({ samples: 9, precision: 0.4 });
  });
});
