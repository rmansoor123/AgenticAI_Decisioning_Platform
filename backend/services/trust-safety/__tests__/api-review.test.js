import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server, base;
const TOKEN = 'test-admin-token';
const cases = new Map([
  ['CASE-AAAA0001', { data: { caseId: 'CASE-AAAA0001', type: 'trust_safety', checkpoint: 'MESSAGE_REVIEW', priority: 'HIGH', status: 'OPEN', verdictId: 'SV-1', entityType: 'message', entityId: 'MSG-1', content: 'pay me on zelle', createdAt: '2026-12-06T10:00:00Z' } }],
  ['CASE-AAAA0002', { data: { caseId: 'CASE-AAAA0002', type: 'trust_safety', checkpoint: 'SAFETY_APPROVAL', priority: 'LOW', status: 'OPEN', verdictId: null, createdAt: '2026-12-06T11:00:00Z' } }],
  ['CASE-OTHER', { data: { caseId: 'CASE-OTHER', checkpoint: 'onboarding', status: 'OPEN', createdAt: '2026-12-06T12:00:00Z' } }]
]);
const db = {
  getAll: async (t) => (t === 'cases' ? [...cases.values()] : []),
  getById: async (t, _pk, id) => (t === 'cases' ? cases.get(id) || null : null),
  insert: vi.fn(async (t, _pk, id, data) => { if (t === 'cases') cases.set(id, { data }); })
};
const labels = [];
let labelSeq = 0;
const runtime = {
  registry: { get: (id) => (['TS-MSG-OFFPLATFORM-PAY', 'P2'].includes(id) ? { policyId: id } : null), list: () => [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', mode: 'shadow' }] },
  autoDemoter: { run: vi.fn(async () => ({ refreshed: ['X'], demoted: [] })) },
  verdictStore: { get: vi.fn(async (id) => (id === 'SV-1' ? { verdictId: 'SV-1', checkpoint: 'message', policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', version: 3, wouldBe: 'flag' }, { policyId: 'P2', wouldBe: 'allow' }] } : null)) },
  labelStore: {
    add: vi.fn(async (l) => { const rec = { labelId: `LBL-${++labelSeq}`, ...l }; labels.push(rec); return rec; }),
    list: vi.fn(async ({ caseId, policyId, verdictId } = {}) => labels.filter(l => (!caseId || l.caseId === caseId) && (!policyId || l.policyId === policyId) && (!verdictId || l.verdictId === verdictId))),
    remove: vi.fn(async (id) => { const i = labels.findIndex(l => l.labelId === id); if (i >= 0) labels.splice(i, 1); })
  },
  exemplars: { add: vi.fn(async (e) => ({ exemplarId: 'EX-1', ...e })) },
  eventBus: { publish: vi.fn() },
  getDb: () => db,
  controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }
};

beforeAll(() => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  setSafetyRuntime(runtime);
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });
const adminGet = (path) => fetch(base + path, { headers: { 'x-safety-admin-token': TOKEN } });
const send = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-safety-admin-token': TOKEN }, body: body && JSON.stringify(body) });

describe('review queue API', () => {
  it('lists only trust_safety cases, priority first', async () => {
    const { data } = await (await adminGet('/review/cases')).json();
    expect(data.map(c => c.caseId)).toEqual(['CASE-AAAA0001', 'CASE-AAAA0002']);
  });

  it('returns case detail with verdict and labels', async () => {
    const { data } = await (await adminGet('/review/cases/CASE-AAAA0001')).json();
    expect(data.case.caseId).toBe('CASE-AAAA0001');
    expect(data.verdict.verdictId).toBe('SV-1');
    expect(data.labels).toEqual([]);
    expect((await adminGet('/review/cases/CASE-OTHER')).status).toBe(404);
  });

  it('labels a case: stores predicted, resolves the case, adds an exemplar, publishes', async () => {
    const res = await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'ana', label: 'violation', policyId: 'TS-MSG-OFFPLATFORM-PAY', addToExemplars: true, note: 'clear' });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(runtime.labelStore.add).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'CASE-AAAA0001', verdictId: 'SV-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', policyVersion: 3, label: 'violation', predicted: true, reviewer: 'ana', checkpoint: 'message', source: 'review_queue' }));
    expect(data.case).toMatchObject({ status: 'RESOLVED', resolution: { label: 'violation', policyId: 'TS-MSG-OFFPLATFORM-PAY', reviewer: 'ana' } });
    expect(runtime.exemplars.add).toHaveBeenCalledWith(expect.objectContaining({ policyId: 'TS-MSG-OFFPLATFORM-PAY', text: 'pay me on zelle', label: 'violation', source: 'review_queue', actor: 'ana', verdictId: 'SV-1' }));
    expect(runtime.eventBus.publish).toHaveBeenCalledWith('safety:label:recorded', expect.objectContaining({ caseId: 'CASE-AAAA0001', label: 'violation', entityType: 'message', entityId: 'MSG-1' }));
  });

  it('needs_context keeps the case in review and never adds an exemplar', async () => {
    runtime.exemplars.add.mockClear();
    const { data } = await (await send('POST', '/review/cases/CASE-AAAA0002/label', { actor: 'ana', label: 'needs_context', policyId: 'P2', addToExemplars: true })).json();
    expect(data.case.status).toBe('IN_REVIEW');
    expect(data.label.predicted).toBeNull();
    expect(runtime.exemplars.add).not.toHaveBeenCalled();
  });

  it('validates input', async () => {
    expect((await send('POST', '/review/cases/CASE-AAAA0001/label', { label: 'violation', policyId: 'P2' })).status).toBe(400);
    expect((await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'a', label: 'maybe', policyId: 'P2' })).status).toBe(400);
    expect((await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'a', label: 'benign', policyId: 'NOPE' })).status).toBe(404);
    expect((await send('POST', '/review/cases/CASE-NOPE/label', { actor: 'a', label: 'benign', policyId: 'P2' })).status).toBe(404);
    expect((await fetch(`${base}/review/cases/CASE-AAAA0001/label`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
  });

  it('labels a verdict directly and lists labels', async () => {
    const res = await send('POST', '/labels', { actor: 'ana', verdictId: 'SV-1', policyId: 'P2', label: 'violation' });
    expect(res.status).toBe(201);
    expect((await res.json()).data.label).toMatchObject({ predicted: false, source: 'inspector', caseId: null });
    expect((await send('POST', '/labels', { actor: 'ana', verdictId: 'SV-404', policyId: 'P2', label: 'benign' })).status).toBe(404);
    const { data } = await (await adminGet('/labels?policyId=P2')).json();
    expect(data.length).toBeGreaterThanOrEqual(1);
  });

  it('a label on a verdict of a local, not calibrated model says so', async () => {
    const verdict = { verdictId: 'SV-1', checkpoint: 'message', policyResults: [{ policyId: 'P2', wouldBe: 'flag', uncalibrated: true }] };
    for (const [path, body] of [['/labels', { verdictId: 'SV-1' }], ['/review/cases/CASE-AAAA0001/label', {}]]) {
      runtime.verdictStore.get.mockResolvedValueOnce(verdict);
      const { data } = await (await send('POST', path, { actor: 'ana', policyId: 'P2', label: 'benign', ...body })).json();
      expect(data.label.uncalibrated).toBe(true);
    }
  });

  it('relabelling supersedes: exactly one label remains, latest wins', async () => {
    const PAY = 'TS-MSG-OFFPLATFORM-PAY';
    const r1 = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'ana', label: 'benign', policyId: PAY })).json();
    expect(r1.data.supersededLabelIds.length).toBeGreaterThanOrEqual(0);
    const r2 = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'bo', label: 'violation', policyId: PAY })).json();
    expect(r2.data.supersededLabelIds).toEqual([r1.data.label.labelId]);
    const mine = labels.filter(l => l.verdictId === 'SV-1' && l.policyId === PAY);
    expect(mine).toHaveLength(1);
    expect(mine[0].label).toBe('violation');
  });

  it('relabel keeps an appeal label and accumulates case.reviewers (plan e F1)', async () => {
    const PAY = 'TS-MSG-OFFPLATFORM-PAY';
    await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'Alice ', label: 'violation', policyId: PAY });
    const appealLabel = await runtime.labelStore.add({ verdictId: 'SV-1', caseId: 'CASE-AAAA0001', policyId: PAY, label: 'benign', reviewer: 'zed', source: 'appeal' });
    const r2 = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'bob', label: 'violation', policyId: PAY })).json();
    expect(r2.data.supersededLabelIds).not.toContain(appealLabel.labelId);
    expect(labels.some(l => l.labelId === appealLabel.labelId)).toBe(true);
    expect(r2.data.case.resolution.reviewer).toBe('bob');
    expect(r2.data.case.reviewers).toEqual(expect.arrayContaining(['alice', 'bob']));
    const r3 = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'carol', label: 'needs_context', policyId: PAY })).json();
    expect(r3.data.case.reviewers).toEqual(expect.arrayContaining(['alice', 'bob', 'carol']));
    await runtime.labelStore.remove(appealLabel.labelId); // keep shared label state clean for later tests
  });

  it('superseding carries earlier reviewers forward, including through a chain and the inspector route (plan e I1)', async () => {
    const PAY = 'TS-MSG-OFFPLATFORM-PAY';
    labels.splice(0, labels.length, ...labels.filter(l => !(l.verdictId === 'SV-1' && l.policyId === PAY))); // isolate from earlier tests
    await send('POST', '/labels', { actor: 'Alice', verdictId: 'SV-1', policyId: PAY, label: 'violation' });
    const r2 = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'bob', label: 'benign', policyId: PAY })).json();
    expect(r2.data.label.supersededReviewers).toEqual(['alice']);
    const r3 = await (await send('POST', '/labels', { actor: 'carol', verdictId: 'SV-1', policyId: PAY, label: 'violation' })).json();
    expect(r3.data.label.supersededReviewers.sort()).toEqual(['alice', 'bob']);
    expect(r3.data.supersededLabelIds).toHaveLength(1);
    labels.splice(0, labels.length, ...labels.filter(l => l.labelId !== r3.data.label.labelId)); // keep shared label state clean
  });

  it('inspector label supersedes a queue label for the same verdict/policy', async () => {
    const PAY = 'TS-MSG-OFFPLATFORM-PAY';
    const q = await (await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'ana', label: 'violation', policyId: PAY })).json();
    const r = await (await send('POST', '/labels', { actor: 'bo', verdictId: 'SV-1', policyId: PAY, label: 'benign' })).json();
    expect(r.data.supersededLabelIds).toEqual([q.data.label.labelId]);
    expect(labels.filter(l => l.verdictId === 'SV-1' && l.policyId === PAY)).toHaveLength(1);
  });

  it('rejects a policy the verdict did not evaluate and writes nothing', async () => {
    runtime.labelStore.add.mockClear(); db.insert.mockClear();
    const before = labels.length;
    runtime.registry.get = (id) => ({ policyId: id });
    const res = await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'a', label: 'benign', policyId: 'TS-NOT-IN-VERDICT' });
    const res2 = await send('POST', '/labels', { actor: 'a', verdictId: 'SV-1', policyId: 'TS-NOT-IN-VERDICT', label: 'benign' });
    runtime.registry.get = (id) => (['TS-MSG-OFFPLATFORM-PAY', 'P2'].includes(id) ? { policyId: id } : null);
    expect(res.status).toBe(400);
    expect(res2.status).toBe(400);
    expect(runtime.labelStore.add).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(labels.length).toBe(before);
  });

  it('exemplar failure still returns 201 with exemplarError; label and case written', async () => {
    runtime.exemplars.add.mockRejectedValueOnce(new Error('vector down'));
    runtime.eventBus.publish.mockClear();
    const res = await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'ana', label: 'violation', policyId: 'TS-MSG-OFFPLATFORM-PAY', addToExemplars: true });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data.exemplarError).toContain('vector down');
    expect(data.exemplar).toBeNull();
    expect(cases.get('CASE-AAAA0001').data.status).toBe('RESOLVED');
    expect(labels.some(l => l.labelId === data.label.labelId)).toBe(true);
    expect(runtime.eventBus.publish).toHaveBeenCalledWith('safety:label:recorded', expect.anything());
  });

  it('needs_context writes lastReview and no resolution', async () => {
    const { data } = await (await send('POST', '/review/cases/CASE-AAAA0002/label', { actor: 'ana', label: 'needs_context', policyId: 'P2' })).json();
    expect(data.case.status).toBe('IN_REVIEW');
    expect(data.case.lastReview).toMatchObject({ label: 'needs_context', policyId: 'P2', reviewer: 'ana' });
    expect(data.case.resolution).toBeUndefined();
  });

  it('POST /labels without the admin token is 401', async () => {
    const res = await fetch(`${base}/labels`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: 'a', verdictId: 'SV-1', policyId: 'P2', label: 'benign' }) });
    expect(res.status).toBe(401);
  });
  it('serves rolling label metrics and runs auto-demotion on demand', async () => {
    const { data } = await (await adminGet('/labels/metrics')).json();
    expect(data[0]).toMatchObject({ policyId: 'TS-MSG-OFFPLATFORM-PAY', mode: 'shadow', samples: expect.any(Number) });
    const run = await (await send('POST', '/auto-demotion/run', { actor: 'ana' })).json();
    expect(run.data).toEqual({ refreshed: ['X'], demoted: [] });
    const anon = await fetch(`${base}/auto-demotion/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: 'ana' }) });
    expect([401, 403]).toContain(anon.status);
    expect(runtime.autoDemoter.run).toHaveBeenCalledTimes(1);
  });
});

describe('final fix wave — read gates (A6) and restriction lift (A2)', () => {
  it('review and label reads need the admin token', async () => {
    for (const path of ['/review/cases', '/review/cases/CASE-AAAA0001', '/labels', '/labels/metrics']) {
      const r = await fetch(base + path);
      expect(r.status).toBe(401);
      expect((await r.json()).adminRequired).toBe(true);
      expect((await fetch(base + path, { headers: { 'x-safety-admin-token': 'wrong' } })).status).toBe(401);
    }
    const prev = process.env.SAFETY_ADMIN_TOKEN;
    delete process.env.SAFETY_ADMIN_TOKEN;
    try { expect((await fetch(`${base}/review/cases`)).status).toBe(503); } finally { process.env.SAFETY_ADMIN_TOKEN = prev; }
  });

  it('message-checkpoint verdicts need the admin token; agent verdicts stay open', async () => {
    const verdicts = [
      { verdictId: 'SV-1', checkpoint: 'message', contentPreview: 'pay me on zelle', policyResults: [] },
      { verdictId: 'SV-A', checkpoint: 'agent_input', contentPreview: 'hi', policyResults: [] }
    ];
    runtime.verdictStore.getRecent = vi.fn(() => verdicts);
    runtime.verdictStore.list = vi.fn(async () => verdicts);
    runtime.verdictStore.get.mockImplementation(async (id) => verdicts.find(v => v.verdictId === id) || null);
    expect((await fetch(`${base}/verdicts/SV-1`)).status).toBe(401);
    expect((await adminGet('/verdicts/SV-1')).status).toBe(200);
    expect((await fetch(`${base}/verdicts/SV-A`)).status).toBe(200);
    expect((await (await fetch(`${base}/verdicts`)).json()).data.map(v => v.verdictId)).toEqual(['SV-A']);
    expect((await (await adminGet('/verdicts')).json()).data.map(v => v.verdictId)).toEqual(['SV-1', 'SV-A']);
    expect((await (await fetch(`${base}/verdicts/recent`)).json()).data.map(v => v.verdictId)).toEqual(['SV-A']);
    expect((await (await adminGet('/verdicts/recent')).json()).data.map(v => v.verdictId)).toEqual(['SV-1', 'SV-A']);
    expect((await fetch(`${base}/verdicts?checkpoint=message`)).status).toBe(401);
  });

  it('POST /messaging/conversations/:id/lift-restriction is admin-gated, needs actor + reason and maps service errors', async () => {
    const { setMessagingService } = await import('../api/index.js');
    const { MessagingError } = await import('../messaging/errors.js');
    const anon = await fetch(`${base}/messaging/conversations/CONV-1/lift-restriction`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: 'ana', reason: 'r' }) });
    expect(anon.status).toBe(401);
    setMessagingService(null);
    expect((await send('POST', '/messaging/conversations/CONV-1/lift-restriction', { actor: 'ana', reason: 'r' })).status).toBe(503);
    const liftRestriction = vi.fn(async (id, { reason }) => {
      if (id === 'CONV-NOPE') throw new MessagingError('conversation_not_found', 404);
      if (!reason) throw new MessagingError('invalid_request', 400, 'reason is required');
      return { conversationId: id, status: 'open', riskState: { liftedBy: 'ana' } };
    });
    setMessagingService({ liftRestriction });
    try {
      expect((await send('POST', '/messaging/conversations/CONV-1/lift-restriction', { reason: 'r' })).status).toBe(400);
      expect((await send('POST', '/messaging/conversations/CONV-1/lift-restriction', { actor: 'ana' })).status).toBe(400);
      expect((await send('POST', '/messaging/conversations/CONV-NOPE/lift-restriction', { actor: 'ana', reason: 'r' })).status).toBe(404);
      const ok = await send('POST', '/messaging/conversations/CONV-1/lift-restriction', { actor: 'ana', reason: 'false positive' });
      expect(ok.status).toBe(200);
      expect((await ok.json()).data).toMatchObject({ status: 'open' });
      expect(liftRestriction).toHaveBeenLastCalledWith('CONV-1', { actor: 'ana', reason: 'false positive' });
    } finally { setMessagingService(null); }
  });
});
