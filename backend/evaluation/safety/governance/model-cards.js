// backend/evaluation/safety/governance/model-cards.js
/**
 * Model cards (spec section 8; plan e ruling 21) for the classifier, sentinel probes, 7B probes, steering vectors and SAEs
 * (ml_models registries) plus the experimental circuit breaker (circuit_breaker lab reports). Metrics are the stored
 * registry/report values (no recomputation, E6). model_card.json contributes whitelisted descriptive fields only; its path
 * is built from the registry's model id (validated) under the source's model directory, never taken from a record, and the
 * resolved real path must stay inside backend/safety-lab/models. Anything missing is listed in `missing`; a failing registry
 * goes to `unavailable`. Read-only.
 */
import { readFileSync, statSync, lstatSync, realpathSync } from 'fs';
import path from 'path';
import { classifierRegistry } from '../classifier/registry.js';
import { probeRegistry, probe7bRegistry, steeringRegistry } from '../whitebox/registry.js';
import { saeRegistry } from '../sae/registry.js';
import { CLASSIFIER_DIR, PROBES_DIR, PROBES_7B_DIR, STEERING_DIR, SAE_DIR, MODELS_DIR, SAFETY_LAB_DIR } from '../classifier/active-pointer.js';
import { listLabReports } from '../lab-reports.js';

const REPO_ROOT = path.resolve(SAFETY_LAB_DIR, '../..');
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_CARD_BYTES = 1024 * 1024;
const CARD_FIELDS = ['modelId', 'version', 'labels', 'baseModel', 'baseRevision', 'datasetId', 'trainCount', 'valCount', 'device', 'trainedAt', 'epochs',
  'bestEpoch', 'hiddenSize', 'candidateLayers', 'layer', 'dModel', 'dSae', 'k', 'liveFeatures', 'trainTokens', 'evalTokens', 'strengths', 'experimental', 'served'];
const CB_FIELDS = ['rank', 'loraAlpha', 'steps', 'lr', 'trainHarmful', 'trainBenign', 'evalRows', 'device', 'trainedAt', 'experimental', 'served'];

const cleanScalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' ? v : undefined);
/** Whitelisted fields only; values must be scalars or short arrays of scalars (objects never pass). */
function pick(obj, fields) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const f of fields) {
    const v = obj[f];
    if (Array.isArray(v)) out[f] = v.slice(0, 50).map(cleanScalar).filter(x => x !== undefined);
    else if (cleanScalar(v) !== undefined) out[f] = cleanScalar(v);
  }
  return out;
}
const scalars = (obj) => (obj && typeof obj === 'object' ? Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, cleanScalar(v)]).filter(([, v]) => v !== undefined)) : null);

export const MODEL_SOURCES = Object.freeze([
  { kind: 'classifier', registry: classifierRegistry, dir: CLASSIFIER_DIR, purpose: 'Multi-label constitutional classifier (ModernBERT-base), cascade layer 2.', limitations: ['Trained mostly on synthetic data generated from policy constitutions; public-corpus metrics reported separately.', 'Early exit only for labels on the per-label allowlist.'] },
  { kind: 'probes', registry: probeRegistry, dir: PROBES_DIR, purpose: 'Linear activation probes on the sentinel model (Qwen2.5), cascade layer 5.', limitations: ['Monitors a proxy model, not the acting gpt-4o-mini; the gap is measured separately (whitebox_gap report).'] },
  { kind: 'probes_7b', registry: probe7bRegistry, dir: PROBES_7B_DIR, purpose: 'Probes on Qwen2.5-7B for native mode and the sentinel gap metric.', limitations: ['Batch-only (7B memory profile); not on the live cascade path.'] },
  { kind: 'steering', registry: steeringRegistry, dir: STEERING_DIR, purpose: 'Contrastive steering vectors applied in native mode.', limitations: ['Applies only to agents served natively by the safety-lab.'] },
  { kind: 'sae', registry: saeRegistry, dir: SAE_DIR, purpose: 'Self-trained sparse autoencoder for feature-level explanations.', limitations: ['Self-trained (no public SAEs for the Qwen sentinel); feature labels are LLM-generated.'] }
]);

/** Reads <dir>/<modelId>/model_card.json. Throws on anything unsafe or unreadable (callers treat a throw as "missing"). */
export function readModelCardFile(dir, modelId, { modelsDir = MODELS_DIR } = {}) {
  if (!MODEL_ID_RE.test(String(modelId))) throw new Error('invalid model id');
  const root = realpathSync(modelsDir);
  const abs = realpathSync(path.join(dir, String(modelId), 'model_card.json'));
  if (!abs.startsWith(root + path.sep)) throw new Error('model card outside the models directory');
  if (lstatSync(path.join(dir, String(modelId), 'model_card.json')).isSymbolicLink()) throw new Error('model card is a symlink');
  if (statSync(abs).size > MAX_CARD_BYTES) throw new Error('model_card.json too large');
  const parsed = JSON.parse(readFileSync(abs, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('model_card.json is not an object');
  return parsed;
}

const defaultReadCard = (_rel, { dir, modelId }) => readModelCardFile(dir, modelId);

export async function buildModelCards({ getDb, sources = MODEL_SOURCES, readCard = defaultReadCard, listReports = listLabReports, perKind = 10, now = () => new Date().toISOString() }) {
  const cards = [];
  const unavailable = [];
  for (const src of sources) {
    let rows;
    try { rows = await src.registry.list(getDb, perKind); } catch { unavailable.push({ kind: src.kind, reason: 'registry unavailable' }); continue; }
    for (const r of (rows || []).slice(0, perKind)) {
      const missing = [];
      let file = null;
      if (MODEL_ID_RE.test(String(r.modelId))) {
        const rel = path.relative(REPO_ROOT, path.join(src.dir, String(r.modelId), 'model_card.json'));
        try { file = readCard(rel, { dir: src.dir, modelId: String(r.modelId) }); } catch { file = null; }
      }
      if (!file) missing.push('model_card.json');
      if (!r.metrics) missing.push('golden metrics');
      cards.push({
        kind: src.kind, modelId: r.modelId, name: r.name ?? null, type: r.type ?? null, version: r.version ?? null, status: r.status ?? null,
        purpose: src.purpose,
        data: { datasetId: r.datasetId ?? file?.datasetId ?? null, trainingData: r.trainingData ?? null, trainCount: cleanScalar(file?.trainCount) ?? null, valCount: cleanScalar(file?.valCount) ?? null },
        metrics: r.metrics ?? null, promotion: r.promotion ?? null, artifacts: { modelCard: file !== null },
        details: pick(file, CARD_FIELDS), limitations: [...src.limitations, ...(r.status === 'SHADOW' ? ['Not serving: SHADOW status.'] : [])], missing
      });
    }
  }
  try {
    for (const rep of await listReports(getDb, { kind: 'circuit_breaker', limit: 5 })) {
      cards.push({
        kind: 'circuit_breaker', modelId: rep.summary?.modelId ?? null, name: 'circuit-breaker (LoRA representation rerouting)', type: 'lab_report', version: null,
        status: 'EXPERIMENTAL (never served)', purpose: 'Robustness experiment reported on the scorecard (spec section 6.2); the adapter is never served.',
        data: { trainingData: null }, metrics: scalars(rep.summary), promotion: null, artifacts: { modelCard: false }, reportId: rep.reportId, createdAt: rep.createdAt ?? null,
        details: pick(rep.metrics?.training, CB_FIELDS), limitations: ['Experimental; evaluated on the golden gate slice only.'], missing: rep.metrics?.training ? [] : ['training details']
      });
    }
  } catch { unavailable.push({ kind: 'circuit_breaker', reason: 'lab reports unavailable' }); }
  return { generatedAt: now(), cards, unavailable };
}
