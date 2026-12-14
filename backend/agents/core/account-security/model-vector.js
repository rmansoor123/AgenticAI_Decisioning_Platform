// backend/agents/core/account-security/model-vector.js
/** The trained model's input (plan ATO-4 ruling 2): the scorer's signals for every non-reserved feature of features.json,
 *  in file order, with a missing (null / non-finite) signal as -1 (every signal is in [0, 1], so -1 is out of range; a
 *  JSON tensor cannot carry NaN). Defined once here (F5); the Python trainer derives the same list from the same file. */
import { FEATURE_DEFS, FEATURES_VERSION } from './features.js';

export const MODEL_MISSING = -1;
export const MODEL_FEATURE_IDS = Object.freeze(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
export const MODEL_VECTOR_VERSION = FEATURES_VERSION;

export function toModelVector(signal, ids = MODEL_FEATURE_IDS) {
  return ids.map((id) => {
    const v = signal?.[id];
    return typeof v === 'number' && Number.isFinite(v) ? v : MODEL_MISSING;
  });
}
