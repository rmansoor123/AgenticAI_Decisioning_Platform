// Plan P3 ruling 1: migration 028 creates financial_ledger, which activates the open ledger mutation routes; they now need
// the admin token (they never worked before, so nothing working regresses). Reads stay open.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current, initializeDb: async () => 'postgres', getDbBackendType: () => 'postgres' }));
const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
const { default: router } = await import('../api/financial-routes.js');
const { MANAGED_TYPES, getLedger } = await import('../services/ledger.js');

const TOKEN = 'ledger-routes-token';
let server, base;
beforeAll(() => {
  dbRef.current = fakeQueryDb();
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/fp', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/fp`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: JSON.stringify(body) });

describe('ledger mutation routes', () => {
  it.each(['/ledger/record', '/ledger/reverse', '/ledger/hold', '/ledger/release'])('%s needs the admin token', async (path) => {
    expect((await post(path, { type: 'ADJUSTMENT', amount: 5 })).status).toBe(401);
    expect((await post(path, { type: 'ADJUSTMENT', amount: 5 }, 'wrong')).status).toBe(401);
    expect(dbRef.current.tables.get('financial_ledger')?.size ?? 0).toBe(0);
  });
  it('with the token a record lands (the gate is the only change); reads stay open', async () => {
    const r = await post('/ledger/record', { type: 'ADJUSTMENT', amount: 5 }, TOKEN);
    expect(r.status).toBe(200);
    expect(dbRef.current.tables.get('financial_ledger').size).toBe(2);
    expect((await fetch(`${base}/ledger/types`)).status).toBe(200);
  });
  // The rows of the operator reserve name reviewers and runs in their metadata, on both legs (plan K4, final review M1).
  it('the open reads give every row as stored, but those of the operator reserve without their metadata', async () => {
    dbRef.current = fakeQueryDb(); const ledger = getLedger();
    const metadata = { source: 'kya', reviewerId: 'REVIEWER-1', runId: 'KSIM-1', keyId: 'KEY-1' };
    for (const [i, type] of MANAGED_TYPES.entries()) await ledger.recordWithId({ type, sellerId: 'krv_x', amount: 5, reference: 'r', metadata }, { entryId: `LED-KLG-${'ABC'[i].repeat(16)}`, timestamp: `2026-12-24T12:00:0${i}.000Z` });
    for (const type of ['RESERVE_HOLD', 'DISPUTE_LOSS', 'CHARGEBACK']) await ledger.record({ type, sellerId: 'krv_x', amount: 5, metadata: { reason: 'kept' } });
    const stored = await ledger.getSellerLedger('krv_x', 50); expect(stored).toHaveLength(12);
    const expected = stored.map((r) => { if (!MANAGED_TYPES.includes(r.transactionType)) return r; const { metadata: _dropped, ...rest } = r; return rest; });
    for (const path of ['/ledger/krv_x/entries', '/ledger/krv_x']) {
      const text = await (await fetch(base + path)).text();
      expect(text).toBe(JSON.stringify({ success: true, data: expected })); expect(text).not.toMatch(/REVIEWER-1|KSIM-1|KEY-1/); expect(text.match(/"reason":"kept"/g)).toHaveLength(6);
    }
    expect((await ledger.getSellerLedger('krv_x', 50)).filter(r => r.metadata?.reviewerId)).toHaveLength(6);   // what is stored is unchanged
  });
});
