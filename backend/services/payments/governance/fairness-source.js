// backend/services/payments/governance/fairness-source.js
/**
 * Payments checks for fairness audits (plan P4 ruling 20, amendment A16; R6). One check per committed checkout in
 * [windowStart, windowEnd): wouldBe = the three_ds / decline actions recorded for it (any outcome), effective = those executed.
 * Subject = the stored paying-account id, in process only (never persisted or reported: the runner buckets everything before it
 * is stored or served). Groups: the account country stored on the checkout, the stored card type, and the core age band of the
 * stored account createdAt at the checkout ts. The bucketing, minimum cell (20 checks and 5 distinct subjects) and reference
 * rules are the core ones in agents/core/safety/governance/fairness.js (ageBand :44, minimum cell :14 and :100, buckets :84-85,
 * public output :133), reused unchanged as the ATO source does. Both reads bound ts in the WHERE clause and are capped at
 * `limit` (truncated flagged). Label-blind.
 */
import { ageBand, UNKNOWN } from '../../../agents/core/safety/governance/fairness.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_POLICY_IDS as P } from '../policies/payments-pack.js';

export const PAYMENTS_FAIRNESS_RATES = Object.freeze(['three_ds', 'decline', 'actioned']);
export const PAYMENTS_FAIRNESS_DIMENSIONS = Object.freeze(['country', 'card_type', 'account_age']);
const RATE_OF = Object.freeze({ [P.THREE_DS]: 'three_ds', [P.DECLINE]: 'decline' });
const POLICY_BY_RATE = Object.freeze({ three_ds: P.THREE_DS, decline: P.DECLINE });
// I1: `actioned` names the policy actually recorded on that basis when exactly one fired (decline-only -> TS-PAY-DECLINE); with
// both, the 3-D Secure default stands. Mirrors services/ato/governance/fairness-source.js:18 (byBasis) and :43 (policyByBasis).
const byBasis = (rates) => (rates.length === 1 ? { ...POLICY_BY_RATE, actioned: POLICY_BY_RATE[rates[0]] } : POLICY_BY_RATE);
const WHERE = "data->>'ts' >= ? AND data->>'ts' < ?";
const CARD_TYPES = new Set(['credit', 'debit', 'prepaid']);

export async function loadPaymentsChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const inWindow = (r) => r && typeof r.ts === 'string' && r.ts >= windowStart && r.ts < windowEnd;
  const coRows = await db.query('pay_checkouts', WHERE, [windowStart, windowEnd], limit);
  const checkouts = coRows.map(rowData).filter(c => inWindow(c) && c.eventId);
  const actRows = await db.query('pay_actions', WHERE, [windowStart, windowEnd], limit);
  const actions = actRows.map(rowData).filter(a => inWindow(a) && Object.hasOwn(RATE_OF, a.policyId));
  const byCheckout = new Map();
  for (const a of actions) { const l = byCheckout.get(a.checkoutId) ?? []; l.push(a); byCheckout.set(a.checkoutId, l); }
  const sorted = (xs) => [...new Set(xs)].sort();
  const checks = checkouts.sort((a, b) => a.ts.localeCompare(b.ts)).map((c) => {
    const acts = byCheckout.get(c.checkoutId) ?? [];
    const wouldBe = sorted(acts.map(a => RATE_OF[a.policyId]));
    const effective = sorted(acts.filter(a => a.outcome === 'executed').map(a => RATE_OF[a.policyId]));
    return {
      subjectId: c.buyerId, at: c.ts, source: 'payments', policyId: P.THREE_DS, policyByRate: POLICY_BY_RATE,
      policyByBasis: { wouldBe: byBasis(wouldBe), effective: byBasis(effective) },
      wouldBe, effective,
      groups: { country: /^[A-Za-z]{2}$/.test(String(c.accountCountry)) ? c.accountCountry.toUpperCase() : UNKNOWN, card_type: CARD_TYPES.has(c.cardType) ? c.cardType : UNKNOWN, account_age: ageBand(c.accountCreatedAt, c.ts) }
    };
  });
  return { checks, source: { events: checks.length, actions: actions.length, sellersMissing: 0, truncated: coRows.length >= limit || actRows.length >= limit, windowStart, windowEnd } };
}
