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

const TOKEN = 'case-queue-test-token';
let server, base;

const ts = () => ({ caseId: 'CASE-TS', type: 'trust_safety', checkpoint: 'MESSAGE_REVIEW', priority: 'HIGH', status: 'OPEN', sellerId: 'S1', content: 'call me at [REDACTED]', extra: { raw: 'x' }, message: 'm', createdAt: '2026-12-06T00:00:00Z' });
const plain = () => ({ caseId: 'CASE-FR', checkpoint: 'PAYOUT', priority: 'LOW', status: 'OPEN', sellerId: 'S2', content: 'keep me', createdAt: '2026-12-06T00:00:00Z' });

beforeAll(() => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/api/cases', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/cases`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
beforeEach(() => { rows.clear(); rows.set('CASE-TS', ts()); rows.set('CASE-FR', plain()); });

const send = (method, path, body, token) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body)
});

describe('case-queue trust_safety gate (R14)', () => {
  it('redacts message content in the list without a valid token', async () => {
    for (const token of [undefined, 'wrong']) {
      const { data } = await (await send('GET', '/', undefined, token)).json();
      const t = data.find(c => c.caseId === 'CASE-TS');
      expect(t.redacted).toBe(true);
      for (const f of ['content', 'extra', 'message']) expect(t).not.toHaveProperty(f);
      expect(data.find(c => c.caseId === 'CASE-FR')).toMatchObject({ content: 'keep me' });
    }
  });

  it('returns full content with a valid token', async () => {
    const { data } = await (await send('GET', '/', undefined, TOKEN)).json();
    expect(data.find(c => c.caseId === 'CASE-TS')).toMatchObject({ content: 'call me at [REDACTED]' });
    expect(data.find(c => c.caseId === 'CASE-TS').redacted).toBeUndefined();
  });

  it('redacts case detail without a token, full with one; non-T&S unaffected', async () => {
    const anon = (await (await send('GET', '/CASE-TS')).json()).data;
    expect(anon.redacted).toBe(true);
    expect(anon).not.toHaveProperty('content');
    const admin = (await (await send('GET', '/CASE-TS', undefined, TOKEN)).json()).data;
    expect(admin.content).toBe('call me at [REDACTED]');
    const other = (await (await send('GET', '/CASE-FR')).json()).data;
    expect(other.content).toBe('keep me');
    expect(other.redacted).toBeUndefined();
  });

  it('refuses status, assign and notes on a T&S case without a valid token', async () => {
    const calls = [['PATCH', '/CASE-TS/status', { status: 'RESOLVED' }], ['PATCH', '/CASE-TS/assign', { assignee: 'a' }], ['POST', '/CASE-TS/notes', { author: 'a', text: 't' }]];
    for (const token of [undefined, 'wrong']) {
      for (const [m, p, b] of calls) {
        const res = await send(m, p, b, token);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ success: false, error: 'safety_admin_required' });
      }
    }
    expect(rows.get('CASE-TS')).toEqual(ts());
  });

  it('allows T&S mutations with a valid token', async () => {
    expect((await send('PATCH', '/CASE-TS/status', { status: 'RESOLVED' }, TOKEN)).status).toBe(200);
    expect(rows.get('CASE-TS').status).toBe('RESOLVED');
    expect((await send('POST', '/CASE-TS/notes', { author: 'a', text: 't' }, TOKEN)).status).toBe(200);
  });

  it('leaves non-T&S mutations open and fails closed when the token is unset', async () => {
    expect((await send('PATCH', '/CASE-FR/status', { status: 'IN_REVIEW' })).status).toBe(200);
    expect((await send('PATCH', '/CASE-FR/assign', { assignee: 'a' })).status).toBe(200);
    expect((await send('POST', '/CASE-FR/notes', { author: 'a', text: 't' })).status).toBe(200);
    delete process.env.SAFETY_ADMIN_TOKEN;
    try {
      expect((await send('PATCH', '/CASE-TS/status', { status: 'RESOLVED' }, TOKEN)).status).toBe(401);
      expect((await (await send('GET', '/CASE-TS', undefined, TOKEN)).json()).data.redacted).toBe(true);
    } finally { process.env.SAFETY_ADMIN_TOKEN = TOKEN; }
  });

  it('keeps /stats unchanged', async () => {
    const { data } = await (await send('GET', '/stats')).json();
    expect(data.total).toBe(2);
  });
});
