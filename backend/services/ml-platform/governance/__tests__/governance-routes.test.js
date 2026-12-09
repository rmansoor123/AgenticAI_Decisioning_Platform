// backend/services/ml-platform/governance/__tests__/governance-routes.test.js
/** Route-level tests for /api/ml/governance: the status-transition route keeps its behaviour after the lifecycle
 *  extraction (lifecycle.js), and the lineage route reads the JSONB tables through the factory's awaited db_ops. */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';

const store = vi.hoisted(() => ({ ml_models: new Map(), model_training_runs: new Map(), predictionCount: 0 }));
const ops = vi.hoisted(() => ({
  getById: async (t, idField, id) => (store[t].has(id) ? { [idField]: id, data: structuredClone(store[t].get(id)) } : null),
  update: async (t, _idField, id, data) => { store[t].set(id, structuredClone(data)); return { changes: 1 }; },
  insert: async (t, _idField, id, data) => { store[t].set(id, structuredClone(data)); return { changes: 1 }; },
  getAll: async (t) => [...store[t].values()].map(data => ({ data })),
  count: async (t) => store[t].size,
  query: async (t, _where, params) => [...store[t].values()].filter(d => d.modelId === params[0]).map(data => ({ data })),
  raw: async () => [{ cnt: store.predictionCount }]
}));

vi.mock('../../../../shared/common/database.js', () => ({ db_ops: ops }));
vi.mock('../../../../shared/common/database-factory.js', () => ({ getDbOps: () => ops }));

const { default: router } = await import('../index.js');

let server, base;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/api/ml/governance', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/ml/governance`;
});
afterAll(() => server.close());
beforeEach(() => {
  store.ml_models.clear();
  store.model_training_runs.clear();
  store.predictionCount = 0;
});

const patchStatus = (id, body) => fetch(`${base}/models/${id}/status`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
const seed = (model) => store.ml_models.set(model.modelId, model);

describe('PATCH /models/:modelId/status (behaviour unchanged by the lifecycle extraction)', () => {
  it('walks TRAINING -> SHADOW -> CANARY -> PRODUCTION, appending history and stamping deployedAt only in PRODUCTION', async () => {
    seed({ modelId: 'MDL-1', name: 'fraud', status: 'TRAINING', metrics: { accuracy: 0.9 } });
    const shadow = await (await patchStatus('MDL-1', { status: 'SHADOW', reason: 'trained', approvedBy: 'alice' })).json();
    expect(shadow.success).toBe(true);
    expect(shadow.data).toMatchObject({ status: 'SHADOW', metrics: { accuracy: 0.9 } });
    expect(shadow.data.deployedAt).toBeUndefined();
    expect(shadow.data.statusHistory).toEqual([
      { from: 'TRAINING', to: 'SHADOW', reason: 'trained', approvedBy: 'alice', timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }
    ]);
    await patchStatus('MDL-1', { status: 'CANARY', reason: 'canary', approvedBy: 'bob' });
    const res = await patchStatus('MDL-1', { status: 'PRODUCTION', reason: 'go', approvedBy: 'carol' });
    const prod = (await res.json()).data;
    expect(res.status).toBe(200);
    expect(prod.statusHistory.map(h => `${h.from}->${h.to}:${h.approvedBy}`)).toEqual(['TRAINING->SHADOW:alice', 'SHADOW->CANARY:bob', 'CANARY->PRODUCTION:carol']);
    expect(prod.deployedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(store.ml_models.get('MDL-1')).toEqual(prod);
  });

  it('keeps an existing status history', async () => {
    seed({ modelId: 'MDL-2', status: 'PRODUCTION', statusHistory: [{ from: 'CANARY', to: 'PRODUCTION', reason: 'old' }] });
    const data = (await (await patchStatus('MDL-2', { status: 'RETIRED', reason: 'superseded', approvedBy: 'x' })).json()).data;
    expect(data.statusHistory.map(h => h.to)).toEqual(['PRODUCTION', 'RETIRED']);
  });

  it('rejects a transition the table does not allow with 400 and the same message, without writing', async () => {
    seed({ modelId: 'MDL-3', status: 'SHADOW' });
    const res = await patchStatus('MDL-3', { status: 'PRODUCTION', reason: 'skip canary', approvedBy: 'x' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid transition from SHADOW to PRODUCTION' });
    expect(store.ml_models.get('MDL-3').status).toBe('SHADOW');
  });

  it('rejects a missing or unknown target status and transitions out of an unknown current status', async () => {
    seed({ modelId: 'MDL-4', status: 'TRAINING' });
    expect((await patchStatus('MDL-4', {})).status).toBe(400);
    expect((await patchStatus('MDL-4', { status: 'LIVE' })).status).toBe(400);
    seed({ modelId: 'MDL-5', status: 'ARCHIVED' });
    expect(await (await patchStatus('MDL-5', { status: 'TRAINING' })).json()).toEqual({ success: false, error: 'Invalid transition from ARCHIVED to TRAINING' });
  });

  it('returns 404 for an unknown model', async () => {
    const res = await patchStatus('NOPE', { status: 'SHADOW' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'Model not found' });
  });
});

describe('GET /models/:modelId/lineage', () => {
  it('returns the lineage built from JSONB training runs and the prediction count', async () => {
    seed({ modelId: 'SCLF-1', name: 'safety-constitutional-classifier', type: 'SAFETY_CLASSIFIER', version: '1', labels: ['A'] });
    store.model_training_runs.set('TRUN-1', { runId: 'TRUN-1', modelId: 'SCLF-1', status: 'COMPLETED', startedAt: '2026-12-08T10:00:00Z', trainingDataCount: 10, datasetId: 'ds' });
    store.predictionCount = 4;
    const body = await (await fetch(`${base}/models/SCLF-1/lineage`)).json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ modelId: 'SCLF-1', predictionCount: 4, trainingData: { datasets: ['dataset_ds'], samples: 10 }, trainingHistory: [{ runId: 'TRUN-1' }] });
  });

  it('returns 404 for an unknown model', async () => {
    const res = await fetch(`${base}/models/NOPE/lineage`);
    expect(res.status).toBe(404);
  });
});
