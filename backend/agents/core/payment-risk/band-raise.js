// backend/agents/core/payment-risk/band-raise.js
/** Raise-only band adjustments (plan P4 rulings 8, 15). Pure, domain-neutral. The model blend raises at most to MODEL_MAX_BAND
 *  ('high': the deterministic score alone owns 'critical') and only in an enforcing mode; otherwise it reports a would-raise
 *  code. The campaign boost (applyBoost) raises at most to grey. Nothing here ever lowers a band. */
import { BANDS, BAND_RANK, maxBand } from './bands.js';
import { bandFor } from './scorer.js';
import { INFRA_KINDS, INFRA_KEY_RE } from './hashing.js';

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

/** A hit code the boost accepts: 'counter:<seed>' or 'graph:<kind>' (lower-case codes only; anything else is ignored). */
const HIT_RE = /^(counter|graph):([a-z_]{1,32})$/;
const BOOST_CAP = 'grey';
/** The parsed hit, or null: a graph hit names a keyed kind of the checkout found in an ACTIVE campaign: an infrastructure kind
 *  or 'account' (the checkout's account is a campaign member; ruling 15, final review I1); a counter hit names a seed id that
 *  is not shaped like a keyed infrastructure value (codes only, never a key). */
export function parseBoostHit(h) {
  const m = typeof h === 'string' ? HIT_RE.exec(h) : null;
  if (!m) return null;
  if (m[1] === 'graph') return INFRA_KINDS.includes(m[2]) ? { source: 'graph', code: m[2] } : null;
  return INFRA_KEY_RE.test(m[2]) ? null : { source: 'counter', code: m[2] };
}
export const isBoostHit = (h) => parseBoostHit(h) !== null;

/** Plan P4 ruling 15: hot counter seeds add `counterPoints` to the deterministic score (re-banded with the scoring bands);
 *  membership of an ACTIVE campaign lifts to at least `graphMinBand`. Both are capped at `capBand`, which must be grey (other
 *  parameters are refused: nothing is boosted) and raise only; the result never reaches high. Codes: campaign_boost,
 *  campaign_counter_<seed>, campaign_graph_<kind>. Without valid boost parameters nothing is boosted (A7). */
export function applyBoost({ band, reasons = [] }, { hits = [], score = null, bands = null, boost = null } = {}) {
  const base = { band, reasons: [...reasons], boosted: false };
  if (!Array.isArray(hits) || !hits.length || !BANDS.includes(band) || !boost) return base;
  // Parameters outside the ruling (a cap other than grey, a graph floor above it) are refused, never clamped.
  if (!Number.isInteger(boost.counterPoints) || boost.counterPoints < 1 || boost.capBand !== BOOST_CAP || !BANDS.includes(boost.graphMinBand) || BAND_RANK[boost.graphMinBand] > BAND_RANK[BOOST_CAP]) return base;
  const cap = BOOST_CAP;
  const parsed = hits.map(parseBoostHit).filter(Boolean);
  const counter = [...new Set(parsed.filter(m => m.source === 'counter').map(m => m.code))];
  const graph = [...new Set(parsed.filter(m => m.source === 'graph').map(m => m.code))];
  let target = 'low';
  if (counter.length && Number.isFinite(score) && bands) target = maxBand(target, minBand(bandFor(Math.min(100, score + boost.counterPoints), bands), cap));
  if (graph.length) target = maxBand(target, minBand(boost.graphMinBand, cap));
  if (BAND_RANK[target] <= BAND_RANK[band]) return base;
  return { band: maxBand(band, target), reasons: [...base.reasons, 'campaign_boost', ...counter.map(s => `campaign_counter_${s}`), ...graph.map(k => `campaign_graph_${k}`)], boosted: true };
}
