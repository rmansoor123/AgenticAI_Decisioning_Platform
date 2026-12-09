import express from 'express';
import { db_ops } from '../../../shared/common/database.js';
import { getDbOps } from '../../../shared/common/database-factory.js';
import { generateMLModel } from '../../../shared/synthetic-data/generators.js';
import { applyStatusTransition, InvalidTransitionError } from './lifecycle.js';
import { loadLineage } from './lineage.js';

const router = express.Router();

// Get all models (model registry)
router.get('/models', async (req, res) => {
  try {
    const { limit = 50, status, type } = req.query;

    let models = await db_ops.getAll('ml_models', parseInt(limit), 0);
    models = models.map(m => m.data);

    if (status) models = models.filter(m => m.status === status);
    if (type) models = models.filter(m => m.type === type);

    res.json({
      success: true,
      data: models,
      total: await db_ops.count('ml_models')
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get model by ID
router.get('/models/:modelId', async (req, res) => {
  try {
    const model = await db_ops.getById('ml_models', 'model_id', req.params.modelId);
    if (!model) {
      return res.status(404).json({ success: false, error: 'Model not found' });
    }
    res.json({ success: true, data: model.data });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Register new model
router.post('/models', async (req, res) => {
  try {
    const modelData = req.body.modelId ? req.body : generateMLModel();
    modelData.registeredAt = new Date().toISOString();
    modelData.status = modelData.status || 'TRAINING';

    await db_ops.insert('ml_models', 'model_id', modelData.modelId, modelData);

    res.status(201).json({ success: true, data: modelData });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update model status (promote/demote)
router.patch('/models/:modelId/status', async (req, res) => {
  try {
    const { status, reason, approvedBy } = req.body;
    const existing = await db_ops.getById('ml_models', 'model_id', req.params.modelId);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Model not found' });
    }

    // Validate and apply the status transition (shared lifecycle; see lifecycle.js)
    let updated;
    try {
      updated = applyStatusTransition(existing.data, { status, reason, approvedBy });
    } catch (err) {
      if (err instanceof InvalidTransitionError) return res.status(400).json({ success: false, error: err.message });
      throw err;
    }

    await db_ops.update('ml_models', 'model_id', req.params.modelId, updated);

    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get model versions
router.get('/models/:modelId/versions', async (req, res) => {
  try {
    const models = (await db_ops.getAll('ml_models', 1000, 0)).map(m => m.data);
    const model = models.find(m => m.modelId === req.params.modelId);

    if (!model) {
      return res.status(404).json({ success: false, error: 'Model not found' });
    }

    // Find all versions of this model (by name)
    const versions = models
      .filter(m => m.name === model.name)
      .sort((a, b) => new Date(b.registeredAt) - new Date(a.registeredAt));

    res.json({ success: true, data: versions });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get model lineage (JSONB tables via the database factory; see lineage.js)
router.get('/models/:modelId/lineage', async (req, res) => {
  try {
    const lineage = await loadLineage(getDbOps, req.params.modelId);
    if (!lineage) return res.status(404).json({ success: false, error: 'Model not found' });
    res.json({ success: true, data: lineage });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get model approvals/audit log
router.get('/models/:modelId/audit', async (req, res) => {
  try {
    const model = await db_ops.getById('ml_models', 'model_id', req.params.modelId);
    if (!model) {
      return res.status(404).json({ success: false, error: 'Model not found' });
    }

    const auditLog = [
      {
        action: 'MODEL_REGISTERED',
        timestamp: model.data.registeredAt || model.data.createdAt,
        user: model.data.createdBy,
        details: { version: model.data.version }
      },
      ...(model.data.statusHistory || []).map(h => ({
        action: `STATUS_CHANGED`,
        timestamp: h.timestamp,
        user: h.approvedBy,
        details: { from: h.from, to: h.to, reason: h.reason }
      }))
    ];

    res.json({ success: true, data: auditLog });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Compare models
router.post('/compare', async (req, res) => {
  try {
    const { modelIds } = req.body;

    const models = modelIds.map(async id => {
      const model = await db_ops.getById('ml_models', 'model_id', id);
      return model?.data;
    }).filter(Boolean);

    if (models.length < 2) {
      return res.status(400).json({ success: false, error: 'Need at least 2 valid models to compare' });
    }

    const comparison = {
      models: models.map(m => ({
        modelId: m.modelId,
        name: m.name,
        version: m.version,
        status: m.status,
        framework: m.framework
      })),
      metrics: models.map(m => ({
        modelId: m.modelId,
        accuracy: m.metrics?.accuracy,
        precision: m.metrics?.precision,
        recall: m.metrics?.recall,
        f1Score: m.metrics?.f1Score,
        auc: m.metrics?.auc,
        latencyP50: m.metrics?.latencyP50,
        latencyP99: m.metrics?.latencyP99
      })),
      winner: {
        byAccuracy: models.reduce((best, m) =>
          (m.metrics?.accuracy || 0) > (best.metrics?.accuracy || 0) ? m : best
        ).modelId,
        byLatency: models.reduce((best, m) =>
          (m.metrics?.latencyP50 || Infinity) < (best.metrics?.latencyP50 || Infinity) ? m : best
        ).modelId
      }
    };

    res.json({ success: true, data: comparison });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get governance statistics
router.get('/stats', async (req, res) => {
  try {
    const models = (await db_ops.getAll('ml_models', 1000, 0)).map(m => m.data);

    const stats = {
      total: models.length,
      byStatus: {},
      byType: {},
      byFramework: {},
      avgMetrics: {
        accuracy: 0,
        precision: 0,
        recall: 0,
        latencyP50: 0
      },
      productionModels: models.filter(m => m.status === 'PRODUCTION').map(m => ({
        modelId: m.modelId,
        name: m.name,
        deployedAt: m.deployedAt
      }))
    };

    let metricsCount = 0;

    models.forEach(m => {
      stats.byStatus[m.status] = (stats.byStatus[m.status] || 0) + 1;
      stats.byType[m.type] = (stats.byType[m.type] || 0) + 1;
      stats.byFramework[m.framework] = (stats.byFramework[m.framework] || 0) + 1;

      if (m.metrics) {
        metricsCount++;
        stats.avgMetrics.accuracy += m.metrics.accuracy || 0;
        stats.avgMetrics.precision += m.metrics.precision || 0;
        stats.avgMetrics.recall += m.metrics.recall || 0;
        stats.avgMetrics.latencyP50 += m.metrics.latencyP50 || 0;
      }
    });

    if (metricsCount > 0) {
      stats.avgMetrics.accuracy /= metricsCount;
      stats.avgMetrics.precision /= metricsCount;
      stats.avgMetrics.recall /= metricsCount;
      stats.avgMetrics.latencyP50 /= metricsCount;
    }

    res.json({ success: true, data: stats });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
