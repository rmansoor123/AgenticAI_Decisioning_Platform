// plan K2 Task 4: the hand-over fails closed, and a reference is worth nothing on another checkout. Every refusal publishes nothing.
import { describe, it, expect, vi } from 'vitest';
import { k2World, RUN, MERCHANT, code } from './helpers/k2-world.js';
import { handOffCheckout, MAX_CLAIMS } from '../checkout-handoff.js';
import { createTrustResolver } from '../trust-resolver.js';
import { newRequestId, checkoutIdFor } from '../ids.js';

async function world({ opts = {}, mandate = {}, checkout = {}, ingest = true } = {}) {
  const w = k2World(opts); const mandateId = await w.addMandate(mandate);
  const c = await w.checkout({ mandateId, amountCents: 1234, ...checkout });
  if (ingest) await w.verification.ingest(c.requestId, { event: c.event });
  const publish = vi.fn(async () => {});
  const sleep = vi.fn(async (ms) => { w.advance(ms); });
  const hand = (event = {}, over = {}) => handOffCheckout({ stores: w.stores, publish, requestId: c.requestId, event: w.payment({ amount: { value: 12.34, currency: 'USD' }, ...event }), sleep, clock: w.clock, ...over });
  return { w, c, mandateId, publish, sleep, hand };
}
const BIG = { cap: 100000, per: 5000 };

describe('handOffCheckout', () => {
  it('a verified checkout: the checkout id and the reference are set here, the rest is what the caller gave', async () => {
    const { w, c, publish, hand } = await world({ mandate: BIG });
    expect(await hand()).toEqual({ status: 'submitted', checkoutId: c.checkoutId });
    expect(publish.mock.calls).toEqual([['payments.checkout', 'BYR-SECRET', { ...w.payment({ amount: { value: 12.34, currency: 'USD' } }), checkoutId: c.checkoutId, agentRequestRef: c.requestId }]]);
  });
  it.each([
    ['another amount', { amount: { value: 12.35, currency: 'USD' } }, 'amount_mismatch'], ['a fraction of a cent', { amount: { value: 12.341, currency: 'USD' } }, 'amount_mismatch'],
    ['an amount as text', { amount: { value: '12.34', currency: 'USD' } }, 'amount_mismatch'], ['no amount', { amount: undefined }, 'amount_mismatch'],
    ['another run', { runId: 'KSIM-3048_20261221T1200' }, 'run_mismatch'], ['no run', { runId: undefined }, 'run_mismatch'], ['not simulated', { simulated: false }, 'run_mismatch'],
    ['another currency', { amount: { value: 12.34, currency: 'EUR' } }, 'currency_unsupported'], ['another merchant', { merchantId: 'SLR-OTHER' }, 'merchant_mismatch'], ['no merchant', { merchantId: undefined }, 'merchant_mismatch'],
    ['a reference set by the caller', { agentRequestRef: 'KRQ-AAAAAAAAAAAAAAAA' }, 'event_invalid'], ['a checkout id set by the caller', { checkoutId: 'CHK-AAAAAAAAAAAAAAAA' }, 'event_invalid'],
    ['an empty reference', { agentRequestRef: null }, 'event_invalid'], ['no account', { buyerId: undefined }, 'event_invalid'], ['no event id', { eventId: undefined }, 'event_invalid'], ['something that cannot be sent', { items: () => 1 }, 'event_invalid']
  ])('%s publishes nothing', async (_name, event, status) => {
    const { publish, hand } = await world({ mandate: BIG });
    const r = await hand(event);
    expect(r).toEqual({ status });
    expect(publish).not.toHaveBeenCalled();
  });
  it('an event that is no object, and an id that is no request id', async () => {
    const { publish, hand } = await world({ mandate: BIG });
    for (const event of [null, undefined, 'x', [], 5]) expect(await hand({}, { event })).toEqual({ status: 'event_invalid' });
    for (const requestId of [undefined, 'KRQ-x', 'CHK-AAAAAAAAAAAAAAAA']) expect(await hand({}, { requestId })).toEqual({ status: 'event_invalid' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('a mandate in another currency is verified but not handed over', async () => {
    const { publish, hand } = await world({ mandate: { ...BIG, currency: 'EUR' }, checkout: { currency: 'EUR' } });
    expect(await hand()).toEqual({ status: 'currency_unsupported' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('waits for the verification, at most 15 s in steps of 200 ms; a failed read is one more step', async () => {
    const { w, c, publish, sleep, hand } = await world({ mandate: BIG, ingest: false });
    expect(await hand()).toEqual({ status: 'verification_missing' });
    expect(sleep.mock.calls.length).toBe(75);
    expect(new Set(sleep.mock.calls.flat())).toEqual(new Set([200]));
    expect(publish).not.toHaveBeenCalled();
    let n = 0; const real = w.db.getById;
    w.db.getById = async (t, ...a) => { if (t === 'kya_verifications' && n++ < 2) throw code('ECONNREFUSED'); if (n === 4) await w.verification.ingest(c.requestId); return real(t, ...a); };
    expect(await hand()).toMatchObject({ status: 'submitted' });
  });
  it('ends also when the clock stands still, and a row that arrives after the time is too late', async () => {
    const { w, c, publish, hand } = await world({ mandate: BIG, ingest: false });
    expect(await hand({}, { sleep: async () => {} })).toEqual({ status: 'verification_missing' });
    await w.verification.ingest(c.requestId);
    const real = w.db.getById; w.db.getById = async (...a) => { w.advance(20000); return real(...a); };
    expect(await hand()).toEqual({ status: 'verification_missing' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('an event changed while it waits is sent as it was checked', async () => {
    const { w, publish, hand } = await world({ mandate: BIG });
    const event = w.payment({ amount: { value: 12.34, currency: 'USD' } });
    const pending = hand({}, { event }); event.amount.value = 9999; event.merchantId = 'SLR-OTHER';
    expect((await pending).status).toBe('submitted');
    expect(publish.mock.calls[0][2]).toMatchObject({ amount: { value: 12.34 }, merchantId: MERCHANT });
  });
  it('a refused checkout: in shadow it goes on as invalid (without a merchant to compare), executed it does not', async () => {
    for (const [mode, expected, calls] of [['shadow', { status: 'submitted' }, 1], ['block', { status: 'not_submitted', decision: 'refuse' }, 0]]) {
      const { publish, hand } = await world({ opts: { mode }, mandate: { ...BIG, per: 100 } });
      expect(await hand({ merchantId: 'SLR-OTHER' })).toMatchObject(expected);
      expect(publish).toHaveBeenCalledTimes(calls);
      expect(await hand({ amount: { value: 1, currency: 'USD' } })).toEqual({ status: 'amount_mismatch' });
    }
  });
  it('a duplicate, a finished and an orphaned purchase are not submitted', async () => {
    const { w, c, mandateId, publish, hand } = await world({ mandate: BIG, checkout: { ref: 'same_ref_1' } });
    const again = await w.checkout({ mandateId, amountCents: 1234, ref: 'same_ref_1' }); await w.verification.ingest(again.requestId);
    expect(await hand({}, { requestId: again.requestId })).toEqual({ status: 'not_submitted', decision: 'duplicate' });
    await w.settlement.onIssuer(w.issuer(c, 'declined'));
    expect(await hand()).toEqual({ status: 'already_final' });   // its money was given back
    await w.stores.verifications.update({ ...(await w.verification.byRequest(c.requestId)), outcome: null });   // the row's update was lost: the mandate still knows
    expect(await hand()).toEqual({ status: 'already_final' });
    await w.stores.mandates.delete(mandateId);
    expect(await hand()).toEqual({ status: 'reservation_missing' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('is published once: two calls at once with different events, and a later one', async () => {
    const { c, publish, hand } = await world({ mandate: BIG });
    const results = await Promise.all([hand({ eventId: 'EV-A' }), hand({ eventId: 'EV-B' })]);
    expect(results).toEqual([{ status: 'submitted', checkoutId: c.checkoutId }, { status: 'already_submitted' }]);
    expect(await hand({ eventId: 'EV-C' })).toEqual({ status: 'already_submitted' });
    expect(await hand({ eventId: 'EV-A' })).toEqual({ status: 'already_submitted' });
    expect(publish).toHaveBeenCalledTimes(1);
    const slow = await world({ mandate: BIG }); let ack; const sending = vi.fn(() => new Promise((r) => { ack = r; }));
    const first = slow.hand({}, { publish: sending }); await vi.waitFor(() => expect(sending).toHaveBeenCalled());
    expect(await slow.hand({ eventId: 'EV-B' })).toEqual({ status: 'already_submitted' });
    ack(); expect((await first).status).toBe('submitted');
    expect(slow.publish).not.toHaveBeenCalled();
  });
  it.each([['fails', async () => { throw code('KAFKA_DOWN'); }], ['throws at once', () => { throw code('KAFKA_DOWN'); }], ['is never acknowledged', () => new Promise(() => {})]])('a publish that %s: only the identical event may be sent again', async (_name, bad) => {
    const { c, w, publish, hand } = await world({ mandate: BIG }); const row = await w.verification.byRequest(c.requestId);
    expect(await hand({ eventId: 'EV-A' }, { publish: bad, publishTimeoutMs: 10 })).toEqual({ status: 'publish_unknown' });
    for (const other of [{ eventId: 'EV-B' }, { eventId: 'EV-A', ip: '192.0.2.2' }]) expect(await hand(other)).toEqual({ status: 'publish_unknown' });
    expect(publish).not.toHaveBeenCalled();
    const reordered = Object.fromEntries(Object.entries(w.payment({ amount: { currency: 'USD', value: 12.34 }, eventId: 'EV-A' })).reverse());
    expect(await hand({}, { event: reordered })).toEqual({ status: 'submitted', checkoutId: c.checkoutId });
    expect(await hand({ eventId: 'EV-B' })).toEqual({ status: 'already_submitted' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await w.verification.byRequest(c.requestId)).toEqual(row);
  });
  it('an acknowledgement that comes after the timeout counts', async () => {
    const { publish, hand } = await world({ mandate: BIG }); let ack;
    expect(await hand({}, { publish: () => new Promise((r) => { ack = r; }), publishTimeoutMs: 10 })).toEqual({ status: 'publish_unknown' });
    ack(); await new Promise(r => setImmediate(r));
    expect(await hand()).toEqual({ status: 'already_submitted' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('the claims are bounded: a full map gives up only claims whose reservation is final, else it refuses', async () => {
    expect(MAX_CLAIMS).toBe(100000);
    const { w, c, mandateId, publish, hand } = await world({ mandate: BIG }); const claims = new Map();
    const opts = { claims, maxClaims: 1 };
    expect((await hand({}, opts)).status).toBe('submitted');
    const next = await w.checkout({ mandateId, amountCents: 1234 }); await w.verification.ingest(next.requestId);
    expect(await hand({ eventId: 'EV-2' }, { ...opts, requestId: next.requestId })).toEqual({ status: 'claims_full' });
    expect(await hand({ eventId: 'EV-3' }, opts)).toEqual({ status: 'already_submitted' });
    await w.settlement.onIssuer(w.issuer(c, 'approved'));
    expect((await hand({ eventId: 'EV-2' }, { ...opts, requestId: next.requestId })).status).toBe('submitted');
    expect([...claims.keys()]).toEqual([next.requestId]);
    expect(await hand({ eventId: 'EV-3' }, opts)).toEqual({ status: 'already_final' });
    expect(publish).toHaveBeenCalledTimes(2);
  });
  it('a claim is not dropped while a hand-over of that request is in progress, so it cannot be published twice', async () => {
    const { w, c, mandateId, publish, hand } = await world({ mandate: BIG }); const opts = { claims: new Map(), maxClaims: 1 };
    expect((await hand({}, opts)).status).toBe('submitted');
    const next = await w.checkout({ mandateId, amountCents: 1234 }); await w.verification.ingest(next.requestId);
    // a second hand-over has read the open reservation and is held up there; then the payment is settled and another call needs room
    const real = w.stores.mandates.get.bind(w.stores.mandates); let go; let read; const reading = new Promise((r) => { read = r; });
    const held = { ...w.stores, mandates: { get: async (id) => { const m = await real(id); read(); await new Promise((r) => { go = r; }); return m; } } };
    const late = hand({ eventId: 'EV-LATE' }, { ...opts, stores: held }); await reading;
    await w.settlement.onIssuer(w.issuer(c, 'approved'));
    expect(await hand({ eventId: 'EV-2' }, { ...opts, requestId: next.requestId })).toEqual({ status: 'claims_full' });
    go(); expect(await late).toEqual({ status: 'already_submitted' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await hand({ eventId: 'EV-2' }, { ...opts, requestId: next.requestId })).status).toBe('submitted');   // no longer in progress
  });
  it('calls at once cannot take more claims than there is room for', async () => {
    const { w, c, mandateId, publish, hand } = await world({ opts: { slow: false }, mandate: BIG }); const all = [c];
    for (let i = 0; i < 3; i++) { const x = await w.checkout({ mandateId, amountCents: 1234 }); await w.verification.ingest(x.requestId); all.push(x); }
    const claims = new Map();
    const results = await Promise.all(all.map((x, i) => hand({ eventId: `EV-${i}` }, { claims, maxClaims: 2, requestId: x.requestId })));
    expect(results.map(r => r.status).sort()).toEqual(['claims_full', 'claims_full', 'submitted', 'submitted']);
    expect(claims.size).toBe(2);
    expect(publish).toHaveBeenCalledTimes(2);
  });
  it('a signed amount that is not known: nothing is published, whether the event\'s amount is right or not', async () => {
    const { w, mandateId, publish, hand } = await world({ mandate: { ...BIG, per: 100 } });
    const swept = await w.checkout({ mandateId, amountCents: 1234 }); w.advance(45000); await w.verification.sweep();
    expect((await w.verification.byRequest(swept.requestId)).amountCents).toBeNull();
    for (const value of [12.34, 99]) expect(await hand({ amount: { value, currency: 'USD' } }, { requestId: swept.requestId })).toEqual({ status: 'amount_unknown' });
    expect(publish).not.toHaveBeenCalled();
  });
  it('a mandate that cannot be read is read again within the time, then the dependency is unavailable', async () => {
    const { w, publish, sleep, hand } = await world({ mandate: BIG });
    const real = w.db.getById; let fails = Infinity;
    w.db.getById = async (t, ...a) => { if (t === 'kya_mandates' && fails-- > 0) throw code('ECONNREFUSED'); return real(t, ...a); };
    expect(await hand()).toEqual({ status: 'dependency_unavailable' });
    expect(sleep).toHaveBeenCalledTimes(75);
    expect(publish).not.toHaveBeenCalled();
    fails = 2;
    expect((await hand()).status).toBe('submitted');
  });
});

describe('the trust resolver', () => {
  const setup = async (o = {}) => {
    const x = await world({ mandate: BIG, ...o });
    const runtime = { services: { stores: x.w.stores, verification: x.w.verification } };
    const { resolve } = createTrustResolver({ getRuntime: () => runtime });
    const query = { requestRef: x.c.requestId, checkoutId: x.c.checkoutId, amountCents: 1234, runId: RUN };
    return { ...x, runtime, resolve, ask: (over = {}) => resolve({ ...query, ...over }) };
  };
  const MISMATCH = { version: 'kya-verify-v1', result: 'invalid', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: ['agent_ref_mismatch'] };
  it('answers the stored result, and nothing else of the row', async () => {
    const { ask } = await setup();
    expect(await ask()).toEqual({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: 0.9877, operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'] });
    expect(await ask({ merchantId: MERCHANT })).toMatchObject({ result: 'verified' });
  });
  it.each([
    ['checkout', { checkoutId: checkoutIdFor(newRequestId()) }], ['Payments checkout', { checkoutId: 'CHK-ABC-000001' }], ['amount', { amountCents: 1235 }], ['missing amount', { amountCents: undefined }],
    ['run', { runId: 'KSIM-3048_20261221T1200' }], ['missing run', { runId: undefined }], ['merchant', { merchantId: 'SLR-OTHER' }], ['reference', { requestRef: newRequestId() }]
  ])('a valid reference with another %s is invalid', async (_name, over) => {
    expect(await (await setup()).ask(over)).toEqual(MISMATCH);
  });
  it('a duplicate purchase and one signed in another currency are not a verified Payments checkout', async () => {
    const { w, c, mandateId, ask } = await setup({ checkout: { ref: 'same_ref_1' } });
    const again = await w.checkout({ mandateId, amountCents: 1234, ref: 'same_ref_1' }); await w.verification.ingest(again.requestId);
    expect(await ask({ requestRef: again.requestId, checkoutId: again.checkoutId })).toEqual(MISMATCH);
    expect((await ask({ requestRef: c.requestId })).result).toBe('verified');
    expect(await (await setup({ mandate: { ...BIG, currency: 'EUR' }, checkout: { currency: 'EUR' } })).ask()).toEqual(MISMATCH);
  });
  it('a refused checkout keeps its own codes; its amount is compared when it is known', async () => {
    const { w, mandateId, ask } = await setup({ mandate: { ...BIG, per: 100 } });
    expect(await ask()).toMatchObject({ result: 'invalid', mandateCheck: 'out_of_scope', codes: ['over_per_purchase_cap'] });
    expect(await ask({ amountCents: 1 })).toEqual(MISMATCH);
    const swept = await w.checkout({ mandateId, amountCents: 1234 }); w.advance(45000); await w.verification.sweep();
    expect(await ask({ requestRef: swept.requestId, checkoutId: swept.checkoutId, amountCents: 1 })).toMatchObject({ codes: ['over_per_purchase_cap'] });
  });
  it('null while KYA or its verification is off, and for a request without a row', async () => {
    const { runtime, resolve, ask, w } = await setup();
    const requestRef = newRequestId();
    expect(await ask({ requestRef, checkoutId: checkoutIdFor(requestRef) })).toBeNull();
    runtime.services = { stores: w.stores };
    expect(await ask()).toBeNull();
    runtime.services = null;
    expect(await ask()).toBeNull();
    expect(await createTrustResolver({ getRuntime: () => null }).resolve({})).toBeNull();
    expect(resolve).toBeTypeOf('function');
  });
});
