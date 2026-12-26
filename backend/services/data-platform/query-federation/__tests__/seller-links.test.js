// seller plan S2: the data platform gives out whole sellers, but not the links between them. Asked through the real routes; an answer must be
// byte for byte the one for the same seller without the field.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const tables = vi.hoisted(() => ({ rows: {} }));
vi.mock('../../../../shared/common/database.js', () => ({ db_ops: {
  getAll: async (table, limit) => (tables.rows[table] ?? []).slice(0, limit).map(data => ({ data })),
  getById: async (table, key, id) => { const data = tables.rows[table]?.find(r => r[key === 'seller_id' ? 'sellerId' : 'transactionId'] === id); return data ? { data } : null; },
  count: async (table) => (tables.rows[table] ?? []).length,
} }));
const { default: router, executeQuery } = await import('../index.js');

let server, base;
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
const ask = async (path, body) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return `${r.status} ${await r.text()}`.replace(/QRY-\w+/, 'QRY').replace(/"executionTimeMs":\d+/, '"executionTimeMs":0');
};

const LINKS = { version: 'seller-links-v1', blocked: 'linked_to_blocked', links: [{ sellerId: 'SLR-OTHER', kinds: ['taxId'] }] };
const SELLER = { sellerId: 'SLR1', businessName: 'Bluebird Toys', status: 'ACTIVE', simulated: true, honestAssessment: { version: 'seller-honest-v2', action: 'REVIEW' }, updatedAt: '2026-01-01' };
const { updatedAt, ...START } = SELLER;
const store = (linked) => {
  tables.rows = {
    sellers: [linked === undefined ? SELLER : { ...START, linkAssessment: linked, updatedAt }, { sellerId: 'SLR2', status: 'BLOCKED' }],
    transactions: [{ transactionId: 'T1', sellerId: 'SLR1', amount: 5, mlScores: { a: 1 } }],
    payouts: [{ payoutId: 'P1', sellerId: 'SLR1', amount: 3, status: 'COMPLETED' }],
  };
};
beforeEach(() => store(LINKS));

const PLAYGROUND = [
  { entity: 'seller', entityId: 'SLR1' }, { entity: 'transaction', entityId: 'T1' },
  { entity: 'seller', entityId: 'SLR1', features: ['profile', 'linkAssessment', 'profile.linkAssessment'] },
  { entity: 'transaction', entityId: 'T1', features: ['seller', 'linkAssessment'] },
  { entity: 'seller', entityId: 'NOBODY' }, { entity: 'other' },
];
const SQL = [
  'SELECT * FROM sellers', 'SELECT linkAssessment FROM sellers ORDER BY linkAssessment', "SELECT * FROM sellers WHERE status = 'ACTIVE'",
  "SELECT * FROM sellers WHERE link_assessment = '[object Object]'", 'SELECT * FROM transactions', 'SELECT 1',
];

describe('the links of a seller are in no answer', () => {
  it('POST /playground: the seller without the field, everything else as before', async () => {
    for (const body of PLAYGROUND) {
      const got = [];
      for (const linked of [undefined, LINKS, null, 'SLR-OTHER']) { store(linked); got.push(await ask('/playground', body)); }
      expect([body, ...got]).toEqual([body, got[0], got[0], got[0], got[0]]);
      expect(got[0]).toMatch(/^200 /);
    }
    expect(JSON.parse((await ask('/playground', PLAYGROUND[0])).slice(4)).data.profile).toEqual(SELLER);
    expect(JSON.parse((await ask('/playground', PLAYGROUND[3])).slice(4)).data).toEqual({ seller: SELLER });
  });
  it('POST /query and what it computes, also when it is asked for by the field', async () => {
    for (const sql of SQL) {
      const got = [], rows = [];
      for (const linked of [undefined, LINKS, null, 'SLR-OTHER', '[object Object]']) {
        store(linked);
        got.push(await ask('/query', { sql }));
        rows.push(JSON.stringify(await executeQuery(sql, undefined, 100)));
      }
      for (const list of [got, rows]) expect([sql, new Set(list).size]).toEqual([sql, 1]);
      expect(got[0]).toMatch(/^200 /);
    }
    store(LINKS);
    expect(await executeQuery(SQL[0], undefined, 100)).toEqual([SELLER, { sellerId: 'SLR2', status: 'BLOCKED' }]);
    expect(await executeQuery(SQL[3], undefined, 100)).toEqual([]);
    expect(tables.rows.sellers[0].linkAssessment).toBe(LINKS);
  });
});
