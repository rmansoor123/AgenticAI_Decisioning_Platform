// backend/services/ato/model/blend.js
/** TS-ATO-MODEL blend (spec §6-§7; plan ATO-4 ruling 11). Raise-only like the agent verdict (decide.js): the model can never
 *  lower a band. Shadow (and draft / retired, and every forced-shadow fallback of the executor) records only. */
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';

export const BLENDING_MODES = new Set(['flag', 'escalate', 'block']);

export function applyModel({ band, reasons }, model, { mode = 'shadow' } = {}) {
  if (!model) return { band, reasons, model: null };
  const rec = { version: model.version ?? null, value: model.value ?? null, band: model.band ?? null, status: model.status ?? null, mode };
  const usable = model.status === 'ok' && Object.hasOwn(BAND_RANK, model.band);
  if (!usable || BAND_RANK[model.band] <= BAND_RANK[band]) return { band, reasons, model: { ...rec, wouldRaise: false } };
  if (BLENDING_MODES.has(mode)) return { band: model.band, reasons: [...reasons, 'model_raise'], model: { ...rec, wouldRaise: true } };
  return { band, reasons: [...reasons, 'model_would_raise'], model: { ...rec, wouldRaise: true } };
}
