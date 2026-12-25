// plan K3 Task 4 (note 1): the observer can never use up the time Payments waits for a trust answer, fail the answer or open the
// guard, however slow KYA's reads are. The real ingestion, resolver and observer on a fake clock.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fakeQueryDb } from '../../evaluation/shared/memory-query-db.js';
import { createPaymentsIngestion, AGENT_TRUST_TIMEOUT_MS } from '../../services/payments/ingestion.js';
import { checkoutEvent, TEST_KEY } from '../../services/payments/__tests__/helpers/events.js';
import { k3World } from '../../services/kya/__tests__/helpers/k3-world.js';
import { MERCHANT, RUN } from '../../services/kya/__tests__/helpers/k2-world.js';
import { ANSWER_BUDGET_MS, OBSERVE_WAIT_MS } from '../../services/kya/trust-resolver.js';
import { OBSERVE_TIMEOUT_MS } from '../../services/kya/behaviour/observer.js';

afterEach(() => vi.useRealTimers());
const never = () => new Promise(() => {});

describe('the time of a trust answer', () => {
  it('the bounds fit into what Payments waits', () => {
    expect(OBSERVE_WAIT_MS).toBe(OBSERVE_TIMEOUT_MS);
    expect(OBSERVE_WAIT_MS).toBeLessThanOrEqual(80);
    expect(ANSWER_BUDGET_MS).toBeLessThanOrEqual(AGENT_TRUST_TIMEOUT_MS - 50);
  });
  it.each([[0, 80], [100, 80], [150, 50], [199, 1], [230, 0]])('KYA\'s own reads take %i ms, the counters hang: answered %i ms later, with the K2 trust', async (readMs, waitMs) => {
    const w = await k3World({ slow: false, store: { addAndCount: never, count: never, sets: new Map() }, limits: { timeoutMs: 10000, maxInFlight: 1000, cap: 100, ttlSlackMinutes: 1 } });
    const checkouts = []; for (let i = 0; i < 6; i++) checkouts.push(await w.make({ amountCents: 1234 }));
    vi.useFakeTimers();
    const took = []; let first = true;
    const getById = w.db.getById.bind(w.db);
    w.db.getById = async (t, ...a) => { if (t === 'kya_verifications' && first) { first = false; await new Promise((r) => { setTimeout(r, readMs); }); } return getById(t, ...a); };
    const db = fakeQueryDb();
    const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, getAgentTrust: async (q) => { first = true; const t0 = performance.now(); const r = await w.resolver.resolve(q); took.push(performance.now() - t0); return r; } });
    for (const [i, c] of checkouts.entries()) {   // twice what opens the guard
      const work = ingestion.ingest('payments.checkout', checkoutEvent({ eventId: `PCE-B${i}`, checkoutId: c.checkoutId, agentRequestRef: c.requestId, ts: new Date(w.clock()).toISOString(), runId: RUN, merchantId: MERCHANT, amount: { value: 12.34, currency: 'USD' } }));
      await vi.advanceTimersByTimeAsync(AGENT_TRUST_TIMEOUT_MS - 1);
      expect((await work).status).toBe('ingested');
      const { agentTrust } = db.tables.get('pay_scores').get(c.checkoutId).data;
      expect(agentTrust).toMatchObject({ result: 'verified', weightsVersion: 'agent-weights-v0' });
      expect(agentTrust).not.toHaveProperty('behaviourRisk');
    }
    expect(took).toHaveLength(6);
    for (const ms of took) expect(Math.abs(ms - readMs - waitMs)).toBeLessThanOrEqual(1);
    expect(ingestion.trustGuard).toMatchObject({ failures: 0, openUntil: null, pending: 0 });
    expect(ingestion.stats).toMatchObject({ agentTrustUnavailable: 0, agentTrustTimeouts: 0, failed: 0, retried: 0 });
  });
  it('in time: the numbers are in the score', async () => {
    const w = await k3World(); const c = await w.make({ amountCents: 1234 }); const db = fakeQueryDb();
    const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, getAgentTrust: (q) => w.resolver.resolve(q) });
    await ingestion.ingest('payments.checkout', checkoutEvent({ checkoutId: c.checkoutId, agentRequestRef: c.requestId, ts: new Date(w.clock()).toISOString(), runId: RUN, merchantId: MERCHANT, amount: { value: 12.34, currency: 'USD' } }));
    expect(db.tables.get('pay_scores').get(c.checkoutId).data.agentTrust).toMatchObject({ behaviourRisk: expect.any(Number), operatorReputation: 0, weightsVersion: 'agent-weights-v1' });
    expect(JSON.stringify([w.behaviour(), [...w.store.sets]])).not.toMatch(/cfp_|dvk_|adr_|990001|SLR-/);
  });
});
