// backend/evaluation/safety/whitebox/registry.js
/** Registry records for white-box probe bundles: ml_models type SAFETY_PROBE, ids SPRB-<stamp>-<hex>. */
import { createModelRegistry } from '../model-registry.js';

export const PROBE_MODEL_NAME = 'safety-whitebox-probes';
export const PROBE_MODEL_TYPE = 'SAFETY_PROBE';
export const probeRegistry = createModelRegistry({ name: PROBE_MODEL_NAME, type: PROBE_MODEL_TYPE, idPrefix: 'SPRB' });

/** Phase c2a: 7B probe bundles get their own type so a 7B promotion can never retire the serving sentinel bundle. */
export const PROBE_7B_MODEL_TYPE = 'SAFETY_PROBE_7B';
export const probe7bRegistry = createModelRegistry({ name: 'safety-whitebox-probes-qwen2.5-7b', type: PROBE_7B_MODEL_TYPE, idPrefix: 'SPRBS' });
/** Phase c2a: steering-vector bundles (spec §6.2, §6.4). */
export const STEERING_MODEL_TYPE = 'SAFETY_STEERING';
export const steeringRegistry = createModelRegistry({ name: 'safety-steering-vectors', type: STEERING_MODEL_TYPE, idPrefix: 'SSTV' });
