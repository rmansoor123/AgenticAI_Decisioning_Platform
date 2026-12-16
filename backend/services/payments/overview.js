// backend/services/payments/overview.js — the Payments Overview's open aggregates (ruling 17): counts only; values outside
// the fixed vocabulary are dropped, never echoed. No id, key, hash, country list or amount per checkout.
import { percentiles } from '../../agents/core/account-security/stats.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { ISSUER_DECISIONS, THREE_DS_OUTCOMES, RESALE_CLASSES } from '../../agents/core/payment-risk/vocabulary.js';
import { CODE_RE } from './constants.js';

const zero = (keys) => Object.fromEntries(keys.map(k => [k, 0]));
const isBounds = (b) => b && ['greyFrom', 'highFrom', 'criticalFrom'].every(k => Number.isInteger(b[k]));

export function summarizeScores(scores, { truncated = false } = {}) {
  const bands = zero(BANDS);
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const bounds = new Map();
  const ms = [];
  let inputsUnavailable = 0;
  for (const s of scores) {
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
  return { scored: scores.length, bands, histogram, bandBounds, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), inputsUnavailable, truncated };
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
    if (c.billingHash && c.shippingHash && c.billingHash !== c.shippingHash && c.billingCountry !== c.shippingCountry) crossBorder++;
    if (Number.isFinite(c.amount)) cents += Math.round(c.amount * 100);
  }
  return { checkouts: checkouts.length, issuer, threeDS, liabilityShift, resaleClass, crossBorder, amountUsd: cents / 100, truncated };
}
