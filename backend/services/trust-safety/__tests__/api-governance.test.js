/**
 * Governance API tests (plan e; extended by Tasks 6, 8, 9, 10). Unit scope: stub runtimes only, no live DB writes.
 * Integration constraint (F7): the phase-a integration suite toggles containment modes and the kill switch on the
 * live store, writing about 13 permanent audit entries per run. Accepted.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const TOKEN = 'unit-admin-token';
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });

export const baseRuntime = (extra = {}) => ({ registry: { list: () => [], get: () => null }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [], getDb: () => ({}), ...extra });
const get = async (p, admin = false) => { const r = await fetch(`${base}${p}`, { headers: admin ? { 'X-Safety-Admin-Token': TOKEN } : {} }); return { status: r.status, body: await r.json() }; };

describe('audit API (plan e Task 3)', () => {
  const entries = [{ seq: 2, type: 'control.kill_switch', actor: 'alice', summary: { on: true, reason: 'storm' } }, { seq: 1, type: 'policy.created', actor: 'bob', summary: {} }];
  const audit = {
    status: () => ({ enabled: true, appended: 2, failed: 0, retries: 0 }),
    verify: vi.fn(async () => ({ ok: true, count: 2, headSeq: 2, headHash: 'a'.repeat(64), firstBreak: null, checkedAt: 'x' })),
    list: vi.fn(async () => entries)
  };

  it('status and verify are open (counts, seqs, hashes); without an audit log they say disabled', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit/status')).body.data).toMatchObject({ enabled: true, appended: 2, failed: 0 });
    expect((await get('/governance/audit/verify')).body.data).toMatchObject({ ok: true, headSeq: 2, firstBreak: null });
    setSafetyRuntime(baseRuntime({ audit: null }));
    expect((await get('/governance/audit/status')).body.data).toEqual({ enabled: false, reason: 'apply migration 021' });
    expect((await get('/governance/audit/verify')).status).toBe(503);
  });

  it('entries need the admin read token (actor names and reasons) and pass validated filters', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit')).status).toBe(401);
    const r = await get('/governance/audit?limit=5&beforeSeq=10&type=control.kill_switch', true);
    expect(r.body.data.map(e => e.seq)).toEqual([2, 1]);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 5, beforeSeq: 10, type: 'control.kill_switch' });
    await get('/governance/audit?beforeSeq=abc&type=DROP%20TABLE', true);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 50, beforeSeq: null, type: null });
  });

  it('a missing audit table answers 503 with the migration hint', async () => {
    setSafetyRuntime(baseRuntime({ audit: { ...audit, verify: async () => { throw Object.assign(new Error('relation "safety_audit_log" does not exist'), { code: '42P01' }); } } }));
    const r = await get('/governance/audit/verify');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 021/);
  });

  it('offers no audit mutation route', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const r = await fetch(`${base}/governance/audit`, { method, headers: { 'X-Safety-Admin-Token': TOKEN, 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      expect(r.status).toBe(404);
    }
  });
});

describe('fairness API (plan e Task 8)', () => {
  it('serves the latest audit and a summary history (open: aggregates only); 404 for an unknown id; 400 for a bad id', async () => {
    const { FairnessStore } = await import('../../../agents/core/safety/governance/fairness-store.js');
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const db = fakeQueryDb();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T00:00:00.000Z' });
    const audit = await store.record({ windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z', windowDays: 7, actor: 't', source: { scans: '1-19', messages: '0', sellersMissing: '0', truncated: false }, result: { config: {}, totals: { checks: '1-19', sellers: '1-19' }, dimensions: {}, alerts: [] } });
    setSafetyRuntime(baseRuntime({ getDb: () => db, labelStore: { list: async () => [] }, verdictStore: { get: async () => null } }));
    const r = await get('/governance/fairness');
    expect(r.body.data.latest.auditId).toBe(audit.auditId);
    expect(r.body.data.history).toEqual([expect.objectContaining({ auditId: audit.auditId, alertCount: 0 })]);
    expect((await get(`/governance/fairness/${audit.auditId}`)).body.data.auditId).toBe(audit.auditId);
    expect(r.body.data.latest.actor).toBeUndefined();   // the open read carries aggregates only: no actor name
    expect(JSON.stringify(r.body)).not.toMatch(/"actor"/);
    expect((await get('/governance/fairness/FA-20200101-0000')).status).toBe(404);
    expect((await get('/governance/fairness/drop')).status).toBe(400);
  });
});
describe('coverage API (plan e Task 9)', () => {
  it('serves the matrix over the live registry; an unmapped registry policy is reported as an error', async () => {
    setSafetyRuntime(baseRuntime({ registry: { list: () => [{ policyId: 'TS-NEW-1', name: 'New' }], get: () => null } }));
    const r = await get('/governance/coverage');
    expect(r.status).toBe(200);
    expect(r.body.data.frameworks.map(f => f.key)).toEqual(['owasp_llm_2025', 'owasp_agentic', 'mitre_atlas', 'nist_ai_rmf', 'eu_ai_act', 'iso_42001']);
    expect(r.body.data.errors).toEqual(expect.arrayContaining([{ kind: 'unmapped_subject', subject: { kind: 'policy', id: 'TS-NEW-1' } }]));
  });
});

describe('cards API (plan e Task 10)', () => {
  it('serves policy cards (open) and 404s an unknown policy; model cards fail soft; appeals only with the admin token (F2)', async () => {
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const db = fakeQueryDb();
    const policy = { policyId: 'TS-MSG-PHISHING-LINK', name: 'Phishing', version: 1, mode: 'shadow', layers: ['rules'], scope: { checkpoints: ['message'] } };
    setSafetyRuntime(baseRuntime({ getDb: () => db, registry: { list: () => [policy], get: (id) => (id === policy.policyId ? policy : null) }, labelStore: { list: async () => [] }, verdictStore: { get: async () => null } }));
    const r = await get('/governance/cards');
    expect(r.status).toBe(200);
    expect(r.body.data.policies.map(c => c.policyId)).toEqual(['TS-MSG-PHISHING-LINK']);
    expect(Array.isArray(r.body.data.models.cards)).toBe(true);
    expect(r.body.data.policies[0].metrics.appeals).toBe(null);
    expect(r.body.data.policies[0].missing).toContain('appeal metrics (admin token)');
    const one = await get('/governance/cards/policies/TS-MSG-PHISHING-LINK');
    expect(one.body.data.kind).toBe('policy');
    expect(one.body.data.metrics.appeals).toBe(null);
    const admin = await get('/governance/cards/policies/TS-MSG-PHISHING-LINK', true);
    expect(admin.body.data.metrics.appeals).toMatchObject({ policyId: 'TS-MSG-PHISHING-LINK', filed: 0 });
    expect((await get('/governance/cards/policies/TS-NOPE')).status).toBe(404);
  });
});
