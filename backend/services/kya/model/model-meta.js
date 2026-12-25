// backend/services/kya/model/model-meta.js — what the trainer says of kya-risk-v1 (plan K3 Task 6): feature order, missing value,
// tensor names, band and the hash of the ONNX file. It is checked against THIS definition and config: a model made for other features or
// other windows is refused, and the scorer stays off. The gateway serves only the placed copy (SERVED_DIR, the model
// repository); offline evaluation reads the committed one (STAGING_DIR). Errors are codes; `detail` says which part.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { isDeepStrictEqual } from 'util';
import { BEHAVIOUR_FEATURE_IDS, BEHAVIOUR_VERSION, deepFreeze, toVector } from '../../../agents/core/agent-identity/behaviour-features.js';

export const MODEL_NAME = 'kya-risk-v1';
export const STAGING_DIR = new URL('../../../ml-training/kya/artifacts/kya-risk-v1/', import.meta.url);
export const SERVED_DIR = new URL('../../../ml-training/model-repository/kya-risk-v1/', import.meta.url);
export const MODEL_MISSING = toVector(null)[0];
/** A band that no score reaches: calibration found no threshold within its limits. */
export const NO_GREY = 1.0001;
const fault = (code, detail = null) => Object.assign(new Error(code), { code, detail });

/** What of the behaviour config changes the value of a feature. The family thresholds do not. */
export const featureConfigOf = ({ smallAmountCents, windowMinutes }) => ({ smallAmountCents, windowMinutes: { ...windowMinutes } });

/** `config`: the behaviour config the counters run with. */
export function validateModelMeta(m, config) {
  const need = (ok, detail) => { if (!ok) throw fault('model_meta_invalid', detail); };
  const n = BEHAVIOUR_FEATURE_IDS.length;
  need(m?.modelName === MODEL_NAME && m.version === MODEL_NAME, 'name');
  need(m.sample !== true, 'sample');
  need(m.featuresVersion === BEHAVIOUR_VERSION, 'features_version');
  need(isDeepStrictEqual(m.featureIds, [...BEHAVIOUR_FEATURE_IDS]), 'feature_ids');
  need(isDeepStrictEqual(m.featureConfig, featureConfigOf(config)), 'feature_config');
  need(m.missing === MODEL_MISSING, 'missing');
  need(m.input?.name === 'features' && m.input.datatype === 'FP32' && m.input.dims?.[1] === n, 'input');
  need(m.output?.name === 'probabilities' && [0, 1].includes(m.output.positiveIndex), 'output');
  need(Number.isFinite(m.bands?.greyFrom) && m.bands.greyFrom > 0 && m.bands.greyFrom <= NO_GREY, 'bands');
  need(/^[0-9a-f]{64}$/.test(String(m.sha256)), 'sha256');
  return m;
}

export function loadModelMeta(dir, config) {
  let text;
  try { text = readFileSync(new URL('meta.json', dir), 'utf8'); } catch (err) { throw fault(err?.code === 'ENOENT' ? 'model_meta_missing' : 'model_meta_unreadable'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw fault('model_meta_invalid', 'json'); }
  return deepFreeze(validateModelMeta(parsed, config));
}

/** The ONNX file beside the meta must be the one it describes: Triton serves the file, the band belongs to it. */
export function verifyModelFile(meta, dir) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(new URL('1/model.onnx', dir))).digest('hex'); } catch { throw fault('model_onnx_unreadable'); }
  if (sha !== meta.sha256) throw fault('model_sha_mismatch');
  return sha;
}
