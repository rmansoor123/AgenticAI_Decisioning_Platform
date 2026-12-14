// backend/services/ato/model/card.js
/** The ato-risk-v1 model card for the phase e cards route (plan ATO-4 ruling 12; spec §10). Reads the committed
 *  model_card.json (size-capped, not a symlink), whitelisted scalar fields only; never throws (missing -> unavailable). */
import { readFileSync, lstatSync } from 'fs';
import { fileURLToPath } from 'url';
import { MODEL_CARD_URL } from './model-meta.js';

const FIELDS = ['modelId', 'version', 'type', 'served', 'mode', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'sha256', 'trainedAt', 'mlflowRunId'];
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' ? v : undefined);
const numbers = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' || v === null)) : null);

/** Metric objects keep their structure: scalars and nested objects (depth <= 4), nothing silently dropped; a deeper or non-JSON value is an error (card unavailable). */
function deep(v, depth = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 200);
  if (depth >= 4 || typeof v !== 'object') throw new Error('unsupported metric value');
  if (Array.isArray(v)) return v.map(x => deep(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [String(k).slice(0, 40), deep(x, depth + 1)]));
}
const deepMap = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([t, m]) => [String(t).slice(0, 40), deep(m)])) : null);

const MODES = new Set(['shadow', 'flag', 'escalate', 'block', 'draft', 'retired']);
const statusOf = (mode, forced) => (forced ? 'SHADOW (forced) (TS-ATO-MODEL)' : `${(MODES.has(mode) ? mode : 'unknown').toUpperCase()} (TS-ATO-MODEL)`);
// Limitations are shown to reviewers exactly as the trainer wrote them: no count cap, no per-item cut (a cut caveat reads as a stronger claim).

/** `policyMode` is the live TS-ATO-MODEL mode (the cards route reads it from the registry); the default is shadow, the mode it is registered in. */
export function atoModelCards({ url = MODEL_CARD_URL, policyMode = 'shadow', forcedShadow = false } = {}) {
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
  let perType, leaveOne, bandRule;
  // final fix minor 6: bandRule (greyFrom floored from the picked value) keeps its structure like the metric objects
  try { perType = deepMap(c.testPerAttackType); leaveOne = deepMap(c.leaveOneTypeOut); bandRule = deepMap(c.bandRule); } catch { return { cards: [], unavailable: [{ kind: 'ato_model', reason: 'model card unreadable' }] }; }
  return {
    cards: [{
      kind: 'ato_model', modelId: details.modelId ?? 'ato-risk-v1', name: 'ato-risk-v1 (account-takeover risk)', type: details.type ?? null, version: details.version ?? null, status: statusOf(policyMode, forcedShadow),
      purpose: scalar(c.purpose) ?? null, data: { trainingData: 'seeded simulator replays', trainCount: details.trainCount ?? null, valCount: details.valCount ?? null, testCount: details.testCount ?? null },
      metrics: { test: numbers(c.testMetrics), perAttackType: perType, leaveOneTypeOut: leaveOne, bands: numbers(c.bands), bandRule }, promotion: null, artifacts: { modelCard: true },
      details, limitations: Array.isArray(c.limitations) ? c.limitations.map(x => String(x)) : [],
      // final fix minor 6: the trainer's notes (e.g. the highFrom mass point) are caveats too: shown in full, never cut
      notes: Array.isArray(c.notes) ? c.notes.map(x => String(x)) : [], missing: details.mlflowRunId ? [] : ['mlflow run']
    }],
    unavailable: []
  };
}
