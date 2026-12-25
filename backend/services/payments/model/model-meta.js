// backend/services/payments/model/model-meta.js
/** pay-risk-v1 metadata written by the trainer (plan P4 rulings 2, 7, 10): feature order, missing value, tensor names, bands
 *  and the drift reference. Validated against THIS features.json at load: a model trained on another feature version is
 *  refused (the scorer stays off; the deterministic path is unchanged). Node serves only the placed copy (SERVED_DIR, the
 *  Triton model repository); offline evaluation scores the committed staging copy (STAGING_DIR). Errors carry codes only. */
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION } from '../../../agents/core/payment-risk/model-vector.js';
import { FEATURE_BINS } from '../../../agents/core/account-security/drift.js';

export const MODEL_NAME = 'pay-risk-v1';
export const STAGING_DIR = new URL('../../../ml-training/payments/artifacts/pay-risk-v1/', import.meta.url);
export const SERVED_DIR = new URL('../../../ml-training/model-repository/pay-risk-v1/', import.meta.url);
const bad = (why) => Object.assign(new Error(`model_meta_invalid:${why}`), { code: `model_meta_invalid:${why}` });
const coded = (code) => Object.assign(new Error(code), { code });
const isShares = (a, n) => Array.isArray(a) && a.length === n && a.every(x => typeof x === 'number' && x >= 0) && Math.abs(a.reduce((s, x) => s + x, 0) - 1) < 1e-6;
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };

export function validateModelMeta(m) {
  if (!m || m.modelName !== MODEL_NAME || typeof m.version !== 'string') throw bad('name');
  if (m.featuresVersion !== MODEL_VECTOR_VERSION) throw bad('features_version');
  if (JSON.stringify(m.featureIds) !== JSON.stringify(MODEL_FEATURE_IDS)) throw bad('feature_ids');
  if (m.missing !== MODEL_MISSING) throw bad('missing');
  if (m.input?.name !== 'features' || m.input?.datatype !== 'FP32' || m.input?.dims?.[1] !== MODEL_FEATURE_IDS.length) throw bad('input');
  if (m.output?.name !== 'probabilities' || ![0, 1].includes(m.output?.positiveIndex)) throw bad('output');
  const b = m.bands;
  if (!b || !Number.isInteger(b.greyFrom) || !Number.isInteger(b.highFrom) || b.greyFrom < 1 || b.highFrom > 101 || b.greyFrom > b.highFrom) throw bad('bands');
  if (!m.reference?.features || MODEL_FEATURE_IDS.some(id => !isShares(m.reference.features[id]?.expected, FEATURE_BINS.length)) || !isShares(m.reference?.score?.expected, 10)) throw bad('reference');
  if (!/^[0-9a-f]{64}$/.test(String(m.sha256))) throw bad('sha256');
  return m;
}

export function loadModelMeta(dir = SERVED_DIR) {
  let text;
  try { text = readFileSync(new URL('meta.json', dir), 'utf8'); } catch (err) { throw coded(err?.code === 'ENOENT' ? 'model_meta_missing' : 'model_meta_unreadable'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw coded('model_meta_parse'); }
  return deepFreeze(validateModelMeta(parsed));
}

/** The ONNX file next to the meta must be the one the meta describes (Triton serves the file; Node checks it at boot). */
export function verifyModelFile(meta, dir = SERVED_DIR) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(new URL('1/model.onnx', dir))).digest('hex'); } catch { throw coded('model_onnx_unreadable'); }
  if (sha !== meta.sha256) throw coded('model_sha_mismatch');
  return sha;
}
