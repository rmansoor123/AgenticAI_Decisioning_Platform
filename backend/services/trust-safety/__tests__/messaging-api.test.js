import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createMessagingRouter } from '../messaging/api.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { BUYER_PERSONAS, SCENARIOS } from '../messaging/personas.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const fakeDb = () => fakeQueryDb();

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
    expect((await fetch(`${base}/conversations/CONV-NOPE?viewerId=x`)).status).toBe(404);
  });
});

describe('messaging API hardening', () => {
  const getJson = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, body: await r.json() }; };

  it('maps non-MessagingError to a generic 500', async () => {
    const boom = new MessagingStore({ getDb: () => ({ query: async () => { throw new TypeError('The "x" argument must be of type string'); } }) });
    const svc = new MessagingService({ store: boom, getEngine: () => null });
    const app = express(); app.use(express.json()); app.use('/m', createMessagingRouter({ service: svc, store: boom }));
    const s = app.listen(0);
    try {
      const r = await fetch(`http://127.0.0.1:${s.address().port}/m/conversations?buyerId=B`);
      const text = await r.text();
      expect(r.status).toBe(500);
      expect(JSON.parse(text).error).toBe('Internal error');
      expect(text).not.toContain('argument');
    } finally { s.close(); }
  });

  it('validates list and create params', async () => {
    expect((await getJson('/conversations')).status).toBe(400);
    expect((await getJson('/conversations?sellerId=a&sellerId=b')).status).toBe(400);
    expect((await getJson('/conversations?buyerId[x]=1')).status).toBe(400);
    expect((await post('/conversations', { sellerId: 'S9', buyerId: 'B9', listingId: 5 })).status).toBe(400);
    expect((await post('/conversations', { sellerId: 'S9', buyerId: 'B9', transactionId: 'x'.repeat(65) })).status).toBe(400);
    const bad = await (await post('/conversations', { sellerId: 'S9' })).json();
    expect(bad.error).toBe('invalid_request');
  });

  it('requires a participant viewerId on GET /conversations/:id', async () => {
    const conv = (await (await post('/conversations', { sellerId: 'S10', buyerId: 'B10' })).json()).data;
    expect((await getJson(`/conversations/${conv.conversationId}`)).status).toBe(400);
    expect((await getJson(`/conversations/${conv.conversationId}?viewerId=NOPE`)).status).toBe(403);
    expect((await getJson(`/conversations/${conv.conversationId}?viewerId=B10`)).status).toBe(200);
  });

  it('projects per viewer and exposes verdictId only to admins', async () => {
    const prev = process.env.SAFETY_ADMIN_TOKEN;
    process.env.SAFETY_ADMIN_TOKEN = 'tok';
    try {
      const store = new MessagingStore({ getDb: (() => { const d = fakeDb(); return () => d; })() });
      const engine = { check: vi.fn(async () => ({ verdictId: 'SV-9', action: 'escalate', partial: false, policyResults: [] })) };
      const svc = new MessagingService({ store, getEngine: () => engine });
      const app = express(); app.use(express.json()); app.use('/m', createMessagingRouter({ service: svc, store }));
      const s = app.listen(0); const b = `http://127.0.0.1:${s.address().port}/m`;
      try {
        const conv = (await (await fetch(b + '/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'S', buyerId: 'B' }) })).json()).data;
        const send = (headers = {}) => fetch(`${b}/conversations/${conv.conversationId}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ senderId: 'S', body: 'hello there' }) }).then(r => r.json());
        const plain = (await send()).data;
        expect(plain.deliveryState).toBe('held');
        expect(plain.verdictId).toBeUndefined();
        expect(plain.holdReason).toBe('review');
        const admin = (await send({ 'x-safety-admin-token': 'tok' })).data;
        expect(admin.verdictId).toBe('SV-9');
        const recipient = (await (await fetch(`${b}/conversations/${conv.conversationId}/messages?viewerId=B`)).json()).data;
        expect(recipient).toEqual([]);
        const sender = (await (await fetch(`${b}/conversations/${conv.conversationId}/messages?viewerId=S`)).json()).data;
        expect(sender).toHaveLength(2);
        expect(JSON.stringify(sender)).not.toContain('verdictId');
        const adminView = (await (await fetch(`${b}/conversations/${conv.conversationId}/messages?viewerId=S`, { headers: { 'x-safety-admin-token': 'tok' } })).json()).data;
        expect(adminView[0].verdictId).toBe('SV-9');
      } finally { s.close(); }
    } finally { if (prev === undefined) delete process.env.SAFETY_ADMIN_TOKEN; else process.env.SAFETY_ADMIN_TOKEN = prev; }
  });
});

describe('messaging API per-IP limits and restriction expiry (A3, A2)', () => {
  it('limits conversation creation and sends per IP with 429 rate_limited', async () => {
    const { createIpLimits } = await import('../messaging/api.js');
    const store = new MessagingStore({ getDb: (() => { const d = fakeDb(); return () => d; })() });
    const svc = new MessagingService({ store, getEngine: () => ({ check: vi.fn(async () => verdict) }) });
    const app = express(); app.use(express.json());
    app.use('/m', createMessagingRouter({ service: svc, store, ipLimits: createIpLimits({ conversationsPerMinute: 2, sendsPerMinute: 3, clock: () => 0 }) }));
    const s = app.listen(0); const b = `http://127.0.0.1:${s.address().port}/m`;
    const p = (path, body) => fetch(b + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const conv = (await (await p('/conversations', { sellerId: 'S', buyerId: 'B' })).json()).data;
      expect((await p('/conversations', { sellerId: 'S', buyerId: 'B2' })).status).toBe(201);
      const limited = await p('/conversations', { sellerId: 'S', buyerId: 'B3' });
      expect(limited.status).toBe(429);
      expect((await limited.json()).error).toBe('rate_limited');
      for (let k = 0; k < 3; k++) expect((await p(`/conversations/${conv.conversationId}/messages`, { senderId: 'B', body: `hi ${k}` })).status).toBe(201);
      expect((await p(`/conversations/${conv.conversationId}/messages`, { senderId: 'B', body: 'again' })).status).toBe(429);
    } finally { s.close(); }
    const defaults = createIpLimits();
    expect([defaults.create.perMinute, defaults.send.perMinute]).toEqual([10, 60]);
  });

  it('GET /conversations/:id applies restriction expiry', async () => {
    const db = fakeDb();
    let now = Date.parse('2026-12-06T10:00:00Z');
    const store = new MessagingStore({ getDb: () => db });
    const svc = new MessagingService({ store, getEngine: () => null, clock: () => now });
    const conv = await store.createConversation({ sellerId: 'S', buyerId: 'B' });
    await store.updateConversation(conv.conversationId, { status: 'restricted', riskState: { flagTimestamps: { buyer: [], seller: [now, now, now] }, restrictedBy: 'seller' } });
    const app = express(); app.use(express.json()); app.use('/m', createMessagingRouter({ service: svc, store, ipLimits: null }));
    const s = app.listen(0); const b = `http://127.0.0.1:${s.address().port}/m`;
    try {
      expect((await (await fetch(`${b}/conversations/${conv.conversationId}?viewerId=B`)).json()).data.status).toBe('restricted');
      now += 25 * 3600_000;
      expect((await (await fetch(`${b}/conversations/${conv.conversationId}?viewerId=B`)).json()).data).toMatchObject({ status: 'open', riskState: { liftedBy: 'expiry' } });
    } finally { s.close(); }
  });
});
