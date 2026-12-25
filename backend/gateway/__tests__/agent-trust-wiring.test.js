// plan K2 Task 5: a KYA verification reaches the Payments score through the gateway's resolver line. Both domains run here in one
// process: the real mandate, verification, hand-over and resolver code on one memory db, the real Payments ingestion on another.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../evaluation/shared/memory-query-db.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { checkoutEvent, TEST_KEY } from '../../services/payments/__tests__/helpers/events.js';
import { k2World, RUN, MERCHANT } from '../../services/kya/__tests__/helpers/k2-world.js';
import { handOffCheckout } from '../../services/kya/checkout-handoff.js';
import { createTrustResolver } from '../../services/kya/trust-resolver.js';
import { newRequestId, checkoutIdFor } from '../../services/kya/ids.js';

const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const LINE = /^await startPaymentsServices\(\{.* getAgentTrust: (\(q\) => .+? \?\? null), createIssuerDecider: /m;
/** The resolver exactly as server.js writes it. */
const gatewayResolver = (getKyaRuntime) => new Function('getKyaRuntime', `return ${LINE.exec(server)[1]};`)(getKyaRuntime);

async function world() {
  const kya = k2World();
  const mandateId = await kya.addMandate({ cap: 100000, per: 5000 });
  const runtime = { current: { services: { stores: kya.stores, verification: kya.verification } } };
  runtime.current.agentTrust = createTrustResolver({ getRuntime: () => runtime.current });
  const db = fakeQueryDb();
  const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, clock: kya.clock, getAgentTrust: gatewayResolver(() => runtime.current) });
  let n = 0;
  const payment = (over = {}) => {
    const { checkoutId: _id, ...e } = checkoutEvent({ eventId: `PCE-AGENT-${n++}`, ts: new Date(kya.clock()).toISOString(), runId: RUN, merchantId: MERCHANT, amount: { value: 12.34, currency: 'USD' }, ...over });
    return e;
  };
  /** One signed request, verified by KYA. */
  const request = async (over = {}) => { const c = await kya.checkout({ mandateId, amountCents: 1234, ...over }); await kya.verification.ingest(c.requestId, { event: c.event }); return c; };
  const publish = (value) => ingestion.ingest('payments.checkout', value);
  const handOver = async (c, over) => {
    const r = await handOffCheckout({ stores: kya.stores, publish: async (_topic, _key, value) => { await publish(value); }, requestId: c.requestId, event: payment(over), clock: kya.clock, sleep: async () => {} });
    return { ...r, score: db.tables.get('pay_scores')?.get(c.checkoutId)?.data };
  };
  const direct = async (c, over = {}, checkoutId = c.checkoutId) => { const r = await publish({ ...payment(over), checkoutId, agentRequestRef: c.requestId }); return { ...r, score: db.tables.get('pay_scores')?.get(checkoutId)?.data }; };
  /** What the same payment scores without a reference. */
  const plain = async () => { const own = fakeQueryDb(); await createPaymentsIngestion({ getDb: () => own, secret: TEST_KEY, log: () => {}, clock: kya.clock }).ingest('payments.checkout', { ...payment(), checkoutId: 'CHK-PLAIN' }); return own.tables.get('pay_scores').get('CHK-PLAIN').data; };
  return { kya, runtime, request, handOver, direct, plain };
}
const MISMATCH = { result: 'invalid', mandateCheck: 'not_checked', codes: ['agent_ref_mismatch'] };

describe('agent trust from KYA to the Payments score', () => {
  it('verified: value and band of the plain checkout, with the trust block', async () => {
    const w = await world(); const plain = await w.plain();
    const { status, score } = await w.handOver(await w.request());
    expect(status).toBe('submitted');
    expect([score.value, score.band, score.factors]).toEqual([plain.value, 'low', plain.factors]);
    expect(score.agentTrust).toEqual({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: expect.any(Number), operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'], featuresVersion: 'pay-agent-features-v1', weightsVersion: 'agent-weights-v0', baseValue: plain.value, baseBand: 'low' });
    expect(score.agentTrust.headroom).toBeGreaterThan(0.9);
    expect(score.inputsUnavailable).toEqual([]);
  });
  it.each([
    ['over the cap', { amountCents: 6000 }, { amount: { value: 60, currency: 'USD' } }, { result: 'invalid', mandateCheck: 'out_of_scope', codes: ['over_per_purchase_cap'] }],
    ['forged', { row: { verdict: 'invalid', codes: ['signature_invalid'], operatorId: null, agentId: null, mandateId: null, reservationId: null } }, {}, { result: 'invalid', mandateCheck: 'not_checked', codes: ['signature_invalid'] }]
  ])('%s: still taken while the policies are in shadow, at least high', async (_name, request, event, block) => {
    const w = await world();
    const { status, score } = await w.handOver(await w.request(request), event);
    expect(status).toBe('submitted');
    expect(score).toMatchObject({ band: 'high', floors: ['floor:kya_result:high', 'floor:kya_result:grey'], agentTrust: { ...block, baseBand: 'low' } });
    expect(score.value - score.agentTrust.baseValue).toBeGreaterThanOrEqual(40);
  });
  it('a valid reference on another checkout id, amount or merchant, published directly: at least high', async () => {
    for (const [over, otherId] of [[{}, true], [{ amount: { value: 12.35, currency: 'USD' } }, false], [{ merchantId: 'SLR-OTHERSHOP' }, false]]) {
      const w = await world(); const c = await w.request();
      const { status, score } = await w.direct(c, over, otherId ? checkoutIdFor(newRequestId()) : c.checkoutId);
      expect(status).toBe('ingested');
      expect(score).toMatchObject({ band: 'high', agentTrust: { ...MISMATCH, baseBand: 'low' }, inputsUnavailable: [] });
    }
  });
  it('the same reference used a second time, on another checkout', async () => {
    const w = await world(); const c = await w.request();
    expect((await w.handOver(c)).score.band).toBe('low');
    expect((await w.direct(c, {}, checkoutIdFor(newRequestId()))).score).toMatchObject({ band: 'high', agentTrust: MISMATCH });
  });
  it('KYA not started, without a resolver, with verification off, failing, or not knowing the request: unverified', async () => {
    const off = [
      (w) => { w.runtime.current = null; }, (w) => { w.runtime.current = { agentTrust: null }; }, (w) => { w.runtime.current.services.verification = null; },
      (w) => { w.kya.db.getById = async () => { throw new Error('down'); }; }
    ];
    for (const change of off) {
      const w = await world(); const c = await w.request(); change(w);
      expect((await w.direct(c)).score).toMatchObject({ band: 'grey', agentTrust: { result: 'unverified', codes: ['agent_trust_unavailable'], version: null }, inputsUnavailable: ['agent_trust'] });
    }
    const w = await world(); const requestId = newRequestId();
    expect((await w.direct({ requestId, checkoutId: checkoutIdFor(requestId) })).score).toMatchObject({ band: 'grey', inputsUnavailable: ['agent_trust'] });
  });
});
