// Plan P3 ruling 1: migration 028 creates financial_ledger, which activates the open ledger mutation routes; they now need
// the admin token (they never worked before, so nothing working regresses). Reads stay open.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current, initializeDb: async () => 'postgres', getDbBackendType: () => 'postgres' }));
const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
const { default: router } = await import('../api/financial-routes.js');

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
});
