// backend/agents/core/payment-risk/scorer.js
/** Versioned weighted sum over feature signals (0-100), bands from the weights file (low/grey/high/critical) and
 *  raise-only floors (ruling 10). P1 records the band; nothing acts on it. */
import { FEATURE_DEFS, FEATURES_VERSION, ROUNDING } from './features.js';
import { BANDS, maxBand } from './bands.js';

if (ROUNDING !== 'half_up') throw new Error(`unsupported rounding: ${ROUNDING}`);
const roundHalfUp = (x) => Math.floor(x + 0.5);
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const FLOOR_BANDS = Object.freeze(BANDS.slice(1));

export function validateWeights(w, defs = FEATURE_DEFS) {
  const ids = new Set(defs.map(d => d.id));
  if (!w || typeof w.version !== 'string' || !w.version) throw new Error('weights need a version');
  if (w.featuresVersion !== FEATURES_VERSION) throw new Error(`weights featuresVersion ${w.featuresVersion} does not match ${FEATURES_VERSION}`);
  for (const [id, x] of Object.entries(w.weights || {})) {
    if (!ids.has(id)) throw new Error(`weights name an unknown feature: ${id}`);
    if (!(typeof x === 'number' && Number.isFinite(x) && x >= 0)) throw new Error(`invalid weight for ${id}`);
  }
  for (const d of defs) if (!Object.hasOwn(w.weights || {}, d.id)) throw new Error(`missing weight for ${d.id}`);
  const b = w.bands || {};
  if (!(isInt(b.greyFrom, 1, 100) && isInt(b.highFrom, 1, 100) && isInt(b.criticalFrom, 1, 100) && b.greyFrom < b.highFrom && b.highFrom < b.criticalFrom)) throw new Error('bands must be integers 1-100 with greyFrom < highFrom < criticalFrom');
  for (const f of w.floors || []) {
    if (!ids.has(f?.feature) || !(typeof f.rawGte === 'number' && Number.isFinite(f.rawGte)) || !FLOOR_BANDS.includes(f.band)) throw new Error(`invalid floor: ${JSON.stringify(f)}`);
  }
  return w;
}

export function bandFor(value, bands) {
  if (value >= bands.criticalFrom) return 'critical';
  if (value >= bands.highFrom) return 'high';
  return value >= bands.greyFrom ? 'grey' : 'low';
}

/**
 * The scoring core, pure and side-effect free (also imported by calibration, Task 10, so calibration and live scoring
 * can never drift apart): weighted sum of `weights.weights[id] x signal[id]` over finite signals with a positive weight,
 * rounded half up (Math.floor(x + 0.5)) and capped at 100; the band from `weights.bands`, then raised (never lowered)
 * by every floor whose raw value is a finite number >= `rawGte`; the top 8 contributing factors by points (ties by
 * feature id). Neither argument is mutated.
 * @param {{ raw: Record<string, number|string|null>, signal: Record<string, number|null> }} features
 * @param {{ weights: Record<string, number>, bands: { greyFrom: number, highFrom: number, criticalFrom: number }, floors?: Array<{ feature: string, rawGte: number, band: string }> }} weights  a validated weights file
 * @returns {{ value: number, band: 'low'|'grey'|'high'|'critical', floors: string[], factors: Array<{ feature: string, raw: *, signal: number, weight: number, points: number }> }}
 */
export function valueAndBand({ raw, signal }, weights) {
  let sum = 0;
  const factors = [];
  for (const [id, w] of Object.entries(weights.weights)) {
    const s = signal[id];
    if (typeof s !== 'number' || !Number.isFinite(s) || !(w > 0)) continue;
    const points = w * s;
    sum += points;
    if (points > 0) factors.push({ feature: id, raw: typeof raw[id] === 'number' ? round(raw[id], 2) : raw[id], signal: round(s, 4), weight: w, points: round(points, 2) });
  }
  factors.sort((a, b) => b.points - a.points || a.feature.localeCompare(b.feature));
  const value = Math.min(100, roundHalfUp(sum));
  const hits = (weights.floors || []).filter(f => typeof raw[f.feature] === 'number' && Number.isFinite(raw[f.feature]) && raw[f.feature] >= f.rawGte);
  const band = hits.reduce((b, f) => maxBand(b, f.band), bandFor(value, weights.bands));
  return { value, band, floors: [...new Set(hits.map(f => `floor:${f.feature}:${f.band}`))], factors: factors.slice(0, 8) };
}

export function scoreFeatures(features, weights) {
  return valueAndBand(features, weights);
}
