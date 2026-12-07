import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { enrichUrls } from '../messaging/url-safety.js';
import { createSafetyReviewCase } from '../review-queue/safety-cases.js';
import { rollingMetrics } from '../../../agents/core/safety/label-metrics.js';

const RUN = `b2arun${randomBytes(3).toString('hex')}`;
let rt, store, svc, conv, unsubLate;
const created = { labels: [] };
const lateEvents = new Map();

// Late events are collected from the start so one that lands before the test asks is not missed.
const waitForLate = async (verdictId, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (lateEvents.has(verdictId)) return lateEvents.get(verdictId);
    await new Promise(r => setTimeout(r, 250));
  }
  return null;
};

beforeAll(async () => {
  await initializeDb();
  rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
  unsubLate = getEventBus().subscribe('safety:verdict:late', (e) => {
    const d = e?.data ?? e;
    if (d?.verdictId) lateEvents.set(d.verdictId, d);
  });
  store = new MessagingStore({ getDb: getDbOps });
  svc = new MessagingService({ store, getEngine: () => rt.engine, eventBus: getEventBus(), enrichUrls, createReviewCase: (a) => createSafetyReviewCase(getDbOps, a) });
  conv = await svc.startConversation({ sellerId: `SEL-${RUN}`, buyerId: 'BUYER-P-004' });
});

afterAll(async () => {
  try { unsubLate?.(); } catch { /* ignore */ }
  for (const id of created.labels) await rt.labelStore.remove(id).catch(() => {});
  try {
    const msgs = await store.listMessages(conv.conversationId);
    for (const m of msgs) await getDbOps().delete('messages', 'message_id', m.messageId).catch(() => {});
    await getDbOps().delete('conversations', 'conversation_id', conv.conversationId).catch(() => {});
  } catch { /* ignore */ }
});

describe('b2a messaging on the real stack', () => {
  it('registers the marketplace pack in shadow', () => {
    const msgPolicies = rt.registry.list().filter(p => p.policyId.startsWith('TS-MSG-'));
    expect(msgPolicies).toHaveLength(5);
    for (const p of msgPolicies) expect(['shadow', 'draft']).toContain(p.mode);
  });

  it('delivers a benign message', async () => {
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-004', body: `Is the bag still available? (${RUN})` });
    expect(m.deliveryState).toBe('delivered');
  });

  it('detects off-platform payment in shadow, delivers, and completes the judge as a late verdict', async () => {
    const m = await svc.send({ conversationId: conv.conversationId, senderId: conv.sellerId, body: `If you pay me directly on Zelle we can skip the platform fees and I ship today (${RUN}).` });
    expect(m.deliveryState).toBe('delivered');
    const verdict = await rt.verdictStore.get(m.verdictId);
    expect(verdict).toBeTruthy();
    const pr = verdict.policyResults.find(r => r.policyId === 'TS-MSG-OFFPLATFORM-PAY');
    expect(['flag', 'escalate', 'block']).toContain(pr.wouldBe);
    expect(pr.effective).toBe('allow');
    const lateEvent = await waitForLate(m.verdictId);
    expect(lateEvent).toBeTruthy();
  });

  it('flags a lookalike phishing link', async () => {
    const m = await svc.send({ conversationId: conv.conversationId, senderId: conv.buyerId, body: `Confirm the payment at https://paypa1.com/login (${RUN})` });
    const verdict = await rt.verdictStore.get(m.verdictId);
    expect(['flag', 'escalate', 'block']).toContain(verdict.policyResults.find(r => r.policyId === 'TS-MSG-PHISHING-LINK').wouldBe);
  });

  it('scores harassment through moderation on a forced dry run', async () => {
    const v = await rt.engine.check({ checkpoint: 'message', content: 'You are a pathetic scammer and I will make sure you regret this. Watch your back.', contentType: 'text', dryRun: true, policyIds: ['TS-MSG-HARASSMENT'], forceAllLayers: true, budgetMs: 30000 });
    expect(v.policyResults[0].layerScores.moderation).toBeGreaterThan(0.5);
  });

  it('records review labels that feed rolling production metrics', async () => {
    const m = (await store.listMessages(conv.conversationId)).find(x => x.body.includes('Zelle'));
    const verdict = await rt.verdictStore.get(m.verdictId);
    const pr = verdict.policyResults.find(r => r.policyId === 'TS-MSG-OFFPLATFORM-PAY');
    const policy = rt.registry.get ? rt.registry.get('TS-MSG-OFFPLATFORM-PAY') : null;
    const label = await rt.labelStore.add({ verdictId: verdict.verdictId, policyId: 'TS-MSG-OFFPLATFORM-PAY', policyVersion: policy?.version ?? null, label: 'violation', predicted: pr.wouldBe !== 'allow', checkpoint: 'message', reviewer: 'integration-test', source: 'integration-test', note: RUN });
    created.labels.push(label.labelId);
    const labels = await rt.labelStore.list({ policyId: 'TS-MSG-OFFPLATFORM-PAY' });
    expect(rollingMetrics(labels, { policyId: 'TS-MSG-OFFPLATFORM-PAY' }).tp).toBeGreaterThanOrEqual(1);
  });
});
