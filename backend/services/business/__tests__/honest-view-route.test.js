// seller plan S1 Task 6: GET /sellers/:sellerId/honest-assessment on the real router, with a stubbed database.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';

const db = vi.hoisted(() => ({ rows: {}, asked: [], error: null }));
vi.mock('../../../shared/common/database.js', () => ({ db_ops: { getById: async (...a) => { db.asked.push(a); if (db.error) throw db.error; return db.rows[a[2]] ?? null; } } }));
vi.mock('../../../agents/index.js', () => ({ sellerOnboarding: { tools: new Map() } }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../seller-onboarding/test-connections.js', () => ({ createTestSellersWithConnections: async () => [] }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: () => {} }));
const outside = vi.hoisted(() => ({ viewOf: null, asked: [] }));
vi.mock('../../seller-risk/verification/boot.js', async (original) => {
  const real = await original();
  return { ...real, sellerVerification: { ...real.sellerVerification, viewOf: (seller) => (outside.viewOf ?? real.sellerVerification.viewOf)(seller) } };
});
const { assessSeller } = await import('../../seller-risk/assess.js');
const { checkResult } = await import('../../seller-risk/checks/result.js');
const { default: router } = await import('../seller-onboarding/index.js');

let server; let base;
beforeAll(() => { server = express().use(router).listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
const read = async (id) => { const r = await fetch(`${base}/sellers/${encodeURIComponent(id)}/honest-assessment`); return { status: r.status, body: await r.json() }; };
const AT = '2026-12-25T12:00:00.000Z';
const PRESENT = { decision: 'APPROVE', riskScore: 20, evaluatedAt: AT };

describe('GET /sellers/:sellerId/honest-assessment', () => {
  it('answers with the view and nothing else of the seller', async () => {
    db.rows['SLR 1'] = { data: { status: 'BLOCKED', email: 'ann@example.com', onboardingRiskAssessment: { ...PRESENT, reasoning: 'r' } } };
    expect(await read('SLR 1')).toEqual({ status: 200, body: { success: true, data: { status: 'BLOCKED', present: PRESENT, honest: null } } });
    expect(db.asked.at(-1)).toEqual(['sellers', 'seller_id', 'SLR 1']);
  });
  it('a stored assessment that cannot be read is no error', async () => {
    db.rows.B = { data: { onboardingRiskAssessment: PRESENT, honestAssessment: { action: 'x' } } };
    expect(await read('B')).toEqual({ status: 200, body: { success: true, data: { status: 'unknown', present: PRESENT, honest: null, unreadable: true } } });
  });
  it('an answer of an outside check counts only for the details stated now, and only with the key', async () => {
    const seller = { sellerId: 'V', name: 'Ann Invented', routingNumber: '110000000', accountNumber: '1111222233' }, hashKey = 'ab'.repeat(32);
    const verified = [checkResult({ check: 'bank', outcome: 'confirmed', reason: 'verified', basis: 'provider', source: 'plaid', simulated: false, checkedAt: AT, facts: { ownershipMatch: true } })];
    const honestAssessment = await assessSeller({ sellerData: seller, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => Date.parse(AT), verified, hashKey });
    const bank = async (data) => { db.rows.V = { data: { ...data, honestAssessment } }; return (await read('V')).body.data.honest.checks.find(c => c.check === 'bank').outcome; };
    vi.stubEnv('PAYMENTS_HASH_KEY', '');
    expect(await bank(seller)).toBe('unknown');
    vi.stubEnv('PAYMENTS_HASH_KEY', hashKey);
    expect(await bank(seller)).toBe('confirmed');
    expect(await bank({ ...seller, accountNumber: '9999' })).toBe('unknown');
    vi.unstubAllEnvs();
  });
  it('the outside checks stand beside it when there is something to say, and are asked for by the id of the row', async () => {
    db.rows.O = { data: { onboardingRiskAssessment: PRESENT } };
    outside.viewOf = async (seller) => { outside.asked.push(seller.sellerId); return { state: 'unavailable', checks: [] }; };
    const { data } = (await read('O')).body;
    expect(data).toEqual({ status: 'unknown', present: PRESENT, honest: null, verification: { state: 'unavailable', checks: [] } });
    expect(outside.asked).toEqual(['O']);
    outside.viewOf = null;
    expect((await read('O')).body.data).toEqual({ status: 'unknown', present: PRESENT, honest: null });
  });
  it('404 for an unknown seller', async () => {
    expect(await read('NONE')).toEqual({ status: 404, body: { success: false, error: 'Seller not found' } });
  });
  it('a failed read is a 500 without the words of the database', async () => {
    db.error = new Error('value ann@example.com');
    expect(await read('B')).toEqual({ status: 500, body: { success: false, error: 'The seller could not be read.' } });
    db.error = null;
  });
});
