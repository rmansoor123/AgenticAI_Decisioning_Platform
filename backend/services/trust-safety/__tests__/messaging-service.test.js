import { describe, it, expect, vi } from 'vitest';
import { MessagingService, MessagingError } from '../messaging/messaging-service.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { MessagingStore } from '../messaging/messaging-store.js';

function fakeDb() {
  const tables = new Map();
  const t = (n) => { if (!tables.has(n)) tables.set(n, new Map()); return tables.get(n); };
  return {
    insert: async (n, _pk, id, data) => { t(n).set(id, { data: structuredClone(data) }); },
    getById: async (n, _pk, id) => t(n).get(id) || null,
    getAll: async (n) => [...t(n).values()]
  };
}
const verdictOf = (action, { partial = false, mode = 'shadow', policyId = 'TS-MSG-OFFPLATFORM-PAY', wouldBe = action } = {}) => ({
  verdictId: `SV-${Math.random().toString(16).slice(2, 8)}`, action, partial, triggeredPolicyId: action === 'allow' ? null : policyId,
  policyResults: [{ policyId, name: 'Off-platform payment solicitation', category: 'scam', effectiveMode: mode, wouldBe, score: 0.9 }]
});

async function setup({ verdict = verdictOf('allow'), engine, rateLimiter = null } = {}) {
  let now = Date.parse('2026-12-06T10:00:00Z');
  const store = new MessagingStore({ getDb: (() => { const db = fakeDb(); return () => db; })(), now: () => new Date(now).toISOString() });
  // A fresh verdictId per check, as the real engine does (late verdicts are matched by id).
  const eng = engine || { check: vi.fn(async () => ({ ...verdict, verdictId: `SV-${Math.random().toString(16).slice(2, 10)}` })) };
  const eventBus = { publish: vi.fn(), subscribe: vi.fn() };
  const emitRiskEvent = vi.fn(async () => {});
  const createReviewCase = vi.fn(async (args) => ({ caseId: 'CASE-1', ...args }));
  const svc = new MessagingService({ store, getEngine: () => eng, eventBus, emitRiskEvent, createReviewCase, rateLimiter, enrichUrls: async () => ({ findings: [], maxScore: 0 }), clock: () => now });
  const conv = await svc.startConversation({ sellerId: 'SEL-1', buyerId: 'BUYER-P-001' });
  return { svc, store, eng, eventBus, emitRiskEvent, createReviewCase, conv, tick: (ms) => { now += ms; } };
}

describe('MessagingService.send', () => {
  it('delivers an allowed message and checks it on the message checkpoint with conversation context', async () => {
    const { svc, eng, conv, eventBus } = await setup();
    await svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-001', body: 'Is it available?' });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'Yes, ships tomorrow' });
    expect(m).toMatchObject({ deliveryState: 'delivered', senderRole: 'seller', verdictId: expect.stringMatching(/^SV-/) });
    const args = eng.check.mock.calls[1][0];
    expect(args).toMatchObject({ checkpoint: 'message', content: 'Yes, ships tomorrow', contentType: 'text', agentId: null });
    expect(args.context.conversation).toEqual([{ role: 'buyer', body: 'Is it available?' }]);
    expect(args.context.senderRole).toBe('seller');
    expect(args.context.cacheDiscriminator).toMatch(/^[0-9a-f]{16}$/);
    expect(eventBus.publish).toHaveBeenCalledWith('message:delivered', expect.objectContaining({ messageId: m.messageId }));
  });

  it('flag delivers with a recipient banner and counts toward restriction', async () => {
    const { svc, conv, emitRiskEvent, eventBus, store } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    const m1 = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'pay on zelle' });
    expect(m1.deliveryState).toBe('delivered');
    expect(m1.banner).toMatchObject({ policyId: 'TS-MSG-OFFPLATFORM-PAY' });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'zelle please' });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'venmo then' });
    const c = await store.getConversation(conv.conversationId);
    expect(c.status).toBe('restricted');
    expect(eventBus.publish).toHaveBeenCalledWith('conversation:restricted', expect.objectContaining({ conversationId: conv.conversationId }));
    expect(emitRiskEvent).toHaveBeenCalledWith(expect.objectContaining({ sellerId: 'SEL-1', domain: 'messaging', eventType: 'CONVERSATION_RESTRICTED', riskScore: 70 }));
  });

  it('only flags inside 24 h count', async () => {
    const { svc, conv, store, tick } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'a' });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'b' });
    tick(25 * 3600_000);
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'c' });
    expect((await store.getConversation(conv.conversationId)).status).toBe('open');
  });

  it('shadow would-be flags never restrict but are counted', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('allow', { wouldBe: 'flag' }) });
    for (const b of ['a', 'b', 'c', 'd']) await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: b });
    const c = await store.getConversation(conv.conversationId);
    expect(c.status).toBe('open');
    expect(c.riskState.wouldBeFlags).toBe(4);
  });

  it('escalate holds and opens a review case', async () => {
    const { svc, conv, createReviewCase, eventBus } = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }) });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-001', body: 'verify your account at paypa1.com' });
    expect(m).toMatchObject({ deliveryState: 'held', holdReason: 'review' });
    expect(createReviewCase).toHaveBeenCalledWith(expect.objectContaining({ kind: 'message', entityId: m.messageId, entityType: 'message', sellerId: 'SEL-1', content: 'verify your account at paypa1.com' }));
    expect(eventBus.publish).toHaveBeenCalledWith('message:held', expect.objectContaining({ messageId: m.messageId }));
  });

  it('block blocks with a sender notice', async () => {
    const { svc, conv } = await setup({ verdict: verdictOf('block', { mode: 'block' }) });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' });
    expect(m.deliveryState).toBe('blocked');
    expect(m.senderNotice).toContain('Off-platform payment solicitation');
  });

  it('holds a partial verdict only when an enforcing policy is involved', async () => {
    const enforcing = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'flag', wouldBe: 'allow' }) });
    expect((await enforcing.svc.send({ conversationId: enforcing.conv.conversationId, senderId: 'SEL-1', body: 'x' })).deliveryState).toBe('held');
    const shadow = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'shadow', wouldBe: 'allow' }) });
    expect((await shadow.svc.send({ conversationId: shadow.conv.conversationId, senderId: 'SEL-1', body: 'x' })).deliveryState).toBe('delivered');
  });

  it('delivers with degraded safety when no engine is available', async () => {
    const { svc, conv } = await setup({ engine: null });
    svc.getEngine = () => null;
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'hello' });
    expect(m).toMatchObject({ deliveryState: 'delivered', safety: { degraded: true } });
  });

  it('enforces participants, closed conversations and rate limits', async () => {
    const { svc, conv, store } = await setup({ rateLimiter: new SenderRateLimiter({ perMinute: 1, clock: () => 0 }) });
    await expect(svc.send({ conversationId: 'CONV-NOPE', senderId: 'SEL-1', body: 'x' })).rejects.toMatchObject({ code: 'conversation_not_found', status: 404 });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'STRANGER', body: 'x' })).rejects.toMatchObject({ code: 'not_a_participant', status: 403 });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'one' });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'two' })).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
    await store.updateConversation(conv.conversationId, { status: 'closed' });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-001', body: 'x' })).rejects.toBeInstanceOf(MessagingError);
  });

  it('blocks links and attachments in restricted conversations before the safety check', async () => {
    const { svc, conv, store, eng } = await setup();
    await store.updateConversation(conv.conversationId, { status: 'restricted' });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'see https://example.org/x' });
    expect(m).toMatchObject({ deliveryState: 'blocked', senderNotice: 'Links and attachments are disabled in this conversation.' });
    expect(eng.check).not.toHaveBeenCalled();
    expect((await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'plain text ok' })).deliveryState).toBe('delivered');
  });
});

describe('late verdicts and labels', () => {
  it('releases or blocks a message held pending its safety check', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'flag', wouldBe: 'allow' }) });
    const held = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' });
    await svc.onLateVerdict({ verdictId: held.verdictId, lateAction: 'allow' });
    expect((await store.getMessage(held.messageId)).deliveryState).toBe('delivered');
    const held2 = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'y' });
    await svc.onLateVerdict({ verdictId: held2.verdictId, lateAction: 'block' });
    expect((await store.getMessage(held2.messageId)).deliveryState).toBe('blocked');
  });

  it('ignores late verdicts for messages that were not pending', async () => {
    const { svc, conv, store } = await setup();
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' });
    await svc.onLateVerdict({ verdictId: m.verdictId, lateAction: 'block' });
    expect((await store.getMessage(m.messageId)).deliveryState).toBe('delivered');
  });

  it('a review label releases (benign) or blocks (violation) a held message', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }) });
    const a = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'a' });
    const b = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'b' });
    await svc.onLabel({ entityType: 'message', entityId: a.messageId, label: 'benign' });
    await svc.onLabel({ entityType: 'message', entityId: b.messageId, label: 'violation' });
    await svc.onLabel({ entityType: 'listing', entityId: a.messageId, label: 'violation' });
    expect((await store.getMessage(a.messageId)).deliveryState).toBe('delivered');
    expect((await store.getMessage(b.messageId)).deliveryState).toBe('blocked');
  });
});

describe('viewFor', () => {
  it('shows recipients only delivered messages and senders their own messages', async () => {
    const { svc } = await setup();
    const msgs = [
      { messageId: 'M1', senderId: 'SEL-1', deliveryState: 'delivered' },
      { messageId: 'M2', senderId: 'SEL-1', deliveryState: 'held' },
      { messageId: 'M3', senderId: 'BUYER-P-001', deliveryState: 'blocked' }
    ];
    expect(svc.viewFor(msgs, 'BUYER-P-001').map(m => m.messageId)).toEqual(['M1', 'M3']);
    expect(svc.viewFor(msgs, 'SEL-1').map(m => m.messageId)).toEqual(['M1', 'M2']);
  });
});
