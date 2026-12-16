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
