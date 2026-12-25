// plan K4 Task 5: the disputes the KYA simulator files are disputes Payments accepts, and what it restates of Payments (networks of
// the invented cards, reason codes, response days, delays, topic) is what Payments has. Lives here because neither domain imports the other.
import { describe, it, expect } from 'vitest';
import { normalizeDisputeEvent, DISPUTE_EVENT_KEYS } from '../../agents/core/payment-risk/dispute-event.js';
import { DISPUTES_TOPIC } from '../../services/payments/constants.js';
import { isKnownReason, reasonCategoryOf, reasonCodesFor, responseDaysOf, REASONS } from '../../services/payments/disputes/reasons.js';
import { DELAY_DAYS as PAYMENTS_DELAYS } from '../../services/payments/simulator/disputes.js';
import { binInfo } from '../../services/payments/bins.js';
import { checkoutIdFor, newRequestId } from '../../services/kya/ids.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { planK4Run } from '../../services/kya/simulator/plan-k4.js';
import * as D from '../../services/kya/simulator/dispute-event.js';

const START = Date.parse('2026-12-21T12:00:00.000Z');

describe('KYA simulator disputes', () => {
  it('restate Payments exactly', () => {
    expect(D.PAYMENTS_DISPUTES_TOPIC).toBe(DISPUTES_TOPIC);
    expect([...D.DISPUTE_KEYS].sort()).toEqual([...DISPUTE_EVENT_KEYS].sort());
    expect(D.DELAY_DAYS).toEqual(PAYMENTS_DELAYS);
    expect(D.DECISION_DAYS).toBe(REASONS.decisionDays);
    for (const [category, days] of Object.entries(D.RESPONSE_DAYS)) expect(days).toBe(responseDaysOf(category));
    for (const [bin, network] of Object.entries(D.NETWORK_OF_BIN)) expect(binInfo(bin).brand, bin).toBe(network);
    for (const network of new Set(Object.values(D.NETWORK_OF_BIN))) for (const [category, code] of Object.entries(D.REASON_CODES[network])) expect(reasonCodesFor(network, category)).toEqual([code]);
  });
  it('every dispute of a plan passes the strict schema, on every day length', () => {
    for (const seed of [7, 8]) {
      const plan = planK4Run({ runId: simRunIdFor(seed, START), seed, purpose: 'development' });
      for (const dayMs of [100, 60000, 86400000]) for (const d of plan.disputes) {
        const checkoutId = checkoutIdFor(newRequestId());
        const r = normalizeDisputeEvent(D.disputeEventFor({ runId: plan.runId, dispute: { ...d, checkoutId }, openedMs: START, dayMs }), { isKnownReason });
        expect(r, JSON.stringify(r)).toMatchObject({ ok: true, event: { checkoutId, amountCents: d.amountCents, network: d.network } });
        expect(reasonCategoryOf(d.network, d.reasonCode)).toBe(d.reasonCategory);
      }
    }
  });
});
