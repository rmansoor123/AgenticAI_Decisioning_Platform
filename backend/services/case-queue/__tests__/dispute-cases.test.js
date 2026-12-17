// Plan P3 ruling 12: payments dispute cases are admin-gated like account_security cases; without the token the list and
// single reads drop ids, amounts, reason and deadline and keep the day only; the generic status / assign routes refuse them
// (409 dispute_case_managed); notes are merged into a fresh read (amendment A4: the route's first read is stale).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const rows = new Map();
const reads = [];   // queued getById answers (A4): each read of the queue answers the next queued row, then the live map
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async () => [...rows.values()].map(data => ({ data })),
    getById: async (_t, _pk, id) => {
      if (reads.length) return { data: structuredClone(reads.shift()) };
      return rows.has(id) ? { data: structuredClone(rows.get(id)) } : null;
    },
    update: async (_t, _pk, id, data) => { rows.set(id, structuredClone(data)); },
    insert: async (_t, _pk, id, data) => { rows.set(id, structuredClone(data)); }
  }
}));
const { default: router } = await import('../index.js');
const TOKEN = 'dispute-case-token';
const ID = 'CASE-PAY-ABCDEFGHIJKL';
let server, base;
beforeAll(() => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/api/cases', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/cases`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
beforeEach(() => { reads.length = 0; rows.clear(); rows.set(ID, { caseId: ID, type: 'payments_dispute', checkpoint: 'PAYMENTS_DISPUTE', priority: 'HIGH', status: 'OPEN', sellerId: null, entityId: 'PDS-abcdefghijabcdefghij', disputeId: 'PDS-abcdefghijabcdefghij', checkoutId: 'CHK-TEST-000001', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', amount: 49.99, dueAt: '2026-12-20T12:20:00.000Z', resolution: null, attention: 'posting_refused:over_amount', attentionCodes: ['posting_refused:over_amount'], runId: 'PSIM-TEST', simulated: true, createdAt: '2026-12-20T12:00:31.000Z', updatedAt: '2026-12-20T12:00:31.000Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('payments_dispute cases', () => {
  it('open reads drop ids, amounts, reason, deadline and run; times keep the day; the admin read keeps them', async () => {
    const list = (await (await send('GET', '/')).json()).data.find(c => c.caseId === ID);
    const one = (await (await send('GET', `/${ID}`)).json()).data;
    for (const v of [list, one]) {
      for (const k of ['entityId', 'disputeId', 'checkoutId', 'merchantId', 'reasonCategory', 'amount', 'dueAt', 'runId', 'resolution', 'attention', 'attentionCodes']) expect(v, k).not.toHaveProperty(k);
      expect(v).toMatchObject({ redacted: true, type: 'payments_dispute', priority: 'HIGH', status: 'OPEN', createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' });
    }
    expect(JSON.stringify(list)).not.toMatch(/PDS-|CHK-|SLR-|PSIM-|49\.99/);
    const admin = (await (await send('GET', `/${ID}`, undefined, TOKEN)).json()).data;
    expect(admin).toMatchObject({ disputeId: 'PDS-abcdefghijabcdefghij', checkoutId: 'CHK-TEST-000001', amount: 49.99, attention: 'posting_refused:over_amount' });
    expect(admin.redacted).toBeUndefined();
  });
  it('status and assign: 401 without the token, 409 dispute_case_managed with it (disputes move only through the disputes API)', async () => {
    expect((await send('PATCH', `/${ID}/status`, { status: 'RESOLVED' })).status).toBe(401);
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' })).status).toBe(401);
    const s = await send('PATCH', `/${ID}/status`, { status: 'RESOLVED' }, TOKEN);
    expect(s.status).toBe(409);
    expect((await s.json()).error).toBe('dispute_case_managed');
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' }, TOKEN)).status).toBe(409);
    expect(rows.get(ID).status).toBe('OPEN');
    expect(rows.get(ID).assignee).toBeUndefined();
  });
  it('notes need the token and merge into the latest row (the first read is stale, the second carries a service update)', async () => {
    expect((await send('POST', `/${ID}/notes`, { author: 'ana', text: 'asked for delivery proof' })).status).toBe(401);
    const stale = structuredClone(rows.get(ID));
    const critical = { ...stale, priority: 'CRITICAL' };   // a service update between the route's two reads
    rows.set(ID, critical);
    reads.push(stale, critical);
    expect((await send('POST', `/${ID}/notes`, { author: 'ana', text: 'asked for delivery proof' }, TOKEN)).status).toBe(200);
    expect(reads).toHaveLength(0);   // both queued reads were consumed: the route read twice
    expect(rows.get(ID)).toMatchObject({ priority: 'CRITICAL', notes: [expect.objectContaining({ author: 'ana' })] });
  });
});
