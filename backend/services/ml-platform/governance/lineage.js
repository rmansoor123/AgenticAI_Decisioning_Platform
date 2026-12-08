// backend/services/ml-platform/governance/lineage.js
/** Model lineage from the Postgres JSONB tables (ml_models, model_training_runs, prediction_history), read through
 *  the database factory's db_ops with every call awaited. */
export function buildLineage(model, runs = [], predictionCount = 0) {
  const sorted = [...runs].sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  const latest = sorted[0];
  return {
    modelId: model.modelId,
    name: model.name,
    version: model.version,
    trainingData: latest ? {
      datasets: [latest.datasetId ? `dataset_${latest.datasetId}` : `training_run_${latest.runId}`],
      timeRange: { start: latest.startedAt, end: latest.completedAt || 'in_progress' },
      samples: latest.trainingDataCount || 0,
      validationSamples: latest.validationDataCount || 0,
      metrics: latest.metrics ?? null
    } : {
      datasets: model.trainingData?.datasets || [],
      samples: model.trainingData?.samples || 0,
      message: 'No training runs recorded yet'
    },
    features: model.type === 'SAFETY_CLASSIFIER'
      ? { input: 'text', labels: model.labels?.length || 0 }
      : { featureStore: 'seller_features_v2', featureCount: model.features || 150 },
    parentModel: model.parentModelId || null,
    derivedModels: [],
    predictionCount,
    trainingHistory: sorted.map(r => ({
      runId: r.runId, status: r.status, accuracy: r.finalAccuracy ?? null, loss: r.finalLoss ?? null,
      startedAt: r.startedAt, completedAt: r.completedAt ?? null
    })),
    checksum: JSON.stringify(model.metrics || {}).length,
    artifacts: model.artifacts || {
      modelPath: `s3://ml-models/${model.modelId}/model.pkl`,
      metricsPath: `s3://ml-models/${model.modelId}/metrics.json`,
      configPath: `s3://ml-models/${model.modelId}/config.yaml`
    }
  };
}

export async function loadLineage(getDb, modelId) {
  const db = getDb();
  const row = await db.getById('ml_models', 'model_id', modelId);
  if (!row) return null;
  const runs = (await db.query('model_training_runs', "data->>'modelId' = ?", [modelId], 5)).map(r => r.data);
  const [count] = await db.raw("SELECT COUNT(*)::int AS cnt FROM prediction_history WHERE data->>'modelId' = ?", [modelId]);
  return buildLineage(row.data, runs, count?.cnt ?? 0);
}
