// backend/services/ato/model/model-meta.js
/** ato-risk-v1 metadata written by the trainer (plan ATO-4 rulings 2, 5, 12): feature order, missing value, tensor names,
 *  bands and drift reference. Validated against THIS features.json at load: a model trained on another feature version
 *  is refused (the scorer then stays off; the deterministic path is unchanged). */
import { readFileSync } from 'fs';
import { FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING } from '../../../agents/core/account-security/model-vector.js';
import { FEATURE_BINS } from '../../../agents/core/account-security/drift.js';
import { deepFreeze } from '../constants.js';

export const MODEL_META_URL = new URL('../../../ml-training/model-repository/ato-risk-v1/meta.json', import.meta.url);
export const MODEL_CARD_URL = new URL('../../../ml-training/model-repository/ato-risk-v1/model_card.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid model meta: ${why}`), { code: `model_meta_invalid:${why}` });
const isShares = (a, n) => Array.isArray(a) && a.length === n && a.every(x => typeof x === 'number' && x >= 0) && Math.abs(a.reduce((s, x) => s + x, 0) - 1) < 1e-6;

export function validateModelMeta(m) {
  if (!m || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(String(m.modelName)) || typeof m.version !== 'string') throw bad('name');
  if (m.featuresVersion !== FEATURES_VERSION) throw bad('features_version');
  if (JSON.stringify(m.featureIds) !== JSON.stringify(MODEL_FEATURE_IDS)) throw bad('feature_ids');
  if (m.missing !== MODEL_MISSING) throw bad('missing');
  if (m.input?.name !== 'features' || m.input?.datatype !== 'FP32' || m.input?.dims?.[1] !== MODEL_FEATURE_IDS.length) throw bad('input');
  if (typeof m.output?.name !== 'string' || ![0, 1].includes(m.output?.positiveIndex)) throw bad('output');
  const b = m.bands;
  if (!b || !Number.isInteger(b.greyFrom) || !Number.isInteger(b.highFrom) || b.greyFrom < 1 || b.highFrom > 101 || b.greyFrom > b.highFrom) throw bad('bands');
  if (!m.reference?.features || MODEL_FEATURE_IDS.some(id => !isShares(m.reference.features[id]?.expected, FEATURE_BINS.length)) || !isShares(m.reference?.score?.expected, 10)) throw bad('reference');
  if (!/^[0-9a-f]{64}$/.test(String(m.sha256))) throw bad('sha256');
  return m;
}

export function loadModelMeta(url = MODEL_META_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('model meta is not readable JSON', { cause: err }), { code: 'model_meta_parse' }); }
  return deepFreeze(validateModelMeta(parsed));
}
