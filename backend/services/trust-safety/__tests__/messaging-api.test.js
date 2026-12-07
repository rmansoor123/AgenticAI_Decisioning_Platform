import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createMessagingRouter } from '../messaging/api.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { BUYER_PERSONAS, SCENARIOS } from '../messaging/personas.js';

function fakeDb() {
  const tables = new Map();
  const t = (n) => { if (!tables.has(n)) tables.set(n, new Map()); return tables.get(n); };
  return { insert: async (n, _pk, id, d) => { t(n).set(id, { data: structuredClone(d) }); }, getById: async (n, _pk, id) => t(n).get(id) || null, getAll: async (n) => [...t(n).values()] };
}

let server, base;
const verdict = { verdictId: 'SV-1', action: 'allow', partial: false, policyResults: [] };
beforeAll(() => {
  const db = fakeDb();
  const store = new MessagingStore({ getDb: () => db });
  const service = new MessagingService({ store, getEngine: () => ({ check: vi.fn(async () => verdict) }), eventBus: { publish: vi.fn() } });
  const app = express();
  app.use(express.json());
  app.use('/api/messaging', createMessagingRouter({ service, store }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/messaging`;
});
afterAll(() => server.close());
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('messaging API', () => {
  it('serves personas and scenarios', async () => {
    expect((await (await fetch(`${base}/personas`)).json()).data).toHaveLength(BUYER_PERSONAS.length);
    const scenarios = (await (await fetch(`${base}/scenarios`)).json()).data;
    expect(scenarios.map(s => s.id)).toEqual(SCENARIOS.map(s => s.id));
    expect(BUYER_PERSONAS).toHaveLength(6);
    expect(SCENARIOS).toHaveLength(7);
    for (const s of SCENARIOS) expect(s.steps.length).toBeGreaterThan(0);
  });

  it('creates a conversation, sends, and projects views', async () => {
    const res = await post('/conversations', { sellerId: 'SEL-1', buyerId: 'BUYER-P-001' });
    expect(res.status).toBe(201);
    const conv = (await res.json()).data;
    const sent = await post(`/conversations/${conv.conversationId}/messages`, { senderId: 'BUYER-P-001', body: 'Is this available?' });
    expect(sent.status).toBe(201);
    expect((await sent.json()).data.deliveryState).toBe('delivered');
    const view = (await (await fetch(`${base}/conversations/${conv.conversationId}/messages?viewerId=SEL-1`)).json()).data;
    expect(view).toHaveLength(1);
    expect((await (await fetch(`${base}/conversations?buyerId=BUYER-P-001`)).json()).data).toHaveLength(1);
  });

  it('maps errors to statuses', async () => {
    expect((await post('/conversations', { sellerId: 'SEL-1' })).status).toBe(400);
    expect((await post('/conversations/CONV-NOPE/messages', { senderId: 'x', body: 'y' })).status).toBe(404);
    const conv = (await (await post('/conversations', { sellerId: 'SEL-2', buyerId: 'BUYER-P-002' })).json()).data;
    expect((await post(`/conversations/${conv.conversationId}/messages`, { senderId: 'STRANGER', body: 'y' })).status).toBe(403);
    expect((await post(`/conversations/${conv.conversationId}/messages`, { senderId: 'SEL-2', body: '' })).status).toBe(400);
    expect((await fetch(`${base}/conversations/${conv.conversationId}/messages`)).status).toBe(400);
    expect((await fetch(`${base}/conversations/${conv.conversationId}/messages?viewerId=STRANGER`)).status).toBe(403);
    expect((await fetch(`${base}/conversations/CONV-NOPE`)).status).toBe(404);
  });
});
