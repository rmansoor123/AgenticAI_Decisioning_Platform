// backend/evaluation/safety/sae/registry.js
/** Registry records for self-trained SAEs (plan c2b): ml_models type SAFETY_SAE, ids SSAE-<stamp>-<hex>. */
import { createModelRegistry } from '../model-registry.js';

export const SAE_MODEL_TYPE = 'SAFETY_SAE';
export const saeRegistry = createModelRegistry({ name: 'safety-sae', type: SAE_MODEL_TYPE, idPrefix: 'SSAE' });
