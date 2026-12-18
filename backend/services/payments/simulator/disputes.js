// backend/services/payments/simulator/disputes.js
/**
 * Delayed chargebacks (spec §5 "disputes added in P3"; plan P3 rulings 3, 4). Pure and seeded: planned from the finalized
 * checkouts and labels of one plan with their own random stream, so the checkout and issuer events (and every P1/P2
 * calibration or evaluation result) are byte-identical with or without disputes. Rates are pattern-dependent (the
 * simulator may know the truth); the emitted event never names a pattern: reason codes are network vocabulary shared with
 * legitimate disputes, every reason category also occurs on legitimate checkouts on every plan (ensureDisputeCoverage),
 * the delay range is the same for every checkout and ids are numbered in delay order. Only approved checkouts can be
 * charged back. A fraud-category chargeback is not raised on a checkout whose liability shifted to the issuer
 * (authenticated cardholder); a card owner (legitimate or friendly fraud) files a not-received claim instead.
 */
import { createRng } from '../../ato/simulator/rng.js';
import { reasonCodesFor, responseDaysOf } from '../disputes/reasons.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';
import { runTag, seq6 } from './ids.js';

export const DISPUTE_RATES = Object.freeze({ benign: 0.006, friendly_fraud: 1, stolen_card: 0.9, reshipping_ring: 0.8, ato_linked_spend: 0.85, card_testing: 0.25, bin_attack: 0.25 });
export const REASON_MIX = Object.freeze({
  benign: Object.freeze([['not_received', 40], ['not_as_described', 30], ['credit_not_processed', 20], ['fraud', 10]]),
  friendly_fraud: Object.freeze([['fraud', 60], ['not_received', 30], ['not_as_described', 10]]),
  impostor: Object.freeze([['fraud', 100]])
});
export const DELAY_DAYS = Object.freeze([2, 25]);
const OWNER_GROUPS = new Set(['benign', 'friendly_fraud']);

function categoryFor(rng, group, checkout) {
  const mix = group === 'benign' ? REASON_MIX.benign : group === 'friendly_fraud' ? REASON_MIX.friendly_fraud : REASON_MIX.impostor;
  const cat = rng.weighted(mix);
  if (cat !== 'fraud' || checkout.issuer.liabilityShift !== true) return cat;
  return OWNER_GROUPS.has(group) ? 'not_received' : null;
}

/** Every reason category has at least one legitimate chargeback on every plan (leakage gate): a missing category goes to a
 *  random undisputed legitimate approved checkout (fraud needs one whose liability did not shift). Mutates `picked`.
 *  Padded entries carry `coverage: true` on the PLAN row only (plan P3 Task 13 fix I1: the offline evaluation reports the
 *  natural rate without them); the emitted payments.disputes event never carries it (dispute-writer.js whitelists). */
export function ensureDisputeCoverage({ rng, picked, benignFree }) {
  for (const category of REASON_CATEGORIES) {
    if (picked.some(p => p.group === 'benign' && p.category === category)) continue;
    const taken = new Set(picked.map(p => p.c.checkoutId));
    const pool = benignFree.filter(c => !taken.has(c.checkoutId) && (category !== 'fraud' || c.issuer.liabilityShift !== true));
    const c = rng.pick(pool);
    if (c) picked.push({ c, category, group: 'benign', coverage: true });
  }
  return picked;
}

export function planDisputes({ runId, seed, checkouts, labels }) {
  const rng = createRng(`${seed}:disputes`);
  const patternOf = new Map(labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const picked = [];
  const benignFree = [];
  for (const c of checkouts) {   // ts order (finalize)
    if (c.issuer?.decision !== 'approved' || !NETWORKS.includes(c.brand)) continue;
    const group = patternOf.get(c.checkoutId) ?? 'benign';
    if (!rng.chance(DISPUTE_RATES[group] ?? 0)) { if (group === 'benign') benignFree.push(c); continue; }
    const category = categoryFor(rng, group, c);
    if (category) picked.push({ c, category, group });
  }
  ensureDisputeCoverage({ rng, picked, benignFree });
  const timed = picked.map(p => ({ ...p, delayDays: rng.int(DELAY_DAYS[0], DELAY_DAYS[1]), reasonCode: rng.pick(reasonCodesFor(p.c.brand, p.category)) }));
  timed.sort((a, b) => a.delayDays - b.delayDays || a.c.tsMs - b.c.tsMs || a.c.checkoutId.localeCompare(b.c.checkoutId));
  const tag = runTag(runId);
  return timed.map((p, i) => ({
    eventId: `PDE-${tag}-${seq6(i + 1)}`, disputeRef: `PDR-${tag}-${seq6(i + 1)}`, checkoutId: p.c.checkoutId, network: p.c.brand,
    reasonCode: p.reasonCode, amount: p.c.amount, delayDays: p.delayDays, responseDays: responseDaysOf(p.category),
    ...(p.coverage ? { coverage: true } : {})
  }));
}
