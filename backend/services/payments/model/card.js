// backend/services/payments/model/card.js — the pay-risk-v1 model card for the phase e cards route (plan P4 R6). Reads the
// PLACED model_card.json (size-capped, not a symlink), whitelisted fields only; never throws (missing -> unavailable). The
// status follows the effective TS-PAY-MODEL mode (forced shadow when the kill switch is on or controls are unreadable).
import { readFileSync, lstatSync } from 'fs';
import { SERVED_DIR } from './model-meta.js';
import { PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';

const FIELDS = ['modelId', 'version', 'type', 'served', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'calibrationCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'bandSeeds', 'sha256', 'trainedAt', 'mlflowRunId', 'bandRule'];
const MAX_BYTES = 256 * 1024;
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' || v === null ? v : undefined);
function deep(v, d = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 400);
  if (d >= 4 || typeof v !== 'object') throw new Error('unsupported');
  if (Array.isArray(v)) return v.map(x => deep(x, d + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [String(k).slice(0, 40), deep(x, d + 1)]));
}

export function paymentsModelCards({ dir = SERVED_DIR, policyMode = 'shadow', forcedShadow = false } = {}) {
  try {
    const url = new URL('model_card.json', dir);
    const st = lstatSync(url);
    if (!st.isFile() || st.size > MAX_BYTES) throw new Error('card file');
    const raw = JSON.parse(readFileSync(url, 'utf8'));
    const card = Object.fromEntries(FIELDS.filter(f => raw[f] !== undefined).map(f => [f, scalar(raw[f])]).filter(([, v]) => v !== undefined));
    for (const k of ['metrics', 'perPattern', 'leaveOnePatternOut', 'labels', 'labelNoise', 'bands']) if (raw[k] !== undefined) card[k] = deep(raw[k]);
    card.limitations = Array.isArray(raw.limitations) ? raw.limitations.map(String) : [];
    card.disclosures = Array.isArray(raw.disclosures) ? raw.disclosures.map(String) : [];
    card.kind = 'payments_model';
    card.policyId = PAYMENTS_MODEL_POLICY_ID;
    card.status = forcedShadow ? 'SHADOW (forced: kill switch)' : String(policyMode ?? 'shadow').toUpperCase();
    return { cards: [card], unavailable: [] };
  } catch {
    return { cards: [], unavailable: [{ kind: 'payments_model', reason: 'model card unavailable (model not placed)' }] };
  }
}
