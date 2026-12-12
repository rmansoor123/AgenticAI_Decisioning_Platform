import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { createSellerAppealsRouter } from '../appeals/seller-api.js';
import { governanceFor } from '../governance/services.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TOKEN = 'unit-admin-token';
const SELLER = 'SLR-GOV-API';
let server; let base; let rt; let db; let reviewerToken; let limiter;

function runtime() {
  db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'] } });
  const put = (t, id, d) => { if (!db.tables.has(t)) db.tables.set(t, new Map()); db.tables.get(t).set(id, { data: d }); };
  put('conversations', 'CONV-A', { conversationId: 'CONV-A', sellerId: SELLER, buyerId: 'BUY-A' });
  put('messages', 'MSG-A', { messageId: 'MSG-A', conversationId: 'CONV-A', senderId: SELLER, senderRole: 'seller', deliveryState: 'blocked', verdictId: 'SV-A' });
  const verdict = { verdictId: 'SV-A', checkpoint: 'message', action: 'block', wouldBeAction: 'block', triggeredPolicyId: 'TS-MSG-PHISHING-LINK', degraded: [], policyResults: [{ policyId: 'TS-MSG-PHISHING-LINK', version: 1, wouldBe: 'block' }], contentPreview: 'private body' };
  return {
    registry: { list: () => [{ policyId: 'TS-MSG-PHISHING-LINK', mode: 'shadow' }], get: () => null },
    controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [],
    getDb: () => db, labelStore: new LabelStore({ getDb: () => db }), verdictStore: { get: async (id) => (id === 'SV-A' ? verdict : null) },
    audit: null, eventBus: { publish: () => {} }
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  limiter = new SenderRateLimiter({ perMinute: 100 });
  app.use('/api/trust-safety/seller-appeals', createSellerAppealsRouter({ getService: () => governanceFor(rt)?.appeals ?? null, ipLimiter: { tryAcquire: (k) => limiter.tryAcquire(k) } }));
  app.use('/api/trust-safety', router);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });
beforeEach(async () => {
  rt = runtime();
  setSafetyRuntime(rt);
  reviewerToken = (await governanceFor(rt).reviewers.add({ reviewerId: 'bob', actor: 'test' })).token;
});

const req = async (method, path, { body, admin = false, reviewer = null } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers['X-Safety-Admin-Token'] = TOKEN;
  if (reviewer) headers['X-Safety-Reviewer-Token'] = reviewer;
  const r = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const TEXT = 'My message only asked about tracking; please look again.';

describe('appeals API (plan e Task 6)', () => {
  it('a seller files without the admin token and sees status fields only; errors map to codes', async () => {
    const r = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    expect(r.status).toBe(201);
    expect(Object.keys(r.body.data).sort()).toEqual(['appealId', 'decidedAt', 'filedAt', 'outcome', 'status', 'targetId', 'targetType']);
    expect((await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } })).body).toMatchObject({ success: false, error: 'already_appealed' });
    expect((await req('POST', '/seller-appeals', { body: { sellerId: 'SLR-OTHER', targetType: 'message', targetId: 'MSG-A', text: TEXT } })).status).toBe(403);
    const mine = await req('GET', `/seller-appeals?sellerId=${SELLER}`);
    expect(mine.body.data).toHaveLength(1);
    expect(JSON.stringify(mine.body)).not.toContain('tracking');
  });

  it('the per-IP limiter answers 429', async () => {
    const saved = limiter;
    limiter = { tryAcquire: () => false };
    try { expect((await req('POST', '/seller-appeals', { body: {} })).status).toBe(429); } finally { limiter = saved; }
  });

  it('the queue and one appeal need the admin read token; the appeal view carries a slim verdict', async () => {
    const { body } = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    expect((await req('GET', '/governance/appeals')).status).toBe(401);
    const list = await req('GET', '/governance/appeals?status=open', { admin: true });
    expect(list.body.data.map(a => a.appealId)).toEqual([body.data.appealId]);
    const one = await req('GET', `/governance/appeals/${body.data.appealId}`, { admin: true });
    expect(one.body.data.appeal.text).toContain('tracking');
    expect(one.body.data.verdict).toMatchObject({ verdictId: 'SV-A', triggeredPolicyId: 'TS-MSG-PHISHING-LINK' });
    expect((await req('GET', '/governance/appeals/not-an-id', { admin: true })).status).toBe(400);
  });

  it('a decision needs BOTH the admin token and a reviewer token; the reviewer comes from the token, not the body', async () => {
    const { body } = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    const path = `/governance/appeals/${body.data.appealId}/decision`;
    expect((await req('POST', path, { body: { outcome: 'overturned' }, reviewer: reviewerToken })).status).toBe(401);   // no admin token
    expect((await req('POST', path, { body: { outcome: 'overturned' }, admin: true })).status).toBe(401);             // no reviewer token
    expect((await req('POST', path, { body: { outcome: 'overturned' }, admin: true, reviewer: 'bogus-token' })).status).toBe(401);
    const ok = await req('POST', path, { body: { outcome: 'overturned', actor: 'someone-else', note: 'fine' }, admin: true, reviewer: reviewerToken });
    expect(ok.status).toBe(200);
    expect(ok.body.data.decision).toMatchObject({ outcome: 'overturned', reviewerId: 'bob' });
    expect((await req('POST', path, { body: { outcome: 'upheld' }, admin: true, reviewer: reviewerToken })).body).toMatchObject({ error: 'already_decided' });
  });

  it('appeal metrics are admin-read aggregates per policy (F2); reviewers list is admin read and hash-free', async () => {
    expect((await req('GET', '/governance/appeals/metrics')).status).toBe(401);   // F2: admin read, like /labels/metrics
    const m = await req('GET', '/governance/appeals/metrics', { admin: true });
    expect(m.body.data).toEqual([expect.objectContaining({ policyId: 'TS-MSG-PHISHING-LINK', filed: 0, decided: 0 })]);
    expect((await req('GET', '/governance/reviewers')).status).toBe(401);
    const revs = await req('GET', '/governance/reviewers', { admin: true });
    expect(revs.body.data.map(r => r.reviewerId)).toEqual(['bob']);
    expect(JSON.stringify(revs.body)).not.toContain('tokenSha256');
  });
});
