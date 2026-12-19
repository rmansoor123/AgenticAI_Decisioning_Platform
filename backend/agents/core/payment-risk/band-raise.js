// backend/agents/core/payment-risk/band-raise.js
/** Raise-only band adjustments (plan P4 rulings 8, 15). Pure, domain-neutral. The model blend raises at most to MODEL_MAX_BAND
 *  ('high': the deterministic score alone owns 'critical') and only in an enforcing mode; otherwise it reports a would-raise
 *  code. Nothing here ever lowers a band. (Task 9 adds the campaign boost, capped at grey.) */
import { BANDS, BAND_RANK, maxBand } from './bands.js';

export const MODEL_MAX_BAND = 'high';
export const BLENDING_MODES = Object.freeze(['flag', 'escalate', 'block']);
export const minBand = (a, b) => (BAND_RANK[a] <= BAND_RANK[b] ? a : b);

export function applyModel({ band, reasons = [] }, { model, mode }) {
  const base = { band, reasons: [...reasons], wouldRaise: false, raised: false };
  if (!model || model.status !== 'ok' || !BANDS.includes(model.band) || !BANDS.includes(band)) return base;
  const target = minBand(model.band, MODEL_MAX_BAND);
  if (BAND_RANK[target] <= BAND_RANK[band]) return base;
  if (BLENDING_MODES.includes(mode)) return { band: maxBand(band, target), reasons: [...base.reasons, 'model_raise'], wouldRaise: true, raised: true };
  return { band, reasons: [...base.reasons, 'model_would_raise'], wouldRaise: true, raised: false };
}
