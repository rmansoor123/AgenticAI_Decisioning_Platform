// Final review I3: payments CHECKOUT_SCORED rows are keyed by merchantId (domain 'payments'), never by sellerId, so the
// existing seller-level agent tools (they filter risk_events by `sellerId` only, with no domain check) cannot read simulated
// buyer fraud at a merchant as that merchant's own violations. Tested against the agents' REAL tool handlers, with the
// database module stubbed (no Postgres). Risk-profile wiring of payments events is deferred to P2.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rows = [];
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: vi.fn(async (table) => (table === 'risk_events' ? rows.map(data => ({ data })) : [])),
    getById: vi.fn(async () => null),
    query: vi.fn(async () => []),
    insert: vi.fn(async () => null),
    update: vi.fn(async () => null),
    count: vi.fn(async () => 0)
  }
}));

const { riskEventRow } = await import('../risk-events.js');
const { PolicyEnforcementAgent } = await import('../../../agents/specialized/policy-enforcement-agent.js');
const { CrossDomainCorrelationAgent } = await import('../../../agents/specialized/cross-domain-agent.js');

const MERCHANT = 'SLR-PAYSUBJ';
const now = new Date().toISOString();
const checkout = (i) => ({ checkoutId: `CHK-S-00000${i}`, ts: now, runId: 'PSIM-S', simulated: true, merchantId: MERCHANT });
const payRow = (i) => riskEventRow(`RE-PAY-${'abcdefghijklmnop'.slice(i, i + 1).repeat(16)}`, checkout(i), { value: 90, band: 'critical', weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });
const sellerRow = (i) => ({ eventId: `RE-SELLER-${i}`, sellerId: MERCHANT, domain: 'listing', eventType: 'LISTING_FLAGGED', riskScore: 90, createdAt: now });

const policy = new PolicyEnforcementAgent();
const cross = new CrossDomainCorrelationAgent();
const run = (agent, tool, params) => agent.tools.get(tool).handler(params);

async function readings() {
  return {
    repeat: (await run(policy, 'check_repeat_offender', { sellerId: MERCHANT })).data.totalViolations,
    correlation: (await run(policy, 'check_cross_service_correlation', { sellerId: MERCHANT })).data.totalViolations,
    timeline: (await run(cross, 'get_seller_timeline', { sellerId: MERCHANT })).data.eventCount,
    velocity: (await run(cross, 'get_domain_velocity', { sellerId: MERCHANT })).data
  };
}

describe('payments risk events subject (I3)', () => {
  beforeEach(() => { rows.length = 0; });

  it('a payments row carries merchantId and domain payments, and no seller key', () => {
    const r = payRow(1);
    expect(r).toMatchObject({ merchantId: MERCHANT, domain: 'payments', eventType: 'CHECKOUT_SCORED', riskScore: 90 });
    expect(Object.keys(r)).not.toContain('sellerId');
    expect(Object.keys(r)).not.toContain('seller_id');
    expect(JSON.stringify(r)).not.toMatch(/seller/i);
  });

  it('the seller-level tools of policy-enforcement-agent and cross-domain-agent do not count payments rows', async () => {
    for (let i = 1; i <= 4; i++) rows.push(payRow(i));
    const r = await readings();
    expect(r.repeat).toBe(0);
    expect(r.correlation).toBe(0);
    expect(r.timeline).toBe(0);
    expect(JSON.stringify(r.velocity)).not.toMatch(/payments/);
  });

  it('is not vacuous: the same tools DO count seller-keyed rows of the same merchant id', async () => {
    for (let i = 1; i <= 4; i++) { rows.push(sellerRow(i)); rows.push(payRow(i)); }
    const r = await readings();
    expect(r.repeat).toBe(4);
    expect(r.correlation).toBe(4);
    expect(r.timeline).toBe(4);
  });
});

describe('P2 writes no new kind of risk event (plan P2 ruling 19)', () => {
  it('the executor at every mode writes no risk_events row and no seller key; the seller-level tools still count zero', async () => {
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const { PaymentsExecutor } = await import('../executor.js');
    const { PAYMENTS_POLICIES } = await import('../policies/payments-pack.js');
    const { ACTIONS_V1 } = await import('./helpers/actions-v1.js');
    const dbs = [];
    for (const mode of ['shadow', 'flag', 'escalate', 'block']) {
      const db = fakeQueryDb();
      dbs.push(db);
      const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => ({ get: (id) => ({ ...PAYMENTS_POLICIES.find(p => p.policyId === id), mode }) }), getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
      for (const band of ['grey', 'high', 'critical']) await ex.decide({ checkout: { checkoutId: `CHK-S-${band}`, ts: now, amount: 20, merchantId: MERCHANT, deviceKey: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-S', simulated: true }, score: { value: 70, band }, band, raw: { device_cards_h24: 9 } });
      expect(db.tables.has('risk_events')).toBe(false);
      expect(JSON.stringify([...db.tables.values()].flatMap(t => [...t.values()]))).not.toMatch(/sellerId|SLR-PAYSUBJ/);
    }
    // A2 (not vacuous): the seller tools read every row the executor wrote at every mode, next to real payments risk rows
    expect(dbs.every(db => (db.tables.get('pay_actions')?.size ?? 0) > 0)).toBe(true);
    expect(dbs.some(db => (db.tables.get('pay_holds')?.size ?? 0) > 0)).toBe(true);
    rows.length = 0;
    for (let i = 1; i <= 4; i++) rows.push(payRow(i));
    for (const db of dbs) for (const t of db.tables.values()) for (const { data } of t.values()) rows.push(data);
    expect(rows.length).toBeGreaterThan(4);
    const r = await readings();
    expect([r.repeat, r.correlation, r.timeline]).toEqual([0, 0, 0]);
  });
});
describe('P3 dispute and loss risk events stay merchant-keyed (plan P3 ruling 11)', () => {
  it('DISPUTE_LOST and LOSS_POSTED rows carry merchantId, no seller key, and the seller-level tools count zero', async () => {
    const { disputeRiskEventRow } = await import('../disputes/risk-events.js');
    const at = now;
    const lost = disputeRiskEventRow('DISPUTE_LOST', { ref: 'PDS-a', merchantId: MERCHANT, at, runId: 'PSIM-S', simulated: true, metadata: { disputeId: 'PDS-a', reasonCategory: 'fraud', amountUsd: 10, decidedBy: 'deadline_missed', extra: 'dropped' } });
    const posted = disputeRiskEventRow('LOSS_POSTED', { ref: 'PLS-a', merchantId: MERCHANT, at, runId: 'PSIM-S', simulated: true, metadata: { lossId: 'PLS-a', source: 'chargeback_lost', basis: 'deadline_missed', amountUsd: 10, reasonCategory: 'fraud' } });
    for (const r of [lost, posted]) {
      expect(r).toMatchObject({ merchantId: MERCHANT, domain: 'payments', riskScore: null });
      expect(Object.keys(r)).not.toContain('sellerId');
    }
    expect(lost.metadata).toEqual({ disputeId: 'PDS-a', reasonCategory: 'fraud', amountUsd: 10, decidedBy: 'deadline_missed' });
    rows.length = 0;
    rows.push(lost, posted);
    const r = await readings();
    expect([r.repeat, r.correlation, r.timeline]).toEqual([0, 0, 0]);
  });
});
