// backend/evaluation/safety/whitebox/registry.js
/** Registry records for white-box probe bundles: ml_models type SAFETY_PROBE, ids SPRB-<stamp>-<hex>. */
import { createModelRegistry } from '../model-registry.js';

export const PROBE_MODEL_NAME = 'safety-whitebox-probes';
export const PROBE_MODEL_TYPE = 'SAFETY_PROBE';
export const probeRegistry = createModelRegistry({ name: PROBE_MODEL_NAME, type: PROBE_MODEL_TYPE, idPrefix: 'SPRB' });
