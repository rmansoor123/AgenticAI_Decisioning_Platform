import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { VerdictStore } from '../../../agents/core/safety/verdict-store.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TOKEN = 'residual-token';
let server, base;
const update = vi.fn(async (id, changes) => ({ policyId: id, ...changes }));
// 10 newest verdicts are message-checkpoint; older ones are agent verdicts.
const verdicts = [
  ...Array.from({ length: 10 }, (_, i) => ({ verdictId: `M${i}`, checkpoint: 'message', action: 'allow' })),
  ...Array.from({ length: 4 }, (_, i) => ({ verdictId: `A${i}`, checkpoint: 'agent_input', action: 'allow' }))
];
const verdictStore = new VerdictStore({ getDb: () => ({ getAll: async () => verdicts.map(data => ({ data })) }) });

beforeAll(() => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  setSafetyRuntime({ registry: { get: (id) => (id === 'P1' ? { policyId: 'P1' } : null), update }, verdictStore });
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });

describe('B2a residual fixes', () => {
  it('3a: PATCH /policies strips the system-managed lastAutoDemotedAt', async () => {
    const res = await fetch(`${base}/policies/P1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-safety-admin-token': TOKEN, 'x-safety-actor': 'ana' },
      body: JSON.stringify({ actor: 'ana', changes: { description: 'd', lastAutoDemotedAt: '2026-01-01T00:00:00Z' }, reason: 'r' })
    });
    expect(res.status).toBe(200);
    expect(update.mock.calls[0][1]).toEqual({ description: 'd' });
  });

  it('3b: non-admin /verdicts drops message verdicts before applying limit', async () => {
    const anon = (await (await fetch(`${base}/verdicts?limit=3`)).json()).data;
    expect(anon.map(v => v.verdictId)).toEqual(['A0', 'A1', 'A2']);
    const admin = (await (await fetch(`${base}/verdicts?limit=3`, { headers: { 'x-safety-admin-token': TOKEN } })).json()).data;
    expect(admin.map(v => v.verdictId)).toEqual(['M0', 'M1', 'M2']);
  });

  it('3c: migrating a legacy flag array on a restricted conversation does not emit a second CONVERSATION_RESTRICTED', async () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    const store = new MessagingStore({ getDb: (() => { const db = fakeQueryDb(); return () => db; })(), now: () => new Date(now).toISOString() });
    const emitRiskEvent = vi.fn(async () => {});
    const eng = { check: vi.fn(async () => ({ verdictId: `SV-${Math.random()}`, action: 'flag', partial: false, triggeredPolicyId: 'P', policyResults: [{ policyId: 'P', effectiveMode: 'flag', wouldBe: 'flag', score: 0.9 }] })) };
    const svc = new MessagingService({ store, getEngine: () => eng, eventBus: { publish: vi.fn() }, emitRiskEvent, createReviewCase: async (a) => ({ caseId: 'C', ...a }), enrichUrls: async () => ({ findings: [], maxScore: 0 }), clock: () => now });
    const conv = await svc.startConversation({ sellerId: 'SEL-1', buyerId: 'BUYER-P-001' });
    const restrictedAt = new Date(now - 60000).toISOString();
    await store.updateConversation(conv.conversationId, { status: 'restricted', riskState: { flagTimestamps: [now - 3000, now - 2000, now - 1000], wouldBeFlags: 0, restrictedAt, restrictedBy: 'seller' } });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' }).catch(() => {});
    const c = await store.getConversation(conv.conversationId);
    // Whether or not the send is held by the restriction, no second event may fire.
    expect(emitRiskEvent).not.toHaveBeenCalled();
    if (!Array.isArray(c.riskState.flagTimestamps)) expect(c.riskState.sellerRiskEventAt).toBe(restrictedAt);
  });

  it('3d: stores keep a JS-side filter when query() ignores WHERE', async () => {
    const rowsOf = (list) => list.map(data => ({ data }));
    const dumb = (list) => ({ query: async () => rowsOf(list), getById: async () => null });
    const msgs = [
      { messageId: 'm1', conversationId: 'c1', verdictId: 'v1', deliveryState: 'held', holdReason: 'review', createdAt: '2026-12-06T10:00:00Z' },
      { messageId: 'm2', conversationId: 'c2', verdictId: 'v2', deliveryState: 'sent', createdAt: '2026-12-06T10:01:00Z' }
    ];
    const ms = new MessagingStore({ getDb: () => dumb(msgs) });
    expect((await ms.listMessages('c1')).map(m => m.messageId)).toEqual(['m1']);
    expect((await ms.listByState({ state: 'held' })).map(m => m.messageId)).toEqual(['m1']);
    expect((await ms.findByVerdictId('v2')).messageId).toBe('m2');
    expect(await ms.findByVerdictId('nope')).toBeNull();
    const convs = [{ conversationId: 'c1', sellerId: 'S1', buyerId: 'B1', createdAt: '2026-12-06T10:00:00Z' }, { conversationId: 'c2', sellerId: 'S2', buyerId: 'B1', createdAt: '2026-12-06T10:01:00Z' }];
    expect((await new MessagingStore({ getDb: () => dumb(convs) }).listConversations({ sellerId: 'S2' })).map(c => c.conversationId)).toEqual(['c2']);
    const labels = [{ labelId: 'l1', policyId: 'P1', verdictId: 'v1', createdAt: '2026-12-06T10:00:00Z' }, { labelId: 'l2', policyId: 'P2', verdictId: 'v2', createdAt: '2026-12-06T10:01:00Z' }];
    expect((await new LabelStore({ getDb: () => dumb(labels) }).list({ policyId: 'P1' })).map(l => l.labelId)).toEqual(['l1']);
  });
});
