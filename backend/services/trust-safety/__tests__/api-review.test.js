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
const runtime = {
  registry: { get: (id) => (['TS-MSG-OFFPLATFORM-PAY', 'P2'].includes(id) ? { policyId: id } : null), list: () => [] },
  verdictStore: { get: vi.fn(async (id) => (id === 'SV-1' ? { verdictId: 'SV-1', checkpoint: 'message', policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', wouldBe: 'flag' }, { policyId: 'P2', wouldBe: 'allow' }] } : null)) },
  labelStore: {
    add: vi.fn(async (l) => { const rec = { labelId: `LBL-${labels.length + 1}`, ...l }; labels.push(rec); return rec; }),
    list: vi.fn(async ({ caseId, policyId } = {}) => labels.filter(l => (!caseId || l.caseId === caseId) && (!policyId || l.policyId === policyId)))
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
const send = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-safety-admin-token': TOKEN }, body: body && JSON.stringify(body) });

describe('review queue API', () => {
  it('lists only trust_safety cases, priority first', async () => {
    const { data } = await (await fetch(`${base}/review/cases`)).json();
    expect(data.map(c => c.caseId)).toEqual(['CASE-AAAA0001', 'CASE-AAAA0002']);
  });

  it('returns case detail with verdict and labels', async () => {
    const { data } = await (await fetch(`${base}/review/cases/CASE-AAAA0001`)).json();
    expect(data.case.caseId).toBe('CASE-AAAA0001');
    expect(data.verdict.verdictId).toBe('SV-1');
    expect(data.labels).toEqual([]);
    expect((await fetch(`${base}/review/cases/CASE-OTHER`)).status).toBe(404);
  });

  it('labels a case: stores predicted, resolves the case, adds an exemplar, publishes', async () => {
    const res = await send('POST', '/review/cases/CASE-AAAA0001/label', { actor: 'ana', label: 'violation', policyId: 'TS-MSG-OFFPLATFORM-PAY', addToExemplars: true, note: 'clear' });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(runtime.labelStore.add).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'CASE-AAAA0001', verdictId: 'SV-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'violation', predicted: true, reviewer: 'ana', checkpoint: 'message', source: 'review_queue' }));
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
    const { data } = await (await fetch(`${base}/labels?policyId=P2`)).json();
    expect(data.length).toBeGreaterThanOrEqual(1);
  });
});
