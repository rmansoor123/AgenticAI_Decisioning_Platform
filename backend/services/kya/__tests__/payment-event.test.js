// plan K2 Task 6: what the simulated checkout service sends to Payments for an agent checkout, and when. That Payments accepts
// it is tested in the gateway's tests (the domains do not import each other).
import { describe, it, expect } from 'vitest';
import { paymentEventFor, issuerEventFor, createHandOvers, HANDOFF_STATUSES } from '../simulator/payment-event.js';
import { k2World, RUN, MERCHANT } from './helpers/k2-world.js';

const NOW = Date.parse('2026-12-21T12:05:00.000Z');
const checkout = { amountCents: 1234, currency: 'USD', counterparty: MERCHANT, category: 'electronics' };
const event = (over = {}) => paymentEventFor({ runId: RUN, principal: { ordinal: 3, principalId: 'BYR-AAAAAAAAAA' }, checkout, n: 17, nowMs: NOW, ...over });

describe('payment event', () => {
  it('has the shapes of the brief; card, device, address and account belong to the principal, not to the purchase', () => {
    const e = event();
    expect(e.card).toMatchObject({ token: expect.stringMatching(/^ctok_[a-z]{24}$/), fingerprint: expect.stringMatching(/^cfp_[a-p]{32}$/), bin: expect.stringMatching(/^99\d{4}$/), last4: expect.stringMatching(/^\d{4}$/) });
    expect(e.billing.hash).toMatch(/^adr_[a-p]{32}$/);
    expect(e.ip).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/);
    expect([e.amount, e.items.resaleClass, e.channel, e.merchantId, e.buyerId]).toEqual([{ value: 12.34, currency: 'USD' }, 'high', 'web', MERCHANT, 'BYR-AAAAAAAAAA']);
    const days = (NOW - Date.parse(e.account.createdAt)) / 86400000;
    expect(days).toBeGreaterThanOrEqual(200); expect(days).toBeLessThanOrEqual(901);
    const later = event({ n: 18, nowMs: NOW + 60000, checkout: { ...checkout, category: 'books' } });
    for (const k of ['card', 'device', 'billing', 'shipping', 'account', 'ip', 'network']) expect(later[k], k).toEqual(e[k]);
    expect(later.eventId).not.toBe(e.eventId);
    const other = event({ principal: { ordinal: 4, principalId: 'BYR-BBBBBBBBBB' } });
    for (const k of ['card', 'device', 'billing']) expect(other[k], k).not.toEqual(e[k]);
    expect(['checkoutId', 'agentRequestRef'].some(k => k in e)).toBe(false);   // set by the hand-over
    expect(event()).toEqual(e);
  });
  it('the issuer approves about 92 in 100, and declines with code 51', () => {
    const all = Array.from({ length: 2000 }, (_, n) => issuerEventFor({ runId: RUN, principalId: 'BYR-AAAAAAAAAA', checkoutId: 'CHK-AAAAAAAAAAAAAAAA', n, nowMs: NOW }));
    const approved = all.filter(e => e.decision === 'approved');
    expect(approved.length / all.length).toBeGreaterThan(0.89);
    expect(approved.length / all.length).toBeLessThan(0.95);
    expect(new Set(all.map(e => `${e.decision}:${e.responseCode}`))).toEqual(new Set(['approved:00', 'declined:51']));
    expect(new Set(all.map(e => e.eventId)).size).toBe(2000);
  });
});

describe('hand-over of the simulated checkout service', () => {
  const PLAN = { runId: RUN, steps: [], world: { principals: [{ ordinal: 0, principalId: 'BYR-AAAAAAAAAA' }] } };
  const step = { stepId: 'S-000001', kind: 'checkout', principal: 0 };
  async function world({ publishFails = false, change = (b) => b, handOff } = {}) {
    const w = k2World();
    const mandateId = await w.addMandate({ cap: 100000, per: 5000 });
    const c = await w.checkout({ mandateId, amountCents: 1234 });
    await w.verification.ingest(c.requestId, { event: c.event });
    const sent = [];
    const h = createHandOvers({ plan: PLAN, stores: w.stores, clock: w.clock, sleep: async () => {}, publish: async (topic, key, value) => { if (publishFails) throw new Error('down'); sent.push([topic, key, value]); }, ...(handOff ? { handOff } : {}) });
    const request = { body: Buffer.from(JSON.stringify(change({ mandateId, checkoutRef: 'cr_x', ...checkout }))) };
    await h.onCheckout({ step, outcome: { stepId: step.stepId, requestId: c.requestId }, request }).catch(() => {});   // as the runner's queue does
    return { sent, c, record: h.handoffs.get(step.stepId) };
  }
  it('submitted: the checkout, then the issuer\'s decision on it, both under the principal\'s id', async () => {
    const { sent, c, record } = await world();
    expect(sent.map(([t, k]) => [t, k])).toEqual([['payments.checkout', 'BYR-AAAAAAAAAA'], ['payments.issuer', 'BYR-AAAAAAAAAA']]);
    expect(sent[0][2]).toMatchObject({ checkoutId: c.checkoutId, agentRequestRef: c.requestId, merchantId: MERCHANT });
    expect(sent[1][2]).toMatchObject({ checkoutId: c.checkoutId, runId: RUN, simulated: true });
    expect(record).toEqual({ status: 'submitted', issuer: sent[1][2].decision });
  });
  it('the merchant is the counterparty the agent signed for: another one is merchant_mismatch and nothing is sent', async () => {
    const { sent, record } = await world({ change: (b) => ({ ...b, counterparty: 'SLR-OTHERSHOP' }) });
    expect(record).toEqual({ status: 'merchant_mismatch', issuer: null });
    expect(sent).toEqual([]);
  });
  it('no issuer event unless the hand-over said submitted; a failed publish and an unknown answer are recorded as such', async () => {
    for (const status of HANDOFF_STATUSES.filter(s => s !== 'submitted')) {
      const { sent, record } = await world({ handOff: async () => ({ status }) });
      expect([sent, record]).toEqual([[], { status, issuer: null }]);
    }
    expect((await world({ publishFails: true })).record).toEqual({ status: 'publish_unknown', issuer: null });
    expect((await world({ handOff: async () => { throw new Error('x'); } })).record).toBeUndefined();   // the scorer calls it missing
  });
});
