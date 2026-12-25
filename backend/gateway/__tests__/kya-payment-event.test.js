// plan K2 Task 6: the payment events the KYA simulator sends for agent checkouts are events Payments accepts. Lives here because
// neither domain imports the other.
import { describe, it, expect } from 'vitest';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../agents/core/payment-risk/event-schema.js';
import { findPanLike } from '../../agents/core/payment-risk/pan-guard.js';
import { binInfo } from '../../services/payments/bins.js';
import { paymentEventFor, issuerEventFor } from '../../services/kya/simulator/payment-event.js';
import { principalIdFor, counterpartyFor } from '../../services/kya/simulator/ids.js';
import { CATEGORY_POOL } from '../../services/kya/simulator/catalog.js';
import { checkoutIdFor, newRequestId } from '../../services/kya/ids.js';

const RUN = 'KSIM-9311_20261221T1200';
const START = Date.parse('2026-12-21T12:02:00.000Z');

describe('KYA simulator payment events', () => {
  it('200 of them pass the checkout and issuer schemas, the PAN guard and the BIN lookup', () => {
    const cards = new Map(); const decisions = new Set();
    for (let n = 0; n < 200; n++) {
      const ordinal = n % 60;
      const principal = { ordinal, principalId: principalIdFor(RUN, ordinal) };
      const requestId = newRequestId();
      const checkoutId = checkoutIdFor(requestId);
      const nowMs = START + n * 1000;
      const checkout = { amountCents: 500 + n * 37, currency: 'USD', counterparty: counterpartyFor(n % 30), category: CATEGORY_POOL[n % CATEGORY_POOL.length] };
      const value = { ...paymentEventFor({ runId: RUN, principal, checkout, n, nowMs }), checkoutId, agentRequestRef: requestId };
      expect(findPanLike(value)).toBeFalsy();
      const r = normalizeCheckoutEvent(value, { accountField: 'buyerId' });
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true, event: { merchantId: checkout.counterparty, amount: checkout.amountCents / 100, accountId: principal.principalId, agentRequestRef: requestId } });
      const bin = binInfo(value.card.bin);
      expect(bin).not.toBeNull();
      expect([value.account.country, value.network.ipCountry, value.billing.country, value.shipping.country]).toEqual(Array(4).fill(bin.country));
      const issuer = issuerEventFor({ runId: RUN, principalId: principal.principalId, checkoutId, n, nowMs: nowMs + 500 });
      expect(normalizeIssuerEvent(issuer, { accountField: 'buyerId' })).toMatchObject({ ok: true, event: { checkoutId, accountId: principal.principalId } });
      decisions.add(issuer.decision);
      cards.set(value.card.token, ordinal);
    }
    expect(cards.size).toBe(60);
    expect(decisions).toEqual(new Set(['approved', 'declined']));
  });
});
