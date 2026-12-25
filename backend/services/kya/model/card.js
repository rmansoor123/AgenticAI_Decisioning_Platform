// backend/services/kya/model/card.js — the model card of kya-risk-v1 for the governance page (plan K3 Task 6): the placed
// model_card.json (size-capped, no symlink), known fields only. Never throws: without a placed model it says so.
// The status is the mode of TS-KYA-MODEL as the caller read it.
import { lstatSync, readFileSync } from 'fs';
import { KYA_MODEL_POLICY_ID } from '../policies/kya-pack.js';
import { SERVED_DIR } from './model-meta.js';

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 6;
const FIELDS = Object.freeze([
  'modelId', 'version', 'type', 'served', 'featuresVersion', 'sha256', 'trainedAt', 'mlflowRunId', 'data', 'splits', 'label', 'bands', 'bandRule', 'metrics', 'leaveOneFarmKindOut', 'importance', 'comparison', 'baseTraffic'
]);

/** Plain values only, strings and depth cut. */
function plain(v, depth = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 400);
  if (depth >= MAX_DEPTH || typeof v !== 'object') throw new Error('unsupported');
  if (Array.isArray(v)) return v.map(x => plain(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.slice(0, 48), plain(x, depth + 1)]));
}

export function kyaModelCards({ dir = SERVED_DIR, policyMode = 'shadow', forcedShadow = false } = {}) {
  try {
    const url = new URL('model_card.json', dir);
    const file = lstatSync(url);
    if (!file.isFile() || file.size > MAX_BYTES) throw new Error('card file');
    const raw = JSON.parse(readFileSync(url, 'utf8'));
    const card = Object.fromEntries(FIELDS.filter(f => raw[f] !== undefined).map(f => [f, plain(raw[f])]));
    const limitations = Array.isArray(raw.limitations) ? raw.limitations.map(x => String(x).slice(0, 1000)) : [];
    return { cards: [{ ...card, limitations, kind: 'kya_model', policyId: KYA_MODEL_POLICY_ID, status: forcedShadow ? 'SHADOW (forced: kill switch)' : String(policyMode ?? 'shadow').toUpperCase() }], unavailable: [] };
  } catch {
    return { cards: [], unavailable: [{ kind: 'kya_model', reason: 'model card unavailable (model not placed)' }] };
  }
}
