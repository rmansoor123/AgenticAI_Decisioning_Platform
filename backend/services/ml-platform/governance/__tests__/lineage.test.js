// backend/services/ml-platform/governance/__tests__/lineage.test.js
import { describe, it, expect, vi } from 'vitest';
import { loadLineage, buildLineage } from '../lineage.js';

const classifier = { modelId: 'SCLF-1', name: 'safety-constitutional-classifier', type: 'SAFETY_CLASSIFIER', version: '1', labels: ['A', 'B'],
  artifacts: { modelPath: 'backend/safety-lab/models/safety-classifier/SCLF-1', modelCard: 'backend/safety-lab/models/safety-classifier/SCLF-1/model_card.json' } };
const run = { runId: 'TRUN-1', modelId: 'SCLF-1', status: 'COMPLETED', startedAt: '2026-12-08T10:00:00Z', completedAt: '2026-12-08T10:30:00Z',
  trainingDataCount: 4000, validationDataCount: 400, finalLoss: 0.12, finalAccuracy: 0.95, metrics: { golden: { macroF1: 0.8 } }, datasetId: 'abc' };

describe('model lineage (JSONB tables, factory db_ops, awaited)', () => {
  it('reads training runs and the prediction count by data->>modelId', async () => {
    const ops = {
      getById: vi.fn(async () => ({ model_id: 'SCLF-1', data: classifier })),
      query: vi.fn(async () => [{ data: run }]),
      raw: vi.fn(async () => [{ cnt: 7 }])
    };
    const l = await loadLineage(() => ops, 'SCLF-1');
    expect(ops.query).toHaveBeenCalledWith('model_training_runs', "data->>'modelId' = ?", ['SCLF-1'], 5);
    expect(ops.raw.mock.calls[0][0]).toBe("SELECT COUNT(*)::int AS cnt FROM prediction_history WHERE data->>'modelId' = ?");
    expect(l.trainingData).toMatchObject({ datasets: ['dataset_abc'], samples: 4000, validationSamples: 400, metrics: { golden: { macroF1: 0.8 } } });
    expect(l.trainingHistory[0]).toMatchObject({ runId: 'TRUN-1', status: 'COMPLETED', accuracy: 0.95, loss: 0.12 });
    expect(l).toMatchObject({ predictionCount: 7, features: { input: 'text', labels: 2 }, artifacts: classifier.artifacts });
  });

  it('returns null for an unknown model', async () => {
    expect(await loadLineage(() => ({ getById: async () => null }), 'NOPE')).toBe(null);
  });

  it('keeps the legacy shape for a model without runs or artifacts', () => {
    const l = buildLineage({ modelId: 'MDL-1', name: 'fraud', version: '1.0.0', features: 42, trainingData: { samples: 10 } }, [], 0);
    expect(l.trainingData).toMatchObject({ samples: 10, message: 'No training runs recorded yet' });
    expect(l.features).toEqual({ featureStore: 'seller_features_v2', featureCount: 42 });
    expect(l.artifacts.modelPath).toBe('s3://ml-models/MDL-1/model.pkl');
  });
});
