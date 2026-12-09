// backend/evaluation/safety/classifier/registry.js
/** Registry records for constitutional-classifier versions (ml_models type SAFETY_CLASSIFIER, ids SCLF-...).
 *  Thin bindings of the shared safety model registry (../model-registry.js). */
import { createModelRegistry } from '../model-registry.js';

export const CLASSIFIER_MODEL_NAME = 'safety-constitutional-classifier';
export const CLASSIFIER_MODEL_TYPE = 'SAFETY_CLASSIFIER';
/** The registry instance (the shared training pipeline, ../training-pipeline.js, drives it directly). */
export const classifierRegistry = createModelRegistry({ name: CLASSIFIER_MODEL_NAME, type: CLASSIFIER_MODEL_TYPE, idPrefix: 'SCLF' });

export const newClassifierIds = (now = new Date()) => classifierRegistry.newIds(now);
export const registerClassifierModel = (getDb, { modelId, version, labels, constitutionHashes, datasetId, baseModel, parentModelId = null, actor, now }) =>
  classifierRegistry.register(getDb, { modelId, version, baseModel, labels, constitutionHashes, datasetId, parentModelId, actor, now });
/** Throws InvalidTransitionError (nothing written) when the governance table does not allow the move. */
export const transitionClassifierModel = (getDb, modelId, opts) => classifierRegistry.transition(getDb, modelId, opts);
export const recordTrainingRun = (getDb, run) => classifierRegistry.recordRun(getDb, run);
export const findActiveClassifier = (getDb) => classifierRegistry.findActive(getDb);
