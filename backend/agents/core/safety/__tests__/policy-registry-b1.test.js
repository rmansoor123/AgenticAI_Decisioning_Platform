import { describe, it, expect } from 'vitest';
import { PolicyRegistry, diffVersions } from '../policy-registry.js';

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

  it('register() applies additive pack upgrades and preserves human edits', async () => {
    const r = await registryWith();
    await r.register({ ...base, packVersion: 1 });
    await r.update('P1', { thresholds: { flag: 0.4 } }, { actor: 'ana', reason: 'tuning' });
    await r.setMode('P1', 'flag', { actor: 'ana', overrideGates: true, reason: 'pilot' });
    const upgraded = await r.register({ ...base, packVersion: 2, layers: ['rules', 'llm_judge'], constitution: 'Defines scams.', thresholds: { flag: 0.9 }, mode: 'shadow' });
    expect(upgraded.layers).toEqual(['rules', 'llm_judge']);
    expect(upgraded.constitution).toBe('Defines scams.');
    expect(upgraded.packVersion).toBe(2);
    expect(upgraded.thresholds.flag).toBe(0.4);
    expect(upgraded.mode).toBe('flag');
    expect(upgraded.updatedBy).toBe('policy-pack');
    const again = await r.register({ ...base, packVersion: 2, layers: ['rules', 'similarity'] });
    expect(again.layers).toEqual(['rules', 'llm_judge']);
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
});
