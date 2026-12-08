// backend/evaluation/safety/classifier/__tests__/registry.test.js
import { describe, it, expect, vi } from 'vitest';
import { newClassifierIds, registerClassifierModel, transitionClassifierModel, recordTrainingRun, findActiveClassifier, CLASSIFIER_MODEL_NAME, CLASSIFIER_MODEL_TYPE } from '../registry.js';

function stubDb() {
  const tables = { ml_models: new Map(), model_training_runs: new Map() };
  const ops = {
    insert: vi.fn(async (t, _idField, id, data) => { tables[t].set(id, structuredClone(data)); return { changes: 1 }; }),
    getById: vi.fn(async (t, idField, id) => (tables[t].has(id) ? { [idField]: id, data: structuredClone(tables[t].get(id)) } : null)),
    update: vi.fn(async (t, _idField, id, data) => { tables[t].set(id, structuredClone(data)); return { changes: 1 }; }),
    query: vi.fn(async (t, _where, params) => [...tables[t].values()].filter(d => d.type === params[0] && d.status === params[1]).map(data => ({ data })))
  };
  return { getDb: () => ops, ops, tables };
}

describe('classifier registry records', () => {
  it('registers a TRAINING model and keeps a status history through promotion', async () => {
    const { getDb, tables } = stubDb();
    const ids = newClassifierIds(new Date('2026-12-08T12:30:00Z'));
    expect(ids.modelId).toMatch(/^SCLF-202612081230-[0-9a-f]{4}$/);
    expect(ids.version).toBe('202612081230');
    await registerClassifierModel(getDb, { ...ids, labels: ['P'], constitutionHashes: { P: 'h' }, datasetId: 'ds', baseModel: 'answerdotai/ModernBERT-base', parentModelId: null, actor: 'tester', now: 't0' });
    expect(tables.ml_models.get(ids.modelId)).toMatchObject({ name: CLASSIFIER_MODEL_NAME, type: CLASSIFIER_MODEL_TYPE, status: 'TRAINING', framework: 'PyTorch' });
    await transitionClassifierModel(getDb, ids.modelId, { status: 'SHADOW', reason: 'trained', actor: 'tester', now: 't1', patch: { metrics: { f1Score: 0.8 } } });
    const canary = await transitionClassifierModel(getDb, ids.modelId, { status: 'CANARY', reason: 'golden gate passed', actor: 'tester', now: 't2' });
    expect(canary.deployedAt).toBeUndefined();
    const prod = await transitionClassifierModel(getDb, ids.modelId, { status: 'PRODUCTION', reason: 'activated', actor: 'tester', now: 't3' });
    expect(prod.statusHistory.map(h => `${h.from}->${h.to}`)).toEqual(['TRAINING->SHADOW', 'SHADOW->CANARY', 'CANARY->PRODUCTION']);
    expect(prod.statusHistory[2]).toEqual({ from: 'CANARY', to: 'PRODUCTION', reason: 'activated', approvedBy: 'tester', timestamp: 't3' });
    expect(prod).toMatchObject({ deployedAt: 't3', metrics: { f1Score: 0.8 } });
    expect(await findActiveClassifier(getDb)).toMatchObject({ modelId: ids.modelId });
  });

  it('stores training runs as JSONB data keyed by runId, with modelId inside', async () => {
    const { getDb, ops, tables } = stubDb();
    await recordTrainingRun(getDb, { runId: 'TRUN-1', modelId: 'SCLF-1', status: 'RUNNING' });
    expect(ops.insert).toHaveBeenCalledWith('model_training_runs', 'run_id', 'TRUN-1', expect.objectContaining({ modelId: 'SCLF-1' }));
    expect(tables.model_training_runs.get('TRUN-1').status).toBe('RUNNING');
  });

  it('finds the active version by JSONB type and status', async () => {
    const { getDb, ops } = stubDb();
    expect(await findActiveClassifier(getDb)).toBe(null);
    expect(ops.query).toHaveBeenCalledWith('ml_models', "data->>'type' = ? AND data->>'status' = ?", ['SAFETY_CLASSIFIER', 'PRODUCTION'], 10);
  });

  it('follows the governance transition table: no SHADOW -> PRODUCTION shortcut, failed training retires', async () => {
    const { getDb, tables } = stubDb();
    const ids = newClassifierIds(new Date('2026-12-08T12:30:00Z'));
    await registerClassifierModel(getDb, { ...ids, labels: ['P'], constitutionHashes: {}, datasetId: 'ds', baseModel: 'b', actor: 'a', now: 't0' });
    await expect(transitionClassifierModel(getDb, ids.modelId, { status: 'PRODUCTION', reason: 'x', actor: 'a', now: 't' })).rejects.toThrow(/Invalid transition from TRAINING to PRODUCTION/);
    await transitionClassifierModel(getDb, ids.modelId, { status: 'SHADOW', reason: 'trained', actor: 'a', now: 't1' });
    await expect(transitionClassifierModel(getDb, ids.modelId, { status: 'PRODUCTION', reason: 'x', actor: 'a', now: 't' })).rejects.toThrow(/Invalid transition from SHADOW to PRODUCTION/);
    expect(tables.ml_models.get(ids.modelId).status).toBe('SHADOW');
    const other = newClassifierIds(new Date('2026-12-08T12:31:00Z'));
    await registerClassifierModel(getDb, { ...other, labels: ['P'], constitutionHashes: {}, datasetId: 'ds', baseModel: 'b', actor: 'a', now: 't0' });
    expect((await transitionClassifierModel(getDb, other.modelId, { status: 'RETIRED', reason: 'training failed', actor: 'a', now: 't2' })).status).toBe('RETIRED');
  });

  it('refuses to transition an unknown model', async () => {
    await expect(transitionClassifierModel(stubDb().getDb, 'NOPE', { status: 'SHADOW', reason: 'x', actor: 'a', now: 't' })).rejects.toThrow(/not found/);
  });
});
