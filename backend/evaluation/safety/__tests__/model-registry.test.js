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
});
