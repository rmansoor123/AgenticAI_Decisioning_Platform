// backend/agents/core/payment-risk/agent-trust.js — the trust result of an automated purchaser as a separate, raise-only overlay
// on a finished score (plan K2 rulings 4, 5). It never touches features.json, the model's input vector or a checkout without a
// request reference. By itself it reaches at most `high`: only the Payments score may be critical, so neither the stored value
// nor the band crosses that line because of the overlay.
import { readFileSync } from 'fs';
import { bandFor } from './scorer.js';
import { maxBand } from './bands.js';
import { minBand } from './band-raise.js';

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
export const AGENT_FEATURES = Object.freeze(load('./features-agent-v1.json'));
export const AGENT_WEIGHTS = Object.freeze(load('./weights/agent-weights-v0.json'));
export const AGENT_REQUEST_REF_RE = /^[A-Z]{3}-[A-P]{16}$/;
export const AGENT_MAX_BAND = 'high';
const RESULT = Object.freeze({ verified: 0, unverified: 0.5, invalid: 1 });
const STANDING = Object.freeze({ active: 0, restricted: 0.5, not_active: 1, unknown: null });
const MANDATE_CHECKS = Object.freeze(['in_scope', 'out_of_scope', 'not_checked']);
const LOW_HEADROOM = 0.1;
const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;
const VERSION_RE = /^[a-z][a-z0-9.-]{0,39}$/;
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

/** What is scored when the trust result cannot be read. */
export const UNAVAILABLE_TRUST = Object.freeze({ version: null, result: 'unverified', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: Object.freeze(['agent_trust_unavailable']) });

/** The payload reduced to its known fields, or null when any of them is not well formed. */
export function normalizeAgentTrust(t) {
  if (!t || typeof t !== 'object' || !Object.hasOwn(RESULT, t.result) || !Object.hasOwn(STANDING, t.operatorStanding)) return null;
  if (!MANDATE_CHECKS.includes(t.mandateCheck) || ![0, 1, 2, 3].includes(t.hijackLevel)) return null;
  if (t.headroom !== null && !(Number.isFinite(t.headroom) && t.headroom >= 0 && t.headroom <= 1)) return null;
  if (!Array.isArray(t.codes) || !Array.from(t.codes).every(c => typeof c === 'string' && CODE_RE.test(c))) return null;   // Array.from: a hole counts as undefined
  return { version: typeof t.version === 'string' && VERSION_RE.test(t.version) ? t.version : null, result: t.result, mandateCheck: t.mandateCheck, headroom: t.headroom, operatorStanding: t.operatorStanding, hijackLevel: t.hijackLevel, codes: t.codes.slice(0, 20) };
}

/** Raw values and 0-1 signals of a normalized trust result; null = unknown, adds nothing. */
export const agentFeatures = (t) => ({
  raw: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom, kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel },
  signal: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom === null ? null : Math.max(0, (LOW_HEADROOM - t.headroom) / LOW_HEADROOM), kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel / 3 }
});

/** The score with the overlay's points, floors and factors (behind the Payments ones) and the block `agentTrust`: the trust
 *  result, the versions used, and the value and band before the overlay. `trust` is normalized. Nothing is mutated. */
export function applyAgentOverlay(score, trust, weights = AGENT_WEIGHTS) {
  const { raw, signal } = agentFeatures(trust);
  const factors = [];
  let sum = 0;
  for (const [id, w] of Object.entries(weights.weights)) {
    if (!(w > 0) || !Number.isFinite(signal[id]) || !(signal[id] > 0)) continue;
    const points = w * signal[id];
    sum += points;
    factors.push({ feature: id, family: 'kya', raw: raw[id], signal: round(signal[id], 4), weight: w, points: round(points, 2) });
  }
  const value = Math.max(score.value, Math.min(score.bands.criticalFrom - 1, score.value + Math.floor(sum + 0.5)));
  const hits = weights.floors.filter(f => Number.isFinite(raw[f.feature]) && raw[f.feature] >= f.rawGte);
  const raised = hits.reduce((b, f) => maxBand(b, f.band), bandFor(value, score.bands));
  return {
    ...score, value, band: maxBand(score.band, minBand(raised, AGENT_MAX_BAND)),
    floors: [...score.floors, ...new Set(hits.map(f => `floor:${f.feature}:${f.band}`))], factors: [...score.factors, ...factors],
    agentTrust: { ...trust, featuresVersion: AGENT_FEATURES.version, weightsVersion: weights.version, baseValue: score.value, baseBand: score.band }
  };
}
