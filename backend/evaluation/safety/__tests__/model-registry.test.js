// backend/evaluation/safety/__tests__/model-registry.test.js
import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { createModelRegistry } from '../model-registry.js';
import { probeRegistry, PROBE_MODEL_TYPE } from '../whitebox/registry.js';
import { newClassifierIds } from '../classifier/registry.js';
import { PROBES_DIR, MODELS_DIR } from '../classifier/active-pointer.js';

function stubDb() {
  const rows = new Map();
  const ops = {
    insert: vi.fn(async (_t, _f, id, data) => { rows.set(id, structuredClone(data)); }),
    getById: vi.fn(async (_t, f, id) => (rows.has(id) ? { [f]: id, data: structuredClone(rows.get(id)) } : null)),
    update: vi.fn(async (_t, _f, id, data) => { rows.set(id, structuredClone(data)); }),
    query: vi.fn(async (_t, _w, params) => [...rows.values()].filter(d => d.type === params[0] && (params.length < 2 || d.status === params[1])).map(data => ({ data })))
  };
  return { getDb: () => ops, rows };
}

describe('createModelRegistry', () => {
  it('mints prefixed ids and keeps the classifier ids unchanged', () => {
    const now = new Date('2026-12-09T08:15:00Z');
    expect(probeRegistry.newIds(now).modelId).toMatch(/^SPRB-202612090815-[0-9a-f]{4}$/);
    expect(newClassifierIds(now)).toMatchObject({ modelId: expect.stringMatching(/^SCLF-202612090815-/), runId: expect.stringMatching(/^TRUN-202612090815-/), version: '202612090815' });
    expect(() => createModelRegistry({ name: 'x', type: 'X', idPrefix: 'bad prefix' })).toThrow();
  });

  it('registers, transitions through the governance lifecycle, finds the active one and lists newest first', async () => {
    const { getDb, rows } = stubDb();
    await probeRegistry.register(getDb, { modelId: 'SPRB-1', version: '1', labels: ['injection'], datasetId: 'd', baseModel: 'Qwen/Qwen2.5-1.5B-Instruct', actor: 't', now: '2026-12-09T01:00:00Z' });
    await probeRegistry.register(getDb, { modelId: 'SPRB-2', version: '2', labels: ['injection'], datasetId: 'd', baseModel: 'Qwen/Qwen2.5-1.5B-Instruct', actor: 't', now: '2026-12-09T02:00:00Z' });
    expect(rows.get('SPRB-1')).toMatchObject({ type: PROBE_MODEL_TYPE, name: 'safety-whitebox-probes', status: 'TRAINING', framework: 'PyTorch', parentModelId: null });
    for (const status of ['SHADOW', 'CANARY', 'PRODUCTION']) await probeRegistry.transition(getDb, 'SPRB-1', { status, reason: status, actor: 't', now: 'n' });
    await expect(probeRegistry.transition(getDb, 'SPRB-2', { status: 'PRODUCTION', reason: 'skip', actor: 't', now: 'n' })).rejects.toThrow();
    expect(await probeRegistry.findActive(getDb)).toMatchObject({ modelId: 'SPRB-1', status: 'PRODUCTION' });
    expect((await probeRegistry.list(getDb)).map(m => m.modelId)).toEqual(['SPRB-2', 'SPRB-1']);
  });

  it('PROBES_DIR sits next to the classifier under the lab models directory', () => {
    expect(PROBES_DIR).toBe(path.join(MODELS_DIR, 'probes'));
  });

  it('register: model fields never override the registry identity or the initial status (task 5 minor)', async () => {
    const { getDb, rows } = stubDb();
    for (const key of ['name', 'type', 'status']) {
      await expect(probeRegistry.register(getDb, { modelId: `SPRB-${key}`, version: '1', actor: 't', now: 'n', [key]: 'X' })).rejects.toThrow(new RegExp(key));
    }
    expect(rows.size).toBe(0);
    const rec = await probeRegistry.register(getDb, { modelId: 'SPRB-ok', version: '1', labels: ['jailbreak'], actor: 't', now: 'n' });
    expect(rec).toMatchObject({ name: 'safety-whitebox-probes', type: PROBE_MODEL_TYPE, status: 'TRAINING', labels: ['jailbreak'], createdBy: 't', registeredAt: 'n', statusHistory: [] });
  });

  it('findActive: the most recently deployed PRODUCTION row of its own type, null when none (task 5 minor)', async () => {
    const { getDb, rows } = stubDb();
    expect(await probeRegistry.findActive(getDb)).toBe(null);
    rows.set('SPRB-old', { modelId: 'SPRB-old', type: PROBE_MODEL_TYPE, status: 'PRODUCTION', deployedAt: '2026-12-01T00:00:00Z' });
    rows.set('SPRB-new', { modelId: 'SPRB-new', type: PROBE_MODEL_TYPE, status: 'PRODUCTION', deployedAt: '2026-12-05T00:00:00Z' });
    rows.set('SPRB-mid', { modelId: 'SPRB-mid', type: PROBE_MODEL_TYPE, status: 'PRODUCTION', deployedAt: '2026-12-03T00:00:00Z' });
    rows.set('SPRB-undeployed', { modelId: 'SPRB-undeployed', type: PROBE_MODEL_TYPE, status: 'PRODUCTION' });
    rows.set('SPRB-shadow', { modelId: 'SPRB-shadow', type: PROBE_MODEL_TYPE, status: 'SHADOW', deployedAt: '2026-12-09T00:00:00Z' });
    rows.set('SCLF-prod', { modelId: 'SCLF-prod', type: 'SAFETY_CLASSIFIER', status: 'PRODUCTION', deployedAt: '2026-12-09T00:00:00Z' });
    expect((await probeRegistry.findActive(getDb)).modelId).toBe('SPRB-new');
    expect(getDb().query).toHaveBeenLastCalledWith('ml_models', expect.any(String), [PROBE_MODEL_TYPE, 'PRODUCTION'], 10);
  });
});
