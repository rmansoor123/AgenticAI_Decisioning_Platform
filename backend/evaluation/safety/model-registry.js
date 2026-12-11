// backend/evaluation/safety/model-registry.js
/** ML Platform registry records for safety models (constitutional classifier, white-box probe bundles):
 *  ml_models (JSONB, model_id) and model_training_runs (JSONB, run_id). getDb is the database factory's getDbOps;
 *  every call is awaited. Status moves go through the ML governance lifecycle (TRAINING -> SHADOW -> CANARY ->
 *  PRODUCTION, RETIRED), the same table and history/deployedAt logic as PATCH /api/ml/governance/models/:modelId/status. */
import { randomBytes } from 'crypto';
import { applyStatusTransition } from '../../services/ml-platform/governance/lifecycle.js';

const RESERVED_FIELDS = Object.freeze(['name', 'type', 'status']);

export function createModelRegistry({ name, type, idPrefix, framework = 'PyTorch' }) {
  if (!name || !type || !/^[A-Z]{2,8}$/.test(String(idPrefix))) throw new Error('createModelRegistry needs name, type and an upper-case idPrefix');
  return {
    name,
    type,
    newIds(now = new Date()) {
      const stamp = now.toISOString().replace(/[^0-9]/g, '').slice(0, 12);
      const suffix = randomBytes(2).toString('hex');
      return { modelId: `${idPrefix}-${stamp}-${suffix}`, runId: `TRUN-${stamp}-${suffix}`, version: stamp };
    },
    /** fields: model-specific record fields (labels, datasetId, baseModel, ...). They can never set the registry's
     *  identity (name, type) or the initial status: a record always starts TRAINING as this registry's type. */
    async register(getDb, { modelId, version, parentModelId = null, actor, now, ...fields }) {
      const reserved = RESERVED_FIELDS.filter(k => Object.hasOwn(fields, k));
      if (reserved.length) throw new Error(`register: ${reserved.join(', ')} cannot be set by the caller (registry ${name} sets them)`);
      const record = { modelId, name, type, version, status: 'TRAINING', framework, ...fields, parentModelId, createdBy: actor, registeredAt: now, statusHistory: [] };
      await getDb().insert('ml_models', 'model_id', modelId, record);
      return record;
    },
    /** Throws InvalidTransitionError (nothing written) when the governance table does not allow the move. */
    async transition(getDb, modelId, { status, reason, actor, now, patch = {} }) {
      const row = await getDb().getById('ml_models', 'model_id', modelId);
      if (!row) throw new Error(`ml_models ${modelId} not found`);
      const next = applyStatusTransition(row.data, { status, reason, approvedBy: actor, timestamp: now, patch });
      await getDb().update('ml_models', 'model_id', modelId, next);
      return next;
    },
    /** Upsert: the factory's insert is INSERT ... ON CONFLICT (run_id) DO UPDATE, so later calls replace the run. */
    async recordRun(getDb, run) {
      await getDb().insert('model_training_runs', 'run_id', run.runId, run);
      return run;
    },
    /** Rows of this registry's type still TRAINING after olderThanMs (a killed run) -> RETIRED, and their RUNNING runs -> FAILED. */
    async retireStaleTraining(getDb, { actor, now, olderThanMs = 6 * 3600e3, exceptModelId } = {}) {
      const cutoff = new Date(new Date(now).getTime() - olderThanMs).toISOString();
      const reason = 'stale TRAINING row from an interrupted run';
      const rows = await getDb().query('ml_models', "data->>'type' = ? AND data->>'status' = ?", [type, 'TRAINING'], 100);
      const retired = [];
      for (const { data } of rows) {
        // Best-effort sweep: a row without registeredAt is never retired, and one failing row never aborts the run.
        // Known edge (left as is): the cutoff is a fixed 6 h, so a live run longer than that and started by another
        // process could be retired by this sweep.
        if (data.modelId === exceptModelId || !data.registeredAt || !(String(data.registeredAt) < cutoff)) continue;
        try {
          await this.transition(getDb, data.modelId, { status: 'RETIRED', reason, actor, now });
          const runs = await getDb().query('model_training_runs', "data->>'modelId' = ? AND data->>'status' = ?", [data.modelId, 'RUNNING'], 20);
          for (const { data: run } of runs) await getDb().insert('model_training_runs', 'run_id', run.runId, { ...run, status: 'FAILED', completedAt: now, error: reason });
          retired.push(data.modelId);
        } catch (err) {
          console.warn(`[${name}] retireStaleTraining skipped ${data.modelId}: ${err.message}`);
        }
      }
      return retired;
    },
    async findActive(getDb) {
      const rows = await getDb().query('ml_models', "data->>'type' = ? AND data->>'status' = ?", [type, 'PRODUCTION'], 10);
      return rows.map(r => r.data).sort((a, b) => String(b.deployedAt || '').localeCompare(String(a.deployedAt || '')))[0] || null;
    },
    async list(getDb, limit = 50) {
      const rows = await getDb().query('ml_models', "data->>'type' = ?", [type], limit);
      return rows.map(r => r.data).sort((a, b) => String(b.registeredAt || '').localeCompare(String(a.registeredAt || '')));
    }
  };
}
