// backend/services/payments/overview.js — the Payments Overview's open aggregates (ruling 17): counts only; values outside
// the fixed vocabulary are dropped, never echoed. No id, key, hash, country list or amount per checkout.
import { percentiles } from '../../agents/core/account-security/stats.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { ISSUER_DECISIONS, THREE_DS_OUTCOMES, RESALE_CLASSES } from '../../agents/core/payment-risk/vocabulary.js';
import { OUTCOMES, LIABILITY_CARRIERS, HOLD_KINDS } from '../../agents/core/payment-risk/actions.js';
import { CODE_RE } from './constants.js';
import { PAYMENTS_POLICY_IDS } from './policies/payments-pack.js';
import { storedShipKind } from './stores.js';

const zero = (keys) => Object.fromEntries(keys.map(k => [k, 0]));
const isBounds = (b) => b && ['greyFrom', 'highFrom', 'criticalFrom'].every(k => Number.isInteger(b[k]));

export function summarizeScores(scores, { truncated = false } = {}) {
  const bands = zero(BANDS);
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const bounds = new Map();
  const ms = [];
  const agent = { reviewed: 0, raised: 0, skipped: 0 };
  let inputsUnavailable = 0;
  for (const s of scores) {
    if (s.agent?.status === 'done') agent.reviewed++;
    if (s.agent?.raised === true) agent.raised++;
    if (s.agent?.status === 'skipped') agent.skipped++;
    if (Object.hasOwn(bands, s.band)) bands[s.band]++;
    if (Number.isFinite(s.value)) histogram[Math.min(9, Math.max(0, Math.floor(s.value / 10)))].count++;
    if (typeof s.weightsVersion === 'string' && CODE_RE.test(s.weightsVersion)) weightsVersions[s.weightsVersion] = (weightsVersions[s.weightsVersion] || 0) + 1;
    if (s.runId) runs.add(s.runId);
    if (Number.isFinite(s.computedMs)) ms.push(s.computedMs);
    if (Array.isArray(s.inputsUnavailable) && s.inputsUnavailable.length) inputsUnavailable++;
    if (isBounds(s.bands)) { const k = `${s.bands.greyFrom}/${s.bands.highFrom}/${s.bands.criticalFrom}`; bounds.set(k, (bounds.get(k) || 0) + 1); }
  }
  let best = null;
  for (const [k, n] of bounds) if (!best || n > best[1]) best = [k, n];
  const bandBounds = best ? Object.fromEntries(['greyFrom', 'highFrom', 'criticalFrom'].map((k, i) => [k, Number(best[0].split('/')[i])])) : null;
  return { scored: scores.length, bands, histogram, bandBounds, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), inputsUnavailable, agent, truncated };
}

export function summarizeCheckouts(checkouts, { truncated = false } = {}) {
  const issuer = { ...zero(ISSUER_DECISIONS), pending: 0 };
  const threeDS = zero(THREE_DS_OUTCOMES);
  const resaleClass = zero(RESALE_CLASSES);
  const liabilityShift = { shifted: 0, notShifted: 0 };
  let crossBorder = 0;
  let cents = 0;
  for (const c of checkouts) {
    const i = c.issuer;
    if (!i) issuer.pending++;
    else {
      if (Object.hasOwn(issuer, i.decision)) issuer[i.decision]++;
      if (Object.hasOwn(threeDS, i.threeDS)) threeDS[i.threeDS]++;
      if (i.liabilityShift === true) liabilityShift.shifted++; else liabilityShift.notShifted++;
    }
    if (Object.hasOwn(resaleClass, c.resaleClass)) resaleClass[c.resaleClass]++;
    if (storedShipKind(c) === 'cross_border') crossBorder++;
    if (Number.isFinite(c.amount)) cents += Math.round(c.amount * 100);
  }
  return { checkouts: checkouts.length, issuer, threeDS, liabilityShift, resaleClass, crossBorder, amountUsd: cents / 100, truncated };
}

const POLICY_IDS = Object.freeze(Object.values(PAYMENTS_POLICY_IDS));
const BASES = Object.freeze(['deterministic', 'agent_raise']);

/** Overview-only carrier of a checkout whose settled rows disagree (final fix M2); never stored, never a liability code. */
export const MIXED_CARRIER = 'mixed';

/** Final fix M2: one deterministic carrier per checkout: 'pending' if any of its rows is still pending, else the settled
 *  carrier its rows share (one issuer result per checkout), else 'mixed' when settled rows disagree; null when no row
 *  carries a known carrier. */
export function checkoutCarrier(carriers) {
  const known = carriers.filter(c => LIABILITY_CARRIERS.includes(c));
  if (!known.length) return null;
  if (known.includes('pending')) return 'pending';
  const settled = [...new Set(known)];
  return settled.length === 1 ? settled[0] : MIXED_CARRIER;
}

/** Plan P2 ruling 21: action and hold counts for the open Overview. Values outside the vocabularies are dropped; amounts
 *  are summed once per checkout (a checkout with several actions is one amount at risk), in integer cents, under the
 *  checkout's one carrier (checkoutCarrier, M2). Final fix M1: amountAtRiskByCarrierUsd splits the total by who carries the
 *  loss: merchant (the platform as merchant of record), issuer (3-D Secure shift), none (not authorised), pending, mixed. */
export function summarizeActions(actions, holds, { truncated = false, holdsTruncated = false } = {}) {
  const byPolicy = Object.fromEntries(POLICY_IDS.map(id => [id, zero(OUTCOMES)]));
  const byOutcome = zero(OUTCOMES);
  const liability = zero(LIABILITY_CARRIERS);
  const basis = zero(BASES);
  const perCheckout = new Map();
  let counted = 0;
  for (const a of actions) {
    if (!POLICY_IDS.includes(a.policyId) || !OUTCOMES.includes(a.outcome)) continue;
    counted++;
    byPolicy[a.policyId][a.outcome]++;
    byOutcome[a.outcome]++;
    const carrier = a.liability?.carrier;
    if (Object.hasOwn(liability, carrier)) liability[carrier]++;
    if (Object.hasOwn(basis, a.basis)) basis[a.basis]++;
    if (typeof a.checkoutId !== 'string') continue;
    const cur = perCheckout.get(a.checkoutId) ?? { cents: null, carriers: [] };
    if (cur.cents === null && Number.isFinite(a.amountAtRisk) && a.amountAtRisk > 0) cur.cents = Math.round(a.amountAtRisk * 100);
    cur.carriers.push(carrier);
    perCheckout.set(a.checkoutId, cur);
  }
  const byCarrierCents = zero([...LIABILITY_CARRIERS, MIXED_CARRIER]);
  let cents = 0;
  let checkouts = 0;
  for (const { cents: c, carriers } of perCheckout.values()) {
    if (c === null) continue;
    checkouts++;
    cents += c;
    const carrier = checkoutCarrier(carriers);
    if (carrier) byCarrierCents[carrier] += c;
  }
  const byKind = zero(HOLD_KINDS);
  const holdOutcomes = { would_have: 0, executed: 0 };
  for (const h of holds) { if (Object.hasOwn(byKind, h.kind)) byKind[h.kind]++; if (Object.hasOwn(holdOutcomes, h.outcome)) holdOutcomes[h.outcome]++; }
  return {
    actions: counted, checkouts, byPolicy, byOutcome, liability, basis,
    amountAtRiskUsd: cents / 100, amountAtRiskByCarrierUsd: Object.fromEntries(Object.entries(byCarrierCents).map(([k, v]) => [k, v / 100])),
    holds: { placed: holds.length, byKind, byOutcome: holdOutcomes, truncated: holdsTruncated }, truncated
  };
}
