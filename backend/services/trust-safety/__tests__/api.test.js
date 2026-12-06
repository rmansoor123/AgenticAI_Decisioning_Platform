// backend/services/trust-safety/__tests__/api.test.js
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import router, { setSafetyInitError } from '../api/index.js';
import { registerApprovalCaseSubscriber } from '../review-queue/approval-cases.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { PolicyGateError } from '../../../agents/core/safety/policy-registry.js';

let server, base;
const runtime = {
  registry: {
    list: () => [{ policyId: 'P1', mode: 'shadow' }],
    get: (id) => (id === 'P1' ? { policyId: 'P1', mode: 'shadow', versions: [{ version: 1 }, { version: 2 }] } : null),
    update: vi.fn(async (id, changes) => {
      if (changes.thresholds && changes.thresholds.flag > changes.thresholds.block) throw new Error('Invalid policy P1: thresholds must satisfy 0 <= flag <= escalate <= block <= 1');
      return { policyId: id, ...changes };
    }),
    setMode: vi.fn(async (id, mode, opts) => { if (!opts.overrideGates) throw new PolicyGateError('gates', { passed: false }); return { policyId: id, mode }; }),
    rollback: vi.fn(async (id, version) => ({ policyId: id, version: version + 2 }))
  },
  controls: {
    snapshot: () => ({ killSwitch: { on: false }, quarantined: {} }),
    setKillSwitch: vi.fn(async (on, { actor }) => ({ killSwitch: { on, actor }, quarantined: {} })),
    quarantine: vi.fn(async (agentId) => ({ killSwitch: { on: false }, quarantined: { [agentId]: {} } })),
    release: vi.fn(async () => ({ killSwitch: { on: false }, quarantined: {} }))
  },
  cascade: { installedLayerNames: () => ['rules', 'moderation'] },
  engine: { check: vi.fn(async (args) => ({ verdictId: 'SV-DRY', dryRun: args.dryRun, action: 'allow' })) },
  verdictStore: { getStats: () => ({ total: 3 }), getRecent: () => [{ verdictId: 'SV-1' }], list: vi.fn(async () => [{ verdictId: 'SV-1' }]), get: vi.fn(async (id) => (id === 'SV-1' ? { verdictId: 'SV-1' } : null)) },
  events: { getStats: () => ({ violations: 1 }), getRecent: () => [], list: vi.fn(async () => []) },
  manifests: { list: () => [{ agentId: 'PAYOUT_RISK' }], setMode: vi.fn(async (id, mode) => ({ agentId: id, mode })), approveDiscoveredTool: vi.fn(async (id, tool) => ({ agentId: id, approvedDiscoveredTools: [tool] })) }
};

beforeAll(async () => {
  process.env.SAFETY_ADMIN_TOKEN = 'test-admin-token';
  setSafetyRuntime(runtime);
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });

const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-safety-admin-token': 'test-admin-token' }, body: JSON.stringify(body) });

describe('trust-safety API', () => {
  it('reports status', async () => {
    const res = await (await fetch(`${base}/status`)).json();
    expect(res.data).toMatchObject({ enabled: true, layers: ['rules', 'moderation'], policyCount: 1 });
  });

  it('runs dry-run checks', async () => {
    const res = await (await post('/check', { checkpoint: 'agent_input', content: 'x' })).json();
    expect(res.data.dryRun).toBe(true);
    expect((await post('/check', { content: 'x' })).status).toBe(400);
  });

  it('requires an actor on every mutation', async () => {
    expect((await post('/controls/kill-switch', { on: true })).status).toBe(400);
    expect((await post('/controls/kill-switch', { on: true, actor: 'alice', reason: 'test' })).status).toBe(200);
    expect((await fetch(`${base}/policies/P1`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-safety-admin-token': 'test-admin-token' }, body: JSON.stringify({ changes: { name: 'x' } }) })).status).toBe(400);
  });

  it('rejects mode changes through PATCH', async () => {
    const res = await fetch(`${base}/policies/P1`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-safety-admin-token': 'test-admin-token' }, body: JSON.stringify({ changes: { mode: 'block' }, actor: 'alice' }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/POST \/policies\/:policyId\/mode/);
    expect(runtime.registry.update).not.toHaveBeenCalledWith('P1', expect.objectContaining({ mode: 'block' }), expect.anything());
  });

  it('returns 409 when promotion gates fail', async () => {
    const res = await post('/policies/P1/mode', { mode: 'block', actor: 'alice' });
    expect(res.status).toBe(409);
    expect((await post('/policies/P1/mode', { mode: 'block', actor: 'alice', overrideGates: true, reason: 'incident' })).status).toBe(200);
  });

  it('returns 404 for unknown verdicts and policies', async () => {
    expect((await fetch(`${base}/verdicts/SV-NOPE`)).status).toBe(404);
    expect((await fetch(`${base}/policies/NOPE`)).status).toBe(404);
  });

  it('manages containment manifests', async () => {
    expect((await post('/manifests/PAYOUT_RISK/mode', { mode: 'enforce', actor: 'alice' })).status).toBe(200);
    expect((await post('/manifests/PAYOUT_RISK/discovered-tools', { toolName: 'mcp_x', actor: 'alice' })).status).toBe(200);
  });

  it('returns 503 with the init error when the runtime is missing', async () => {
    setSafetyRuntime(null);
    setSafetyInitError(new Error('Missing safety tables: safety_policies'));
    const res = await fetch(`${base}/status`);
    expect(res.status).toBe(503);
    expect((await res.json()).data.error).toMatch(/Missing safety tables/);
    setSafetyRuntime(runtime);
    setSafetyInitError(null);
  });
});

describe('input validation and error handling', () => {
  const patch = (path, body) => fetch(base + path, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-safety-admin-token': 'test-admin-token' }, body: JSON.stringify(body) });

  it('validates policy mode changes', async () => {
    expect((await post('/policies/NOPE/mode', { mode: 'block', actor: 'a' })).status).toBe(404);
    expect((await post('/policies/P1/mode', { mode: 'bogus', actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/mode', { actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/mode', { mode: 'block', actor: 'a', overrideGates: true })).status).toBe(400);
    expect((await post('/policies/P1/mode', { mode: 'block', actor: 'a', overrideGates: true, reason: '  ' })).status).toBe(400);
  });

  it('validates rollback', async () => {
    expect((await post('/policies/NOPE/rollback', { version: 1, actor: 'a' })).status).toBe(404);
    expect((await post('/policies/P1/rollback', { actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/rollback', { version: 'abc', actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/rollback', { version: '', actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/rollback', { version: 1.5, actor: 'a' })).status).toBe(400);
    expect((await post('/policies/P1/rollback', { version: 99, actor: 'a' })).status).toBe(404);
    expect((await post('/policies/P1/rollback', { version: 1, actor: 'a' })).status).toBe(200);
  });

  it('rejects metrics/promotionGates and invalid thresholds on PATCH with 400', async () => {
    const m = await patch('/policies/P1', { changes: { metrics: { sampleSize: 999 } }, actor: 'a' });
    expect(m.status).toBe(400);
    expect((await patch('/policies/P1', { changes: { promotionGates: { minSamples: 0 } }, actor: 'a' })).status).toBe(400);
    const t = await patch('/policies/P1', { changes: { thresholds: { flag: 0.9, escalate: 0.5, block: 0.1 } }, actor: 'a' });
    expect(t.status).toBe(400);
    expect((await t.json()).error).toMatch(/^Invalid policy/);
  });

  it('requires PATCH changes to be a plain object', async () => {
    expect((await patch('/policies/P1', { changes: [1], actor: 'a' })).status).toBe(400);
    expect((await patch('/policies/P1', { changes: null, actor: 'a' })).status).toBe(400);
    expect((await patch('/policies/P1', { changes: 'x', actor: 'a' })).status).toBe(400);
    expect((await patch('/policies/P1', { actor: 'a' })).status).toBe(400);
  });

  it('validates manifest mode', async () => {
    expect((await post('/manifests/PAYOUT_RISK/mode', { mode: 'bogus', actor: 'a' })).status).toBe(400);
    expect((await post('/manifests/PAYOUT_RISK/mode', { actor: 'a' })).status).toBe(400);
  });

  it('requires a boolean kill-switch value', async () => {
    runtime.controls.setKillSwitch.mockClear();
    expect((await post('/controls/kill-switch', { on: 'false', actor: 'a' })).status).toBe(400);
    expect((await post('/controls/kill-switch', { actor: 'a' })).status).toBe(400);
    expect(runtime.controls.setKillSwitch).not.toHaveBeenCalled();
  });

  it('does not leak internal error messages', async () => {
    const orig = runtime.controls.snapshot;
    runtime.controls.snapshot = () => { throw new Error('secret db detail'); };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await fetch(`${base}/controls`);
    runtime.controls.snapshot = orig;
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('Internal error');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('clamps limit', async () => {
    runtime.verdictStore.list.mockClear();
    await fetch(`${base}/verdicts?limit=99999`);
    expect(runtime.verdictStore.list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 500 }));
    await fetch(`${base}/verdicts?limit=abc`);
    expect(runtime.verdictStore.list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100 }));
    await fetch(`${base}/verdicts?limit=-5`);
    expect(runtime.verdictStore.list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100 }));
  });
});

describe('approval case subscriber', () => {
  it('creates a trust_safety case for every approval request', async () => {
    const handlers = {};
    const eventBus = { subscribe: (type, fn) => { handlers[type] = fn; } };
    const db = { insert: vi.fn(async () => {}) };
    registerApprovalCaseSubscriber({ eventBus, getDb: () => db });
    await handlers['safety:approval:required']({ agentId: 'PAYOUT_RISK', proposedAction: 'REJECT', enforcedAction: 'REVIEW', sellerId: 'S1', riskScore: 85, verdictId: 'SV-9', reason: 'tier3_human_approval' });
    expect(db.insert).toHaveBeenCalledWith('cases', 'case_id', expect.stringMatching(/^CASE-[0-9A-F]{8}$/), expect.objectContaining({
      type: 'trust_safety', checkpoint: 'SAFETY_APPROVAL', status: 'OPEN', priority: 'CRITICAL', proposedAction: 'REJECT', decision: 'REVIEW', sellerId: 'S1'
    }));
  });
});
