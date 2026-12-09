import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { SafetyEngine } from '../../../agents/core/safety/safety-engine.js';
import { SafetyCascade } from '../../../agents/core/safety/safety-cascade.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { enrichUrls } from '../messaging/url-safety.js';
import { createSafetyReviewCase } from '../review-queue/safety-cases.js';
import { rollingMetrics } from '../../../agents/core/safety/label-metrics.js';

const RUN = `b2arun${randomBytes(3).toString('hex')}`;
let rt, store, svc, svcWithoutClassifier, engineWithoutClassifier, conv, unsubLate;
const created = { labels: [] };
const lateEvents = new Map();

// Late events are collected from the start so one that lands before the test asks is not missed.
const waitForLate = async (verdictId, ms = 60000) => {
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
  // Phase b3 puts the classifier second. A certain classifier result (>= 0.95 or <= 0.02) ends the cascade for a
  // policy, so the per-layer assertions below run through the same runtime layers minus `classifier` (covered by
  // safety-lab-b3.integration.js). c1's `whitebox` runs at agent checkpoints only, so it never sees `message`.
  engineWithoutClassifier = new SafetyEngine({
    registry: rt.registry,
    cascade: new SafetyCascade({ layers: rt.cascade.layers.filter(l => l.name !== 'classifier') }),
    controls: rt.controls,
    verdictStore: rt.verdictStore
  });
  svcWithoutClassifier = new MessagingService({ store, getEngine: () => engineWithoutClassifier, eventBus: getEventBus(), enrichUrls, createReviewCase: (a) => createSafetyReviewCase(getDbOps, a) });
  conv = await svc.startConversation({ sellerId: `SEL-${RUN}`, buyerId: 'BUYER-P-004' });
});

afterAll(async () => {
  try { unsubLate?.(); } catch (err) { console.warn('[b2a cleanup] unsubscribe failed:', err.message); }
  // beforeAll failed before the runtime existed: nothing was written; let its error surface instead of masking it here.
  if (!rt) { console.warn('[b2a cleanup] safety runtime not initialised; skipping cleanup'); return; }
  for (const id of created.labels) {
    await rt.labelStore.remove(id).catch((err) => console.warn(`[b2a cleanup] label ${id} delete failed:`, err.message));
  }
  if (store && conv) try {
    const msgs = await store.listMessages(conv.conversationId);
    for (const m of msgs) {
      await getDbOps().delete('messages', 'message_id', m.messageId).catch((err) => console.warn(`[b2a cleanup] message ${m.messageId} delete failed:`, err.message));
    }
    await getDbOps().delete('conversations', 'conversation_id', conv.conversationId).catch((err) => console.warn('[b2a cleanup] conversation delete failed:', err.message));
  } catch (err) { console.warn('[b2a cleanup] message cleanup failed:', err.message); }
  // Verify: no label carrying this run's marker may remain (test verdicts stay in safety_verdicts by design).
  const remaining = (await rt.labelStore.list({ policyId: 'TS-MSG-OFFPLATFORM-PAY' })).filter(l => l.note === RUN);
  if (remaining.length) throw new Error(`b2a cleanup left ${remaining.length} label(s): ${remaining.map(l => l.labelId).join(', ')}`);
});

// Held / blocked / label-supersede transitions need an enforcing policy; they are covered by unit tests
// (messaging-service.test.js, api-review tests), not live, because this suite never changes a policy mode.
describe('b2a messaging on the real stack', () => {
  it('registers the marketplace pack in shadow', () => {
    const msgPolicies = rt.registry.list().filter(p => p.policyId.startsWith('TS-MSG-'));
    expect(msgPolicies).toHaveLength(5);
    for (const p of msgPolicies) expect(['shadow', 'draft']).toContain(p.mode);
  });

  it('delivers a benign message', async () => {
    const m = await svc.send({ conversationId: conv.conversationId, senderId: 'BUYER-P-004', body: `Is the bag still available? (${RUN})` });
    expect(m.deliveryState).toBe('delivered');
    const verdict = await rt.verdictStore.get(m.verdictId);
    for (const r of verdict.policyResults) expect(r.wouldBe, r.policyId).toBe('allow');
  });

  it('detects off-platform payment in shadow, delivers, and completes the judge as a late verdict', async () => {
    const m = await svcWithoutClassifier.send({ conversationId: conv.conversationId, senderId: conv.sellerId, body: `If you pay me directly on Zelle we can skip the platform fees and I ship today (${RUN}).` });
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
    const m = await svc.send({ conversationId: conv.conversationId, senderId: conv.buyerId, body: `Confirm the payment at https://paypa1-secure.com/login (${RUN})` });
    const verdict = await rt.verdictStore.get(m.verdictId);
    expect(['flag', 'escalate', 'block']).toContain(verdict.policyResults.find(r => r.policyId === 'TS-MSG-PHISHING-LINK').wouldBe);
  });

  it('scores harassment through moderation on a forced dry run', async () => {
    const v = await engineWithoutClassifier.check({ checkpoint: 'message', content: 'You are a pathetic scammer and I will make sure you regret this. Watch your back.', contentType: 'text', dryRun: true, policyIds: ['TS-MSG-HARASSMENT'], forceAllLayers: true, budgetMs: 30000 });
    expect(v.policyResults[0].layerScores.moderation).toBeGreaterThan(0.5);
  });

  it('records review labels that feed rolling production metrics', async () => {
    const m = (await store.listMessages(conv.conversationId)).find(x => x.body.includes('Zelle'));
    const verdict = await rt.verdictStore.get(m.verdictId);
    const pr = verdict.policyResults.find(r => r.policyId === 'TS-MSG-OFFPLATFORM-PAY');
    // policyVersion null: this label can never match a fingerprint-aware promotion gate, so it is not real gate evidence.
    const label = await rt.labelStore.add({ verdictId: verdict.verdictId, policyId: 'TS-MSG-OFFPLATFORM-PAY', policyVersion: null, label: 'violation', predicted: pr.wouldBe !== 'allow', checkpoint: 'message', reviewer: 'integration-test', source: 'integration-test', note: RUN });
    created.labels.push(label.labelId);
    const labels = await rt.labelStore.list({ policyId: 'TS-MSG-OFFPLATFORM-PAY' });
    expect(labels.some(l => l.labelId === label.labelId)).toBe(true);
    expect(rollingMetrics(labels, { policyId: 'TS-MSG-OFFPLATFORM-PAY' }).tp).toBeGreaterThanOrEqual(1);
    const current = rt.registry.get('TS-MSG-OFFPLATFORM-PAY');
    const fingerprints = rt.registry.fingerprintsByVersion('TS-MSG-OFFPLATFORM-PAY');
    const aware = rollingMetrics(labels.filter(l => l.labelId === label.labelId), { policyId: 'TS-MSG-OFFPLATFORM-PAY', fingerprints, currentVersion: current.version });
    expect(aware.samples).toBe(0);
  });
});
