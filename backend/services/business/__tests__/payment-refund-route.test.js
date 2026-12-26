// Buyer risk B1, points 7 and 8: a refund needs the admin token, stays within the amount paid, and is paid once.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

vi.hoisted(() => { process.env.SAFETY_ADMIN_TOKEN = 'admin-token-for-tests'; });
const state = vi.hoisted(() => ({ tables: new Map(), failing: null, hang: null, asText: false }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
const pause = () => new Promise(r => setTimeout(r, 2));
const db = {
  getAll: async (t) => { await pause(); if (state.failing === `read ${t}`) throw new Error('down'); return [...table(t).values()].map(data => ({ data: structuredClone(data) })); },
  getById: async (t, _k, id) => { await pause(); return table(t).has(id) ? { data: state.asText ? JSON.stringify(table(t).get(id)) : structuredClone(table(t).get(id)) } : null; },
  insert: async (t, _k, id, data) => { await pause(); await state.hang; table(t).set(id, data); return { changes: 1 }; },
  update: async (t, _k, id, data) => { await pause(); if (state.failing === `write ${t}`) throw new Error('down'); if (!table(t).has(id)) return { changes: 0 }; table(t).set(id, data); return { changes: 1 }; },
};
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => db }));
const { default: router } = await import('../payment-processing-workflow/index.js');

let server, base;
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
const payment = (fields = {}) => table('workflow_payments').set('PAY-1', { paymentId: 'PAY-1', sellerId: 'SLR-1', amount: 100.1, currency: 'USD', status: 'CAPTURED', ...fields });
beforeEach(() => { state.tables.clear(); state.failing = null; state.hang = null; state.asText = false; payment(); });
async function refund(body, { id = 'PAY-1', token = 'admin-token-for-tests' } = {}) {
  const r = await fetch(`${base}/${id}/refund`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { 'x-safety-admin-token': token }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: r.status, ...(await r.json()) };
}
const stored = () => table('workflow_payments').get('PAY-1');
const paidBack = () => [...table('refunds').values()].reduce((sum, r) => sum + r.refundAmount, 0);

describe('POST /:paymentId/refund', () => {
  it('needs the admin token', async () => {
    for (const token of [null, 'wrong']) expect((await refund({}, { token })).status).toBe(401);
    expect([stored().status, table('refunds').size]).toEqual(['CAPTURED', 0]);
  });

  it('without an amount it gives back everything, once', async () => {
    expect(await refund(undefined)).toMatchObject({ status: 200, data: { status: 'REFUNDED', refundAmount: 100.1 } });
    expect((await refund({})).status).toBe(409);
    expect((await refund({ alreadyRefunded: 100.1, amount: 1 })).status).toBe(409);
    expect(paidBack()).toBe(100.1);
  });

  it('two requests at the same time are paid once, in full and in part', async () => {
    expect((await Promise.all([refund({}), refund({}), refund({})])).map(r => r.status).sort()).toEqual([200, 409, 409]);
    expect(paidBack()).toBe(100.1);
    state.tables.clear(); payment();
    expect((await Promise.all([refund({ amount: 10 }), refund({ amount: 10 })])).map(r => r.status).sort()).toEqual([200, 409]);
    expect(paidBack()).toBe(10);
  });

  it('parts add up to the amount paid and not above it', async () => {
    expect((await refund({ amount: 100.11 }))).toMatchObject({ status: 400, error: 'At most 100.1 can be refunded' });
    expect(await refund({ amount: 40.05 })).toMatchObject({ status: 200, data: { status: 'CAPTURED', refundedTotal: 40.05 } });
    expect((await refund({ amount: 5 })).error).toMatch(/already refunded.*alreadyRefunded: 40.05/);
    expect((await refund({ amount: 60.06, alreadyRefunded: 40.05 })).status).toBe(400);
    expect(await refund({ amount: 60.05, alreadyRefunded: 40.05 })).toMatchObject({ status: 200, data: { status: 'REFUNDED', refundedTotal: 100.1 } });
    expect(stored()).toMatchObject({ status: 'REFUNDED', refundedTotal: 100.1 });
  });

  it.each([[0], [-5], ['abc'], [[5]], [{}], [true], [''], [0.001]])('the amount %j is refused and is not read as "all"', async (amount) => {
    expect((await refund({ amount })).status).toBe(400);
    expect([stored().status, table('refunds').size]).toEqual(['CAPTURED', 0]);
  });

  it.each([['PENDING', 409], ['REFUNDED', 409], ['CHARGEDBACK', 409], [undefined, 409], ['CAPTURED', 200], ['HELD', 200], ['RELEASED', 200]])('a payment in status %s answers %i', async (status, code) => {
    payment({ status });
    expect((await refund({})).status).toBe(code);
  });

  it('counts earlier refunds of the records; when they cannot be read, nothing is refunded', async () => {
    table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 100 });
    expect((await refund({ amount: 1, alreadyRefunded: 100 })).status).toBe(400);
    state.failing = 'read refunds';
    expect((await refund({ amount: 0.1, alreadyRefunded: 100 })).status).toBe(500);
    expect(table('refunds').size).toBe(1);
  });

  it('a write that fails in between does not allow a second refund', async () => {
    state.failing = 'write workflow_payments';
    expect((await refund({})).status).toBe(500);
    state.failing = null;
    expect((await refund({})).status).toBe(409);
    expect(paidBack()).toBe(100.1);
  });

  it('an unknown payment is 404, a payment without an amount 409; a stored text is read', async () => {
    expect((await refund({}, { id: 'PAY-9' })).status).toBe(404);
    payment({ amount: 'much' });
    expect((await refund({})).status).toBe(409);
    payment(); state.asText = true;
    expect((await refund({})).status).toBe(200);
  });

  it.each([['60'], ['much'], [null], [undefined], [-60], [{}]])('an earlier refund with the amount %j is unreadable: nothing is refunded (review)', async (refundAmount) => {
    table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount });
    expect(await refund({ amount: 50 })).toMatchObject({ status: 409, error: expect.stringMatching(/earlier refund/) });
    expect(table('refunds').size).toBe(1);
  });
  it.each([[{ refundedTotal: '60' }], [{ refundedTotal: 'x' }], [{ refundAmount: '60' }], [{ refundedTotal: -1 }]])('nor when the payment says %j (review)', async (fields) => {
    payment(fields);
    expect((await refund({ amount: 50 })).status).toBe(409);
    expect(table('refunds').size).toBe(0);
  });
  it('a differing currency is refused, in the request and in earlier refunds (review)', async () => {
    expect(await refund({ amount: 5, currency: 'EUR' })).toMatchObject({ status: 400, error: expect.stringMatching(/USD/) });
    expect((await refund({ amount: 5, currency: 7 })).status).toBe(400);
    table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 10, currency: 'EUR' });
    expect((await refund({ amount: 5, alreadyRefunded: 10 })).status).toBe(409);
    table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 10, currency: 'usd' });
    expect((await refund({ amount: 5, alreadyRefunded: 10, currency: 'USD' })).status).toBe(200);
  });
  it('an earlier refund under the same number in another spelling is unclear (review)', async () => {
    table('refunds').set('REF-0', { paymentId: 'pay-1', refundAmount: 10 });
    expect((await refund({ amount: 5 })).status).toBe(409);
  });
  it('the higher of the two sums counts, whichever it is (B-9)', async () => {
    payment({ refundedTotal: 90 }); table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 20 });
    expect((await refund({ amount: 11, alreadyRefunded: 90 })).status).toBe(400);
    payment({ refundedTotal: 20 }); table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 90 });
    expect((await refund({ amount: 11, alreadyRefunded: 90 })).status).toBe(400);
  });
  it('when there may be more refunds than were read, nothing is refunded (B-9)', async () => {
    const spy = vi.spyOn(db, 'getAll').mockImplementation(async (_t, limit) => Array(limit).fill({ data: { paymentId: 'PAY-2', refundAmount: 1 } }));
    try { expect((await refund({ amount: 5 })).status).toBe(503); } finally { spy.mockRestore(); }
  });

  it('a write that hangs keeps the lock: it and the waiting requests answer 503, and nothing is paid twice (R-1)', async () => {
    process.env.BUYER_DB_TIMEOUT_MS = '60'; let go; state.hang = new Promise(r => { go = r; });
    try {
      const first = refund({ amount: 60 });
      await new Promise(r => setTimeout(r, 20));
      const answers = await Promise.all([first, refund({ amount: 60 }), refund({ amount: 60 })]);
      expect(answers.map(a => a.status)).toEqual([503, 503, 503]);
      expect(answers[0].error).toMatch(/may still be paid/); expect(answers[1].error).toMatch(/Nothing was refunded/);
      expect((await refund({ amount: 60 })).status).toBe(503);
      go(); await new Promise(r => setTimeout(r, 60));
      expect([paidBack(), stored().refundedTotal]).toEqual([60, 60]);        // those that waited are not carried out later
      expect((await refund({ amount: 40, alreadyRefunded: 60 })).status).toBe(200);
    } finally { go(); delete process.env.BUYER_DB_TIMEOUT_MS; }
  });
  it('when the earlier refunds are read too late, nothing is paid after the 503 (R-1)', async () => {
    process.env.BUYER_DB_TIMEOUT_MS = '30'; const real = db.getAll;
    const spy = vi.spyOn(db, 'getAll').mockImplementationOnce(async (...a) => { await new Promise(r => setTimeout(r, 80)); return real(...a); });
    try { expect((await refund({ amount: 5 })).status).toBe(503); await new Promise(r => setTimeout(r, 90)); expect(paidBack()).toBe(0); } finally { spy.mockRestore(); delete process.env.BUYER_DB_TIMEOUT_MS; }
    expect((await refund({ amount: 5 })).status).toBe(200);
  });
  it('a payment that names no currency: earlier refunds without one count, one with a currency is refused in plain words (review)', async () => {
    payment({ currency: undefined }); table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 10 });
    expect((await refund({ amount: 5, alreadyRefunded: 10 })).status).toBe(200);
    payment({ currency: undefined }); table('refunds').clear(); table('refunds').set('REF-0', { paymentId: 'PAY-1', refundAmount: 10, currency: 'EUR' });
    expect(await refund({ amount: 5, alreadyRefunded: 10 })).toMatchObject({ status: 409, error: expect.stringMatching(/The payment names no currency, but an earlier refund is in EUR/) });
  });
  it.each([[10.005], ['10.005']])('the amount %j has more than two decimals and is refused (review)', async (amount) => {
    expect((await refund({ amount })).status).toBe(400);
    expect(table('refunds').size).toBe(0);
  });
});
