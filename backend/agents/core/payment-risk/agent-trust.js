// backend/agents/core/payment-risk/agent-trust.js — the trust result of an automated purchaser as a separate, raise-only overlay
// on a finished score (plan K2 rulings 4, 5). It never touches features.json, the model's input vector or a checkout without a
// request reference. By itself it reaches at most `high`: only the Payments score may be critical, so neither the stored value
// nor the band crosses that line because of the overlay. A trust result can carry two behaviour numbers (plan K3 ruling S2): then
// the v2 features and v1 weights apply, whose extra points are few and never lift a checkout out of low; without them everything,
// versions included, is as in K2.
import { readFileSync } from 'fs';
import { bandFor } from './scorer.js';
import { maxBand } from './bands.js';
import { minBand } from './band-raise.js';

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
export const AGENT_FEATURES = Object.freeze(load('./features-agent-v1.json'));
export const AGENT_WEIGHTS = Object.freeze(load('./weights/agent-weights-v0.json'));
export const AGENT_FEATURES_V2 = Object.freeze(load('./features-agent-v2.json'));
export const AGENT_WEIGHTS_V1 = Object.freeze(load('./weights/agent-weights-v1.json'));
/** Optional field of the trust result -> its feature; the value is raw value and signal. */
const BEHAVIOUR = Object.freeze({ behaviourRisk: 'kya_behaviour_risk', operatorReputation: 'kya_operator_reputation' });
export const AGENT_REQUEST_REF_RE = /^[A-Z]{3}-[A-P]{16}$/;
export const AGENT_MAX_BAND = 'high';
const RESULT = Object.freeze({ verified: 0, unverified: 0.5, invalid: 1 });
const STANDING = Object.freeze({ active: 0, restricted: 0.5, not_active: 1, unknown: null });
const MANDATE_CHECKS = Object.freeze(['in_scope', 'out_of_scope', 'not_checked']);
const LOW_HEADROOM = 0.1;
const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;
const VERSION_RE = /^[a-z][a-z0-9.-]{0,39}$/;
const isShare = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
/** The behaviour numbers of a trust result that are well formed. */
const behaviourOf = (t) => Object.fromEntries(Object.keys(BEHAVIOUR).filter(k => isShare(t[k])).map(k => [k, t[k]]));
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

/** What is scored when the trust result cannot be read. */
export const UNAVAILABLE_TRUST = Object.freeze({ version: null, result: 'unverified', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: Object.freeze(['agent_trust_unavailable']) });

/** The payload reduced to its known fields, or null when any of them is not well formed; a malformed behaviour number is only
 *  left out. */
export function normalizeAgentTrust(t) {
  if (!t || typeof t !== 'object' || !Object.hasOwn(RESULT, t.result) || !Object.hasOwn(STANDING, t.operatorStanding)) return null;
  if (!MANDATE_CHECKS.includes(t.mandateCheck) || ![0, 1, 2, 3].includes(t.hijackLevel)) return null;
  if (t.headroom !== null && !isShare(t.headroom)) return null;
  if (!Array.isArray(t.codes) || !Array.from(t.codes).every(c => typeof c === 'string' && CODE_RE.test(c))) return null;   // Array.from: a hole counts as undefined
  return { version: typeof t.version === 'string' && VERSION_RE.test(t.version) ? t.version : null, result: t.result, mandateCheck: t.mandateCheck, headroom: t.headroom, operatorStanding: t.operatorStanding, hijackLevel: t.hijackLevel, codes: t.codes.slice(0, 20), ...behaviourOf(t) };
}

/** Raw values and 0-1 signals of a normalized trust result; null = unknown, adds nothing. */
export const agentFeatures = (t) => ({
  raw: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom, kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel },
  signal: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom === null ? null : Math.max(0, (LOW_HEADROOM - t.headroom) / LOW_HEADROOM), kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel / 3 }
});

/** The factors of `weights` that have a signal, and the sum of their points. */
function pointsOf(weights, { raw, signal }) {
  const factors = [];
  let sum = 0;
  for (const [id, w] of Object.entries(weights)) {
    if (!(w > 0) || !Number.isFinite(signal[id]) || !(signal[id] > 0)) continue;
    const points = w * signal[id];
    sum += points;
    factors.push({ feature: id, family: 'kya', raw: raw[id], signal: round(signal[id], 4), weight: w, points: round(points, 2) });
  }
  return { factors, sum };
}
/** `value` plus whole points, at most `top`, never less than `value`. */
const raiseTo = (value, sum, top) => Math.max(value, Math.min(top, value + Math.floor(sum + 0.5)));

/** The score with the overlay's points, floors and factors (behind the Payments ones) and the block `agentTrust`: the trust
 *  result, the versions used, and the value and band before the overlay. `trust` is normalized. Nothing is mutated. */
export function applyAgentOverlay(score, trust, weights = Object.keys(behaviourOf(trust)).length ? AGENT_WEIGHTS_V1 : AGENT_WEIGHTS) {
  const { raw, signal } = agentFeatures(trust);
  const { factors, sum } = pointsOf(weights.weights, { raw, signal });
  const top = score.bands.criticalFrom - 1;
  let value = raiseTo(score.value, sum, top);
  const hits = weights.floors.filter(f => Number.isFinite(raw[f.feature]) && raw[f.feature] >= f.rawGte);
  const bandOf = (v) => maxBand(score.band, minBand(hits.reduce((b, f) => maxBand(b, f.band), bandFor(v, score.bands)), AGENT_MAX_BAND));
  if (weights.behaviour) {   // after everything else: a checkout that is low without these points stays low
    const numbers = Object.fromEntries(Object.entries(behaviourOf(trust)).map(([k, v]) => [BEHAVIOUR[k], v]));
    const extra = pointsOf(weights.behaviour.weights, { raw: numbers, signal: numbers });
    factors.push(...extra.factors);
    value = raiseTo(value, Math.min(weights.behaviour.maxPoints, extra.sum), bandOf(value) === 'low' ? score.bands.greyFrom - 1 : top);
  }
  return {
    ...score, value, band: bandOf(value),
    floors: [...score.floors, ...new Set(hits.map(f => `floor:${f.feature}:${f.band}`))], factors: [...score.factors, ...factors],
    agentTrust: { ...trust, featuresVersion: weights.featuresVersion, weightsVersion: weights.version, baseValue: score.value, baseBand: score.band }
  };
}
