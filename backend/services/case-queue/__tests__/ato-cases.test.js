// Plan ATO-2 ruling 16: executor cases (type account_security) are admin-gated like trust_safety cases.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const rows = new Map();
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async () => [...rows.values()].map(data => ({ data })),
    getById: async (_t, _pk, id) => (rows.has(id) ? { data: rows.get(id) } : null),
    update: async (_t, _pk, id, data) => { rows.set(id, data); },
    insert: async (_t, _pk, id, data) => { rows.set(id, data); }
  }
}));
const { default: router } = await import('../index.js');
const TOKEN = 'ato-case-token';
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
beforeEach(() => { rows.clear(); rows.set('CASE-ATO-1', { caseId: 'CASE-ATO-1', type: 'account_security', checkpoint: 'ATO_ACTION', priority: 'CRITICAL', status: 'OPEN', sellerId: 'S1', recommendedAction: 'LOCK', createdAt: '2026-12-10T00:00:00Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('account_security cases', () => {
  it('status, assign and notes need the admin token', async () => {
    expect((await send('PATCH', '/CASE-ATO-1/status', { status: 'RESOLVED' })).status).toBe(401);
    expect((await send('PATCH', '/CASE-ATO-1/assign', { assignee: 'x' })).status).toBe(401);
    expect((await send('POST', '/CASE-ATO-1/notes', { author: 'x', text: 'y' })).status).toBe(401);
    expect(rows.get('CASE-ATO-1').status).toBe('OPEN');
    expect((await send('PATCH', '/CASE-ATO-1/status', { status: 'IN_REVIEW' }, TOKEN)).status).toBe(200);
    expect(rows.get('CASE-ATO-1').status).toBe('IN_REVIEW');
  });
  it('list and single reads mark them redacted without the token', async () => {
    const body = await (await send('GET', '/')).json();
    expect(body.data.find(c => c.caseId === 'CASE-ATO-1')).toMatchObject({ redacted: true, recommendedAction: 'LOCK' });
    const one = await (await send('GET', '/CASE-ATO-1')).json();
    expect(one.data).toMatchObject({ redacted: true });
    const admin = await (await send('GET', '/CASE-ATO-1', undefined, TOKEN)).json();
    expect(admin.data.redacted).toBeUndefined();
  });
});
