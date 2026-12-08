import { describe, it, expect, vi } from 'vitest';
import { MessagingService, MessagingError } from '../messaging/messaging-service.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const fakeDb = (opts) => fakeQueryDb(opts);
const verdictOf = (action, { partial = false, mode = 'shadow', policyId = 'TS-MSG-OFFPLATFORM-PAY', wouldBe = action } = {}) => ({
  verdictId: `SV-${Math.random().toString(16).slice(2, 8)}`, action, partial, triggeredPolicyId: action === 'allow' ? null : policyId,
  policyResults: [{ policyId, name: 'Off-platform payment solicitation', category: 'scam', effectiveMode: mode, wouldBe, score: 0.9 }]
});

// A live restriction: status restricted with 3 seller flags inside the last 24 h (an empty one would expire on read).
const restrictNow = async (store, id, at = Date.parse('2026-12-06T10:00:00Z')) =>
  store.updateConversation(id, { status: 'restricted', riskState: { flagTimestamps: { buyer: [], seller: [at, at, at] }, wouldBeFlags: 0, restrictedAt: new Date(at).toISOString(), restrictedBy: 'seller' } });

async function setup({ verdict = verdictOf('allow'), engine, rateLimiter = null, slow = false, reviewCaseImpl = null, extra = {} } = {}) {
  let now = Date.parse('2026-12-06T10:00:00Z');
  const store = new MessagingStore({ getDb: (() => { const db = fakeDb({ slow }); return () => db; })(), now: () => new Date(now).toISOString() });
  // A fresh verdictId per check, as the real engine does (late verdicts are matched by id).
  const eng = engine || { check: vi.fn(async () => ({ ...verdict, verdictId: `SV-${Math.random().toString(16).slice(2, 10)}` })) };
  const eventBus = { publish: vi.fn(), subscribe: vi.fn() };
  const emitRiskEvent = vi.fn(async () => {});
  const createReviewCase = vi.fn(reviewCaseImpl || (async (args) => ({ caseId: 'CASE-1', ...args })));
  const svc = new MessagingService({ store, getEngine: () => eng, eventBus, emitRiskEvent, createReviewCase, rateLimiter, enrichUrls: async () => ({ findings: [], maxScore: 0 }), clock: () => now, ...extra });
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
    // The message stores verdictId and the admin view fetches it by id, so the engine must persist even an allowed verdict.
    expect(args.persist).toBe(true);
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
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-001', body: 'x' })).rejects.toMatchObject({ code: 'conversation_closed', status: 409 });
  });

  it('blocks links and attachments in restricted conversations before the safety check', async () => {
    const { svc, conv, store, eng } = await setup();
    await restrictNow(store, conv.conversationId);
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

describe('fix round 1', () => {
  it('serialises concurrent flagged sends (restricts once, counts all flags)', async () => {
    const { svc, conv, store, eventBus, emitRiskEvent } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }), slow: true });
    await Promise.all(['a', 'b', 'c', 'd'].map(b => svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: b })));
    const c = await store.getConversation(conv.conversationId);
    expect(c.status).toBe('restricted');
    expect(c.riskState.flagTimestamps.seller).toHaveLength(4);
    expect(eventBus.publish.mock.calls.filter(([n]) => n === 'conversation:restricted')).toHaveLength(1);
    expect(emitRiskEvent).toHaveBeenCalledTimes(1);
  });

  it('a label release keeps the verdictId and records resolvedBy', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }) });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'a' });
    await svc.onLabel({ entityType: 'message', entityId: m.messageId, label: 'benign' });
    const after = await store.getMessage(m.messageId);
    expect(after.verdictId).toBe(m.verdictId);
    expect(after.resolvedBy).toMatchObject({ source: 'review_label', label: 'benign' });
  });

  it('a failing review case leaves the message held as review_case_failed and send still resolves', async () => {
    const { svc, conv } = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }), reviewCaseImpl: async () => { throw new Error('db down'); } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'a' });
    expect(m).toMatchObject({ deliveryState: 'held', holdReason: 'review_case_failed' });
  });

  it('sweepStalePending opens a case for old pending holds and leaves fresh ones', async () => {
    const { svc, conv, store, createReviewCase, tick } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'flag', wouldBe: 'allow' }) });
    const old = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'old' });
    tick(120_000);
    const fresh = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'fresh' });
    expect(await svc.sweepStalePending({ olderThanMs: 60_000 })).toBe(1);
    expect((await store.getMessage(old.messageId)).holdReason).toBe('review');
    expect((await store.getMessage(fresh.messageId)).holdReason).toBe('pending_safety_check');
    expect(createReviewCase).toHaveBeenCalledTimes(1);
  });

  it('cache discriminator differs for identical history but different sender role', async () => {
    const { svc, store, eng } = await setup();
    const c = await svc.startConversation({ sellerId: 'S2', buyerId: 'B2' });
    // restrict nothing; two sends with empty delivered history is impossible after delivery, so mark messages pending
    const m1 = await store.addMessage({ conversationId: c.conversationId, senderId: 'S2', senderRole: 'seller', body: 'x' });
    await store.updateMessage(m1.messageId, { deliveryState: 'blocked' });
    await svc.send({ conversationId: c.conversationId, senderId: 'S2', body: 'same' });
    const c2 = await svc.startConversation({ sellerId: 'S3', buyerId: 'B3' });
    await svc.send({ conversationId: c2.conversationId, senderId: 'B3', body: 'same' });
    const calls = eng.check.mock.calls.slice(-2).map(x => x[0].context);
    expect(calls[0].conversation).toEqual(calls[1].conversation);
    expect(calls[0].cacheDiscriminator).not.toBe(calls[1].cacheDiscriminator);
  });

  it('late flag banner names the event policy; policyName is used in notices', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'flag', wouldBe: 'allow' }), extra: { policyName: (id) => (id === 'TS-X' ? 'Nice Name' : null) } });
    const held = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' });
    await svc.onLateVerdict({ verdictId: held.verdictId, lateAction: 'flag', triggeredPolicyId: 'TS-X' });
    const after = await store.getMessage(held.messageId);
    expect(after.banner.policyId).toBe('TS-X');
    expect(svc.decide({ action: 'block', triggeredPolicyId: 'TS-X', policyResults: [] }).senderNotice).toContain('Nice Name');
  });

  it('rejects invalid bodies before spending a rate-limit token; URL hint rules', async () => {
    const rl = { tryAcquire: vi.fn(() => true) };
    const { svc, conv, store } = await setup({ rateLimiter: rl });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: '  ' })).rejects.toMatchObject({ code: 'invalid_body', status: 400 });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x'.repeat(4001) })).rejects.toMatchObject({ code: 'invalid_body' });
    expect(rl.tryAcquire).not.toHaveBeenCalled();
    await restrictNow(store, conv.conversationId);
    expect((await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'Thanks.Me later' })).deliveryState).toBe('delivered');
    expect((await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'go to 192.168.1.5 now' })).deliveryState).toBe('blocked');
  });

  it('attach unwraps event.data and ignores non-message late verdicts', async () => {
    const { svc } = await setup();
    const handlers = {};
    const bus = { subscribe: (n, h) => { handlers[n] = h; } };
    svc.onLateVerdict = vi.fn(async () => {});
    svc.onLabel = vi.fn(async () => {});
    const h = svc.attach(bus, { sweepIntervalMs: 0 });
    handlers['safety:verdict:late']({ data: { verdictId: 'V1', checkpoint: 'agent_input', lateAction: 'block' } });
    handlers['safety:verdict:late']({ data: { verdictId: 'V2', checkpoint: 'message', lateAction: 'block' } });
    handlers['safety:label:recorded']({ data: { entityType: 'message', entityId: 'M1', label: 'benign' } });
    expect(svc.onLateVerdict).toHaveBeenCalledTimes(1);
    expect(svc.onLateVerdict).toHaveBeenCalledWith(expect.objectContaining({ verdictId: 'V2' }));
    expect(svc.onLabel).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'M1' }));
    h.stop();
  });
});

describe('fix round 2', () => {
  it('sweep is not starved by many old review holds', async () => {
    const { svc, conv, store, createReviewCase, tick } = await setup();
    for (let i = 0; i < 250; i++) {
      const m = await store.addMessage({ conversationId: conv.conversationId, senderId: 'SEL-1', senderRole: 'seller', body: `r${i}` });
      await store.updateMessage(m.messageId, { deliveryState: 'held', holdReason: 'review' });
    }
    const p = await store.addMessage({ conversationId: conv.conversationId, senderId: 'SEL-1', senderRole: 'seller', body: 'pending' });
    await store.updateMessage(p.messageId, { deliveryState: 'held', holdReason: 'pending_safety_check' });
    tick(120_000);
    expect(await svc.sweepStalePending({ olderThanMs: 60_000 })).toBe(1);
    expect((await store.getMessage(p.messageId)).holdReason).toBe('review');
    expect(createReviewCase).toHaveBeenCalledTimes(1);
  });

  it('link pre-filter: case variants are links, sentence-boundary typos are not', async () => {
    const { svc, conv, store } = await setup();
    await restrictNow(store, conv.conversationId);
    const state = async (body) => (await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body })).deliveryState;
    expect(await state('scam.COM')).toBe('blocked');
    expect(await state('pay me at venmo.Me/x')).toBe('blocked');
    expect(await state('Thanks.Me too')).toBe('delivered');
    expect(await state('sure.Info attached')).toBe('delivered');
  });
});

describe('final fix wave — restriction attribution (A1)', () => {
  const sendN = async (svc, conv, senderId, n) => { for (let i = 0; i < n; i++) await svc.send({ conversationId: conv.conversationId, senderId, body: `m${i}` }); };

  it('3 buyer flags restrict the conversation but raise no seller risk event', async () => {
    const { svc, conv, store, emitRiskEvent, eventBus } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    await sendN(svc, conv, 'BUYER-P-001', 3);
    const c = await store.getConversation(conv.conversationId);
    expect(c.status).toBe('restricted');
    expect(c.riskState.restrictedBy).toBe('buyer');
    expect(c.riskState.flagTimestamps.buyer).toHaveLength(3);
    expect(c.riskState.flagTimestamps.seller).toHaveLength(0);
    expect(emitRiskEvent).not.toHaveBeenCalled();
    expect(eventBus.publish).toHaveBeenCalledWith('conversation:restricted', { conversationId: conv.conversationId, status: 'restricted' });
  });

  it('3 seller flags restrict and raise the seller risk event once', async () => {
    const { svc, conv, store, emitRiskEvent } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    await sendN(svc, conv, 'SEL-1', 4);
    const c = await store.getConversation(conv.conversationId);
    expect(c).toMatchObject({ status: 'restricted', riskState: { restrictedBy: 'seller' } });
    expect(emitRiskEvent).toHaveBeenCalledTimes(1);
    expect(emitRiskEvent).toHaveBeenCalledWith(expect.objectContaining({ sellerId: 'SEL-1', eventType: 'CONVERSATION_RESTRICTED' }));
  });

  it('mixed roles below the threshold each do not restrict', async () => {
    const { svc, conv, store } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    await sendN(svc, conv, 'BUYER-P-001', 2);
    await sendN(svc, conv, 'SEL-1', 2);
    expect((await store.getConversation(conv.conversationId)).status).toBe('open');
  });

  it('a seller reaching the threshold after a buyer-started restriction still raises the seller event', async () => {
    const { svc, conv, emitRiskEvent } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    await sendN(svc, conv, 'BUYER-P-001', 3);
    await sendN(svc, conv, 'SEL-1', 3);
    expect(emitRiskEvent).toHaveBeenCalledTimes(1);
  });

  it('block and escalate count; a violation label on a held message counts once', async () => {
    const { svc, conv, store, eng } = await setup({ verdict: verdictOf('block', { mode: 'block' }) });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'b' });
    eng.check.mockImplementation(async () => ({ ...verdictOf('escalate', { mode: 'escalate' }) }));
    const held = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'e' });
    expect((await store.getConversation(conv.conversationId)).riskState.flagTimestamps.seller).toHaveLength(2);
    // The escalate hold was already counted: its violation label must not count it again.
    await svc.onLabel({ entityType: 'message', entityId: held.messageId, label: 'violation' });
    expect((await store.getConversation(conv.conversationId)).riskState.flagTimestamps.seller).toHaveLength(2);
    // A pending_safety_check hold (partial, nothing counted yet) labelled violation counts.
    eng.check.mockImplementation(async () => ({ ...verdictOf('allow', { partial: true, mode: 'flag', wouldBe: 'allow' }) }));
    const pending = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'p' });
    expect(pending.deliveryState).toBe('held');
    await svc.onLabel({ entityType: 'message', entityId: pending.messageId, label: 'violation' });
    const c = await store.getConversation(conv.conversationId);
    expect(c.riskState.flagTimestamps.seller).toHaveLength(3);
    expect(c.status).toBe('restricted');
  });

  it('migrates a legacy flag array as seller-role', async () => {
    const { flagsByRole } = await import('../messaging/messaging-service.js');
    expect(flagsByRole({ flagTimestamps: [1, 2] })).toEqual({ buyer: [], seller: [1, 2] });
    expect(flagsByRole({})).toEqual({ buyer: [], seller: [] });
    const { svc, conv, store, emitRiskEvent } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    const t = Date.parse('2026-12-06T10:00:00Z');
    await store.updateConversation(conv.conversationId, { riskState: { flagTimestamps: [t, t], wouldBeFlags: 0, restrictedAt: null } });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'x' });
    const c = await store.getConversation(conv.conversationId);
    expect(c.riskState.flagTimestamps).toEqual({ buyer: [], seller: [t, t, t] });
    expect(c.status).toBe('restricted');
    expect(emitRiskEvent).toHaveBeenCalledTimes(1);
  });
});

describe('final fix wave — reversible restriction (A2)', () => {
  it('expires on send and on API reads once the trailing 24 h drops below the threshold', async () => {
    const { svc, conv, store, eventBus, tick } = await setup({ verdict: verdictOf('flag', { mode: 'flag' }) });
    for (const b of ['a', 'b', 'c']) await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: b });
    expect((await svc.getConversation(conv.conversationId)).status).toBe('restricted');
    tick(25 * 3600_000);
    const read = await svc.getConversation(conv.conversationId);
    expect(read).toMatchObject({ status: 'open', riskState: { liftedBy: 'expiry', restrictionLiftedAt: expect.any(String) } });
    expect(eventBus.publish).toHaveBeenCalledWith('conversation:restriction_lifted', { conversationId: conv.conversationId, status: 'open' });

    // and on send: re-restrict, expire, then a link goes through the engine
    const s2 = await setup({ verdict: verdictOf('allow') });
    await restrictNow(s2.store, s2.conv.conversationId);
    s2.tick(25 * 3600_000);
    const m = await s2.svc.send({ conversationId: s2.conv.conversationId, senderId: 'SEL-1', body: 'see https://example.org/x' });
    expect(m.deliveryState).toBe('delivered');
    expect(s2.eng.check).toHaveBeenCalledTimes(1);
    expect((await s2.store.getConversation(s2.conv.conversationId)).status).toBe('open');
  });

  it('the restricted pre-filter is skipped while the kill switch is on', async () => {
    let kill = true;
    const { svc, conv, store, eng } = await setup({ extra: { isKillSwitchOn: () => kill } });
    await restrictNow(store, conv.conversationId);
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'see https://example.org/x' });
    expect(m.deliveryState).toBe('delivered');
    expect(eng.check).toHaveBeenCalledTimes(1);
    kill = false;
    expect((await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'see https://example.org/y' })).deliveryState).toBe('blocked');
    svc.isKillSwitchOn = () => { throw new Error('controls down'); };
    expect((await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'see https://example.org/z' })).deliveryState).toBe('blocked');
  });

  it('an admin lift opens the conversation, records actor and reason, resets the flags and publishes', async () => {
    const { svc, conv, store, eventBus } = await setup();
    await expect(svc.liftRestriction(conv.conversationId, { actor: 'ana', reason: 'x' })).rejects.toMatchObject({ code: 'not_restricted', status: 409 });
    await restrictNow(store, conv.conversationId);
    await expect(svc.liftRestriction(conv.conversationId, { actor: 'ana', reason: '' })).rejects.toMatchObject({ status: 400 });
    await expect(svc.liftRestriction('CONV-NOPE', { actor: 'ana', reason: 'r' })).rejects.toMatchObject({ status: 404 });
    const out = await svc.liftRestriction(conv.conversationId, { actor: 'ana', reason: 'false positive' });
    expect(out).toMatchObject({ status: 'open', riskState: { liftedBy: 'ana', liftReason: 'false positive', flagTimestamps: { buyer: [], seller: [] } } });
    expect(eventBus.publish).toHaveBeenCalledWith('conversation:restriction_lifted', { conversationId: conv.conversationId, status: 'open' });
  });
});

describe('final fix wave — event payloads (A6) and stuck pending (C3)', () => {
  it('message:* and conversation:* payloads carry no sender, verdict, hold reason or body', async () => {
    const { svc, conv, eventBus } = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }) });
    await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'secret body' });
    for (const [type, payload] of eventBus.publish.mock.calls) {
      if (type.startsWith('message:')) expect(Object.keys(payload).sort()).toEqual(['conversationId', 'deliveryState', 'messageId']);
      if (type.startsWith('conversation:')) expect(Object.keys(payload).sort()).toEqual(['conversationId', 'status']);
      expect(JSON.stringify(payload)).not.toContain('secret body');
    }
  });

  it('the sweep turns messages stuck pending into held check_failed with a review case', async () => {
    const { svc, conv, store, createReviewCase, tick } = await setup();
    const stuck = await store.addMessage({ conversationId: conv.conversationId, senderId: 'SEL-1', senderRole: 'seller', body: 'stuck' });
    tick(120_000);
    const fresh = await store.addMessage({ conversationId: conv.conversationId, senderId: 'SEL-1', senderRole: 'seller', body: 'fresh' });
    expect(await svc.sweepStalePending({ olderThanMs: 60_000 })).toBe(1);
    expect(await store.getMessage(stuck.messageId)).toMatchObject({ deliveryState: 'held', holdReason: 'review' });
    expect((await store.getMessage(fresh.messageId)).deliveryState).toBe('pending');
    expect(createReviewCase).toHaveBeenCalledWith(expect.objectContaining({ entityId: stuck.messageId }));
  });

  it('a failed case for a stuck pending message stays check_failed and is retried by the next sweep', async () => {
    let fail = true;
    const { svc, conv, store, tick } = await setup({ reviewCaseImpl: async (a) => { if (fail) throw new Error('db down'); return a; } });
    const stuck = await store.addMessage({ conversationId: conv.conversationId, senderId: 'SEL-1', senderRole: 'seller', body: 'stuck' });
    tick(120_000);
    expect(await svc.sweepStalePending({ olderThanMs: 60_000 })).toBe(0);
    expect(await store.getMessage(stuck.messageId)).toMatchObject({ deliveryState: 'held', holdReason: 'check_failed' });
    fail = false;
    tick(120_000);
    expect(await svc.sweepStalePending({ olderThanMs: 60_000 })).toBe(1);
    expect((await store.getMessage(stuck.messageId)).holdReason).toBe('review');
  });
});

describe('sampled review stream (Task 9)', () => {
  const flush = () => new Promise(r => setImmediate(r));
  const sampler = () => ({ maybeSample: vi.fn(async () => ({ caseId: 'CASE-S', stratum: 'allow' })) });

  it('a delivered, non-partial verdict is sampled once as a message', async () => {
    const s = sampler();
    const { svc, conv } = await setup({ extra: { sampler: s } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-001', body: 'Is it available?' });
    await flush();
    expect(s.maybeSample).toHaveBeenCalledTimes(1);
    expect(s.maybeSample).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'message', sellerId: 'SEL-1', entityId: m.messageId, entityType: 'message', content: 'Is it available?',
      verdict: expect.objectContaining({ verdictId: m.verdictId }),
      extra: { conversationId: conv.conversationId, senderId: 'BUYER-P-001' }
    }));
  });

  it('held messages (review and pending_safety_check) are not sampled', async () => {
    const s = sampler();
    const a = await setup({ verdict: verdictOf('escalate', { mode: 'escalate' }), extra: { sampler: s } });
    await a.svc.send({ conversationId: a.conv.conversationId, senderId: 'SEL-1', body: 'x' });
    const b = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'flag' }), extra: { sampler: s } });
    const held = await b.svc.send({ conversationId: b.conv.conversationId, senderId: 'SEL-1', body: 'y' });
    expect(held.holdReason).toBe('pending_safety_check');
    await flush();
    expect(s.maybeSample).not.toHaveBeenCalled();
  });

  it('a partial verdict on a delivered message is not sampled on send, but its late verdict is', async () => {
    const s = sampler();
    const final = { verdictId: 'SV-late', action: 'allow', wouldBeAction: 'flag', partial: false, policyResults: [{ policyId: 'P', effectiveMode: 'shadow' }] };
    const getVerdict = vi.fn(async () => final);
    const { svc, conv } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'shadow' }), extra: { sampler: s, getVerdict } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'hello' });
    expect(m.deliveryState).toBe('delivered');
    await flush();
    expect(s.maybeSample).not.toHaveBeenCalled();
    await svc.onLateVerdict({ verdictId: m.verdictId, lateAction: 'allow' });
    expect(getVerdict).toHaveBeenCalledWith(m.verdictId);
    expect(s.maybeSample).toHaveBeenCalledTimes(1);
    expect(s.maybeSample).toHaveBeenCalledWith(expect.objectContaining({ kind: 'message', entityId: m.messageId, verdict: final }));
    expect((await svc.store.getMessage(m.messageId)).deliveryState).toBe('delivered');
  });

  it('a missing or partial late verdict is re-read once after a short delay', async () => {
    const s = sampler();
    const final = { verdictId: 'SV-late', action: 'allow', wouldBeAction: 'flag', partial: false, policyResults: [] };
    const reads = [null, final];
    const getVerdict = vi.fn(async () => reads.shift());
    const delays = [];
    const { svc, conv } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'shadow' }), extra: { sampler: s, getVerdict, sleep: async (ms) => { delays.push(ms); } } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'hello' });
    await flush();
    await svc.onLateVerdict({ verdictId: m.verdictId, lateAction: 'allow' });
    expect(getVerdict).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([300]);
    expect(s.maybeSample).toHaveBeenCalledWith(expect.objectContaining({ verdict: final }));

    const partialThenFinal = [{ ...final, partial: true }, final];
    const gv2 = vi.fn(async () => partialThenFinal.shift());
    const b = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'shadow' }), extra: { sampler: sampler(), getVerdict: gv2, sleep: async () => {} } });
    const m2 = await b.svc.send({ conversationId: b.conv.conversationId, senderId: 'SEL-1', body: 'hi' });
    await flush();
    await b.svc.onLateVerdict({ verdictId: m2.verdictId, lateAction: 'allow' });
    expect(gv2).toHaveBeenCalledTimes(2);
    expect(b.svc.sampler.maybeSample).toHaveBeenCalledWith(expect.objectContaining({ verdict: final }));
  });

  it('a complete late verdict is not re-read, and a getConversation error is contained', async () => {
    const final = { verdictId: 'SV-late', action: 'allow', partial: false, policyResults: [] };
    const getVerdict = vi.fn(async () => final);
    const sleep = vi.fn(async () => {});
    const { svc, conv, store } = await setup({ verdict: verdictOf('allow', { partial: true, mode: 'shadow' }), extra: { sampler: sampler(), getVerdict, sleep } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'hello' });
    await flush();
    store.getConversation = vi.fn(async () => { throw new Error('db down'); });
    await expect(svc.onLateVerdict({ verdictId: m.verdictId, lateAction: 'allow' })).resolves.toBeUndefined();
    expect(getVerdict).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(svc.sampler.maybeSample).not.toHaveBeenCalled();
  });

  it('a failing sampler never breaks a send', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { svc, conv } = await setup({ extra: { sampler: { maybeSample: vi.fn(async () => { throw new Error('boom'); }) } } });
    await expect(svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'ok' })).resolves.toMatchObject({ deliveryState: 'delivered' });
    await flush();
    warn.mockRestore();
  });

  it('a label on a sampled, delivered message changes nothing on the message', async () => {
    const s = sampler();
    const { svc, conv, store } = await setup({ extra: { sampler: s } });
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body: 'hello' });
    const before = await store.getMessage(m.messageId);
    await svc.onLabel({ entityType: 'message', entityId: m.messageId, label: 'violation' });
    await svc.onLabel({ entityType: 'message', entityId: m.messageId, label: 'benign' });
    const after = await store.getMessage(m.messageId);
    expect(after.deliveryState).toBe('delivered');
    expect(after).toEqual(before);
    expect((await store.getConversation(conv.conversationId)).status).toBe('open');
  });
});
