// backend/evaluation/safety/whitebox/models.js
/** Probe-bundle targets per safety-lab catalogue key (plan c2a, plan-writer rulings 2 and 10). Each key has its own
 *  ml_models type, pointer directory and lab-reload readout: a 7B bundle never retires or replaces the serving
 *  sentinel bundle. `streamed` = the Python trainer extracts layer by layer (the 7B batch job). */
import { PROBES_DIR, PROBES_7B_DIR } from '../classifier/active-pointer.js';
import { probeRegistry, probe7bRegistry } from './registry.js';

export const SENTINEL_KEY = 'qwen2.5-1.5b';
export const PROBE_MODELS = Object.freeze({
  'qwen2.5-1.5b': Object.freeze({
    key: 'qwen2.5-1.5b', baseModel: 'Qwen/Qwen2.5-1.5B-Instruct', registry: probeRegistry, pointerDir: PROBES_DIR,
    pointerName: 'models/probes/ACTIVE.json', streamed: false, servedModelId: (info) => info?.probes?.modelId ?? null
  }),
  'qwen2.5-7b': Object.freeze({
    key: 'qwen2.5-7b', baseModel: 'Qwen/Qwen2.5-7B-Instruct', registry: probe7bRegistry, pointerDir: PROBES_7B_DIR,
    pointerName: 'models/probes-qwen2.5-7b/ACTIVE.json', streamed: true, servedModelId: (info) => info?.nativeProbes?.['qwen2.5-7b']?.modelId ?? null
  })
});

export function parseModelKey(raw) {
  if (raw === undefined) return SENTINEL_KEY;
  if (!Object.hasOwn(PROBE_MODELS, raw)) throw new Error(`--model must be one of ${Object.keys(PROBE_MODELS).join(', ')}`);
  return raw;
}
