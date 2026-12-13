// Plan ATO-3 ruling 2: recovery cases move only through the recovery API (generic status/assign answer 409 even with the
// admin token) and lose their recovery data without the token. Notes stay allowed and merge only `notes` (F-m6).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const rows = new Map();
const hooks = { afterGetById: null };
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async () => [...rows.values()].map(data => ({ data })),
    getById: async (_t, _pk, id) => {
      const out = rows.has(id) ? { data: structuredClone(rows.get(id)) } : null;
      if (hooks.afterGetById) { const h = hooks.afterGetById; hooks.afterGetById = null; h(id); }
      return out;
    },
    update: async (_t, _pk, id, data) => { rows.set(id, structuredClone(data)); },
    insert: async (_t, _pk, id, data) => { rows.set(id, structuredClone(data)); }
  }
}));
const { default: router } = await import('../index.js');
const TOKEN = 'ato3-case-token';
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
const ID = 'CASE-ATO-0123456789AB';
beforeEach(() => { hooks.afterGetById = null; rows.clear(); rows.set(ID, { caseId: ID, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', priority: 'HIGH', sellerId: 'SLR-C1', firstReviewer: 'alice', reviewers: ['alice'], recovery: { step: 'FROZEN', history: [] }, resolution: null, sourceCaseId: 'CASE-ATO-AAAAAAAAAAAA', sourceAppealId: null, notes: [{ author: 'alice', text: 'owner said slr-c1@example.test was hijacked', timestamp: '2026-12-13T00:10:00.000Z' }], runId: 'SIM-C1-RUN', createdAt: '2026-12-13T00:00:00.000Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('recovery cases in the case queue', () => {
  it('generic status and assign answer 409 recovery_case_managed even with the admin token; notes are allowed', async () => {
    const r = await send('PATCH', `/${ID}/status`, { status: 'RESOLVED', resolution: 'FALSE_POSITIVE' }, TOKEN);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ success: false, error: 'recovery_case_managed' });
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' }, TOKEN)).status).toBe(409);
    expect(rows.get(ID).status).toBe('IN_REVIEW');
    expect(rows.get(ID).assignee).toBeUndefined();
    expect((await send('POST', `/${ID}/notes`, { author: 'alice', text: 'called the owner' }, TOKEN)).status).toBe(200);
    expect(rows.get(ID).notes.map(n => n.text)).toEqual(['owner said slr-c1@example.test was hijacked', 'called the owner']);
  });
  it('without the token the recovery data, reviewers and ids are redacted', async () => {
    const one = (await (await send('GET', `/${ID}`)).json()).data;
    expect(one).toMatchObject({ redacted: true, status: 'IN_REVIEW' });
    for (const k of ['recovery', 'firstReviewer', 'reviewers', 'sellerId', 'resolution', 'sourceCaseId', 'sourceAppealId', 'notes', 'runId']) expect(one[k]).toBeUndefined();
    const list = (await (await send('GET', '/?checkpoint=ATO_RECOVERY')).json()).data;
    expect(JSON.stringify(list)).not.toMatch(/SLR-C1|slr-c1|alice|FROZEN|CASE-ATO-AAAA|SIM-C1/);
    const full = (await (await send('GET', `/${ID}`, undefined, TOKEN)).json()).data;
    expect(full.recovery.step).toBe('FROZEN');
  });
  it('final fix I5: without the token the timestamps of account_security cases lose their precision (day only); with it they are exact', async () => {
    rows.set(ID, { ...rows.get(ID), createdAt: '2026-12-13T07:41:09.123Z', updatedAt: '2026-12-13T08:02:00.001Z', resolvedAt: null });
    const one = (await (await send('GET', `/${ID}`)).json()).data;
    expect(one).toMatchObject({ createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z', resolvedAt: null });
    const list = (await (await send('GET', '/?checkpoint=ATO_RECOVERY')).json()).data;
    expect(JSON.stringify(list)).not.toMatch(/07:41:09|08:02:00/);
    const full = (await (await send('GET', `/${ID}`, undefined, TOKEN)).json()).data;
    expect(full.createdAt).toBe('2026-12-13T07:41:09.123Z');
  });
  it('F-m6: a note merges only `notes` into the latest row, so it never reverts a recovery step written concurrently', async () => {
    // The recovery service advances the case between the route's gate read and its write.
    hooks.afterGetById = (id) => {
      const cur = rows.get(id);
      rows.set(id, { ...cur, updatedAt: '2026-12-13T01:00:00.000Z', reviewers: ['alice', 'bob'], recovery: { ...cur.recovery, step: 'REVERIFIED' } });
    };
    const r = await send('POST', `/${ID}/notes`, { author: 'bob', text: 'owner confirmed' }, TOKEN);
    expect(r.status).toBe(200);
    const row = rows.get(ID);
    expect(row.recovery.step).toBe('REVERIFIED');
    expect(row.reviewers).toEqual(['alice', 'bob']);
    expect(row.updatedAt).toBe('2026-12-13T01:00:00.000Z');
    expect(row.notes.map(n => n.text)).toEqual(['owner said slr-c1@example.test was hijacked', 'owner confirmed']);
  });
});
