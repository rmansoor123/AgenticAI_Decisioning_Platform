// A valid meta of kya-risk-v1, as the trainer writes it, and a stand-in for the model server.
import { readFileSync } from 'fs';
import { BEHAVIOUR_FEATURE_IDS, BEHAVIOUR_VERSION } from '../../../../agents/core/agent-identity/behaviour-features.js';

export const CONFIG = JSON.parse(readFileSync(new URL('../../config/kya-behaviour-v2.json', import.meta.url), 'utf8'));
export const ENV = Object.freeze({ TRITON_URL: 'http://localhost:8010' });
export const metaOf = (greyFrom = 0.7) => ({
  modelName: 'kya-risk-v1', version: 'kya-risk-v1', featuresVersion: BEHAVIOUR_VERSION, featureIds: [...BEHAVIOUR_FEATURE_IDS], missing: -1,
  featureConfig: { smallAmountCents: CONFIG.smallAmountCents, windowMinutes: { ...CONFIG.windowMinutes } },
  input: { name: 'features', datatype: 'FP32', dims: [-1, BEHAVIOUR_FEATURE_IDS.length] }, output: { name: 'probabilities', positiveIndex: 1 }, bands: { greyFrom }, sha256: 'a'.repeat(64)
});
export const vector = () => BEHAVIOUR_FEATURE_IDS.map((_, i) => i / 10);
/** A server that always answers `p`. */
export const answers = (p) => async () => ({ ok: true, status: 200, json: async () => ({ outputs: [{ name: 'probabilities', data: [1 - p, p] }] }) });
