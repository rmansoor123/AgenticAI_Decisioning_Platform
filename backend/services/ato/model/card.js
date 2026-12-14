// backend/services/ato/model/card.js
/** The ato-risk-v1 model card for the phase e cards route (plan ATO-4 ruling 12; spec §10). Reads the committed
 *  model_card.json (size-capped, not a symlink), whitelisted scalar fields only; never throws (missing -> unavailable). */
import { readFileSync, lstatSync } from 'fs';
import { fileURLToPath } from 'url';
import { MODEL_CARD_URL } from './model-meta.js';

const FIELDS = ['modelId', 'version', 'type', 'served', 'mode', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'sha256', 'trainedAt', 'mlflowRunId'];
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' ? v : undefined);
const numbers = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' || v === null)) : null);

const MODES = new Set(['shadow', 'flag', 'escalate', 'block', 'draft', 'retired']);
const statusOf = (mode) => `${(MODES.has(mode) ? mode : 'unknown').toUpperCase()} (TS-ATO-MODEL)`;
// Limitations are shown to reviewers as written by the trainer: never shortened (a cut caveat reads as a stronger claim).
const LIMITATION_MAX = 2000;

/** `policyMode` is the live TS-ATO-MODEL mode (the cards route reads it from the registry); the default is shadow, the mode it is registered in. */
export function atoModelCards({ url = MODEL_CARD_URL, policyMode = 'shadow' } = {}) {
  const file = typeof url === 'string' ? url : fileURLToPath(url);
  let c;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || st.size > 1024 * 1024) throw new Error('unsafe');
    c = JSON.parse(readFileSync(file, 'utf8'));
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('shape');
  } catch {
    return { cards: [], unavailable: [{ kind: 'ato_model', reason: 'model card unreadable' }] };
  }
  const details = Object.fromEntries(FIELDS.map(f => [f, scalar(c[f])]).filter(([, v]) => v !== undefined));
  const perType = c.testPerAttackType && typeof c.testPerAttackType === 'object' ? Object.fromEntries(Object.entries(c.testPerAttackType).map(([t, m]) => [String(t).slice(0, 40), numbers(m)])) : null;
  // One extra level is whitelisted (D-m6): per-type metric objects of numeric leaves, as for testPerAttackType.
  const leaveOne = c.leaveOneTypeOut && typeof c.leaveOneTypeOut === 'object' ? Object.fromEntries(Object.entries(c.leaveOneTypeOut).map(([t, m]) => [String(t).slice(0, 40), numbers(m)])) : null;
  return {
    cards: [{
      kind: 'ato_model', modelId: details.modelId ?? 'ato-risk-v1', name: 'ato-risk-v1 (account-takeover risk)', type: details.type ?? null, version: details.version ?? null, status: statusOf(policyMode),
      purpose: scalar(c.purpose) ?? null, data: { trainingData: 'seeded simulator replays', trainCount: details.trainCount ?? null, valCount: details.valCount ?? null, testCount: details.testCount ?? null },
      metrics: { test: numbers(c.testMetrics), perAttackType: perType, leaveOneTypeOut: leaveOne, bands: numbers(c.bands) }, promotion: null, artifacts: { modelCard: true },
      details, limitations: Array.isArray(c.limitations) ? c.limitations.slice(0, 20).map(x => String(x).slice(0, LIMITATION_MAX)) : [], missing: details.mlflowRunId ? [] : ['mlflow run']
    }],
    unavailable: []
  };
}
