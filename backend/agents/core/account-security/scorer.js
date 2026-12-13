// backend/agents/core/account-security/scorer.js
/** Versioned weighted sum over feature signals (0-100) and banding. Bands follow the agent thresholds: grey from
 *  AUTO_APPROVE_MAX_RISK + 1, high from AUTO_REJECT_MIN_RISK, with the agent's 31/66 fallbacks; any critical factor
 *  is high. ATO-1 records the band only; nothing acts on it. */
import { FEATURE_DEFS, FEATURES_VERSION, ROUNDING, WEIGHTS_COMPATIBLE_FEATURES } from './features.js';

export const DEFAULT_BANDS = Object.freeze({ greyFrom: 31, highFrom: 66 });
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
// declared rounding (features.json `rounding`): half up, for non-negative values
if (ROUNDING !== 'half_up') throw new Error(`unsupported rounding: ${ROUNDING}`);
const roundHalfUp = (x) => Math.floor(x + 0.5);
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function bandsFromThresholds(t) {
  const lowMax = num(t?.AUTO_APPROVE_MAX_RISK);
  const high = num(t?.AUTO_REJECT_MIN_RISK);
  const greyFrom = lowMax === null ? DEFAULT_BANDS.greyFrom : lowMax + 1;
  const highFrom = high === null ? DEFAULT_BANDS.highFrom : high;
  return greyFrom < highFrom ? { greyFrom, highFrom } : { ...DEFAULT_BANDS };
}

export function bandFor(score, critical, bands) {
  if (critical || score >= bands.highFrom) return 'high';
  return score >= bands.greyFrom ? 'grey' : 'low';
}

export function validateWeights(weights, defs = FEATURE_DEFS) {
  const ids = new Set(defs.map(d => d.id));
  if (!weights || typeof weights.version !== 'string' || !weights.version) throw new Error('weights need a version');
  if (!WEIGHTS_COMPATIBLE_FEATURES.includes(weights.featuresVersion)) throw new Error(`weights featuresVersion ${weights.featuresVersion} does not match ${FEATURES_VERSION} (compatible: ${WEIGHTS_COMPATIBLE_FEATURES.join(', ')})`);
  for (const [id, w] of Object.entries(weights.weights || {})) {
    if (!ids.has(id)) throw new Error(`weights name an unknown feature: ${id}`);
    if (!(typeof w === 'number' && Number.isFinite(w) && w >= 0)) throw new Error(`invalid weight for ${id}`);
  }
  for (const d of defs) if (!Object.hasOwn(weights.weights || {}, d.id)) throw new Error(`missing weight for ${d.id}`);
  for (const c of weights.critical || []) {
    if (!ids.has(c?.feature) || !('rawGte' in c || 'rawEq' in c)) throw new Error(`invalid critical factor: ${JSON.stringify(c)}`);
  }
  return weights;
}

const isCritical = (c, r) => r !== null && r !== undefined && ('rawGte' in c ? Number(r) >= c.rawGte : r === c.rawEq);

export function scoreFeatures({ raw, signal }, weights, bands = DEFAULT_BANDS) {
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
  const critical = (weights.critical || []).filter(c => isCritical(c, raw[c.feature])).map(c => c.feature);
  const value = Math.min(100, roundHalfUp(sum));
  return { value, band: bandFor(value, critical.length > 0, bands), critical, factors: factors.slice(0, 8) };
}
