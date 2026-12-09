// backend/evaluation/safety/classifier/registry.js
/** ML Platform registry records for constitutional-classifier versions: ml_models (JSONB, model_id) and
 *  model_training_runs (JSONB, run_id). getDb is the database factory's getDbOps; every call is awaited.
 *  Status moves go through the ML governance lifecycle (TRAINING -> SHADOW -> CANARY -> PRODUCTION, RETIRED),
 *  the same table and history/deployedAt logic as PATCH /api/ml/governance/models/:modelId/status. */
import { randomBytes } from 'crypto';
import { applyStatusTransition } from '../../../services/ml-platform/governance/lifecycle.js';

export const CLASSIFIER_MODEL_NAME = 'safety-constitutional-classifier';
export const CLASSIFIER_MODEL_TYPE = 'SAFETY_CLASSIFIER';

export function newClassifierIds(now = new Date()) {
  const stamp = now.toISOString().replace(/[^0-9]/g, '').slice(0, 12);
  const suffix = randomBytes(2).toString('hex');
  return { modelId: `SCLF-${stamp}-${suffix}`, runId: `TRUN-${stamp}-${suffix}`, version: stamp };
}

export async function registerClassifierModel(getDb, { modelId, version, labels, constitutionHashes, datasetId, baseModel, parentModelId = null, actor, now }) {
  const record = {
    modelId, name: CLASSIFIER_MODEL_NAME, type: CLASSIFIER_MODEL_TYPE, version, status: 'TRAINING', framework: 'PyTorch',
    baseModel, labels, constitutionHashes, datasetId, parentModelId, createdBy: actor, registeredAt: now, statusHistory: []
  };
  await getDb().insert('ml_models', 'model_id', modelId, record);
  return record;
}

/** Throws InvalidTransitionError (nothing written) when the governance table does not allow the move. */
export async function transitionClassifierModel(getDb, modelId, { status, reason, actor, now, patch = {} }) {
  const row = await getDb().getById('ml_models', 'model_id', modelId);
  if (!row) throw new Error(`ml_models ${modelId} not found`);
  const next = applyStatusTransition(row.data, { status, reason, approvedBy: actor, timestamp: now, patch });
  await getDb().update('ml_models', 'model_id', modelId, next);
  return next;
}

/** Upsert: the factory's insert is INSERT ... ON CONFLICT (run_id) DO UPDATE, so later calls replace the run. */
export async function recordTrainingRun(getDb, run) {
  await getDb().insert('model_training_runs', 'run_id', run.runId, run);
  return run;
}

export async function findActiveClassifier(getDb) {
  const rows = await getDb().query('ml_models', "data->>'type' = ? AND data->>'status' = ?", [CLASSIFIER_MODEL_TYPE, 'PRODUCTION'], 10);
  const models = rows.map(r => r.data).sort((a, b) => String(b.deployedAt || '').localeCompare(String(a.deployedAt || '')));
  return models[0] || null;
}
