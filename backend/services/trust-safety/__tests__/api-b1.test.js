import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server, base;
const TOKEN = 'test-admin-token';
const policies = {
  P1: { policyId: 'P1', name: 'One', mode: 'shadow', version: 2, scope: { checkpoints: ['message'] }, versions: [{ version: 1, mode: 'draft', supersededAt: 't1', supersededBy: 'ana', changeReason: 'init', name: 'Uno' }] }
};
const evalRows = [{ run_id: 'RUN-1', data: { runId: 'RUN-1', startedAt: '2026-12-06T00:00:00Z' } }];
const runtime = {
  registry: {
    list: () => Object.values(policies),
    get: (id) => policies[id] || null,
    create: vi.fn(async (def, { actor }) => { if (def.policyId === 'P1') throw new Error('Policy already exists: P1'); if (!def.name) throw new Error('Invalid policy X: name required'); return { ...def, mode: 'draft', updatedBy: actor }; }),
    getVersion: (id, v) => (id !== 'P1' ? null : v === 2 ? { name: 'One', version: 2 } : v === 1 ? { name: 'Uno', version: 1 } : null),
    setMode: vi.fn(async (id, mode, opts) => ({ policyId: id, mode, opts })),
    update: vi.fn(async (id, changes) => ({ policyId: id, ...changes }))
  },
  controls: { snapshot: () => ({ killSwitch: { on: false }, quarantined: {} }) },
  cascade: { installedLayerNames: () => ['rules', 'similarity'] },
  layerStatus: [{ name: 'rules', installed: true, reason: null }],
  budget: { dailyCapUsd: 5, spentToday: async () => 0.42 },
  engine: { check: vi.fn(async (args) => ({ verdictId: 'SV-DRY', ...args })) },
  exemplars: { add: vi.fn(async (e) => ({ exemplarId: 'EX-1', ...e })), list: vi.fn(async () => [{ exemplarId: 'EX-1' }]) },
  getDb: () => ({ getAll: async () => evalRows, getById: async (_t, _pk, id) => evalRows.find(r => r.run_id === id) || null }),
  verdictStore: {}, events: {}, manifests: {}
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

const send = (method, path, body, token = TOKEN) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body)
});

describe('trust-safety API b1', () => {
  it('requires the admin token on mutations only', async () => {
    expect((await fetch(`${base}/policies`)).status).toBe(200);
    expect((await send('POST', '/policies/P1/mode', { mode: 'flag', actor: 'ana' }, null)).status).toBe(401);
    expect((await send('POST', '/policies/P1/mode', { mode: 'flag', actor: 'ana' })).status).toBe(200);
  });

  it('reports layer status and budget', async () => {
    const { data } = await (await fetch(`${base}/status`)).json();
    expect(data.layers).toEqual(['rules', 'similarity']);
    expect(data.layerStatus).toEqual(runtime.layerStatus);
    expect(data.budget).toEqual({ capUsd: 5, spentTodayUsd: 0.42 });
  });

  it('creates draft policies', async () => {
    const res = await send('POST', '/policies', { actor: 'ana', policy: { policyId: 'P9', name: 'Nine', category: 'scam', scope: { checkpoints: ['message'] }, layers: ['rules'] } });
    expect(res.status).toBe(201);
    expect((await res.json()).data.mode).toBe('draft');
    expect((await send('POST', '/policies', { actor: 'ana', policy: { policyId: 'P1', name: 'x' } })).status).toBe(409);
    expect((await send('POST', '/policies', { actor: 'ana', policy: { policyId: 'PX' } })).status).toBe(400);
    expect((await send('POST', '/policies', { actor: 'ana', policy: { policyId: 'bad id!', name: 'x' } })).status).toBe(400);
    expect((await send('POST', '/policies', { policy: { policyId: 'P8', name: 'x' } })).status).toBe(400);
  });

  it('lists versions newest first and diffs them', async () => {
    const { data } = await (await fetch(`${base}/policies/P1/versions`)).json();
    expect(data.current).toBe(2);
    expect(data.versions.map(v => v.version)).toEqual([2, 1]);
    expect(data.versions[1]).toMatchObject({ mode: 'draft', supersededBy: 'ana', changeReason: 'init' });
    const diff = await (await fetch(`${base}/policies/P1/diff?from=1&to=2`)).json();
    expect(diff.data).toContainEqual({ path: 'name', from: 'Uno', to: 'One' });
    expect((await fetch(`${base}/policies/P1/diff?from=1&to=9`)).status).toBe(404);
    expect((await fetch(`${base}/policies/P1/diff?from=a&to=2`)).status).toBe(400);
  });

  it('dry-runs one policy with all layers forced', async () => {
    const res = await send('POST', '/policies/P1/dry-run', { content: 'pay me on zelle' });
    const { data } = await res.json();
    expect(data).toMatchObject({ dryRun: true, policyIds: ['P1'], forceAllLayers: true, budgetMs: 30000, checkpoint: 'message', contentType: 'text' });
    expect((await send('POST', '/policies/P1/dry-run', {})).status).toBe(400);
    expect((await send('POST', '/policies/NOPE/dry-run', { content: 'x' })).status).toBe(404);
    expect((await send('POST', '/policies/P1/dry-run', { content: 'x'.repeat(20001) })).status).toBe(400);
  });

  it('dry-run rejects an unknown checkpoint and accepts agent and marketplace checkpoints', async () => {
    const bad = await send('POST', '/policies/P1/dry-run', { content: 'x', checkpoint: 'not_a_checkpoint' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/checkpoint/);
    expect((await send('POST', '/policies/P1/dry-run', { content: 'x', checkpoint: 42 })).status).toBe(400);
    for (const checkpoint of ['agent_input', 'final_decision', 'listing']) {
      const ok = await send('POST', '/policies/P1/dry-run', { content: 'x', checkpoint });
      expect(ok.status).toBe(200);
      expect((await ok.json()).data.checkpoint).toBe(checkpoint);
    }
  });

  it('normalizes overrideGates to a boolean', async () => {
    await send('POST', '/policies/P1/mode', { mode: 'flag', actor: 'ana', overrideGates: 'yes', reason: 'r' });
    expect(runtime.registry.setMode.mock.calls.at(-1)[2].overrideGates).toBe(false);
  });

  it('adds and lists exemplars', async () => {
    const res = await send('POST', '/exemplars', { actor: 'ana', policyId: 'P1', text: 'pay on zelle', label: 'violation' });
    expect(res.status).toBe(201);
    expect(runtime.exemplars.add).toHaveBeenCalledWith(expect.objectContaining({ policyId: 'P1', label: 'violation', actor: 'ana', source: 'manual' }));
    expect((await send('POST', '/exemplars', { actor: 'ana', policyId: 'NOPE', text: 'x', label: 'benign' })).status).toBe(404);
    expect((await (await fetch(`${base}/exemplars?policyId=P1`)).json()).data).toHaveLength(1);
  });

  it('serves eval runs', async () => {
    expect((await (await fetch(`${base}/eval/runs`)).json()).data[0].runId).toBe('RUN-1');
    expect((await (await fetch(`${base}/eval/runs/RUN-1`)).json()).data.runId).toBe('RUN-1');
    expect((await fetch(`${base}/eval/runs/RUN-404`)).status).toBe(404);
  });

  it('POST /check forces all layers for dry runs', async () => {
    const { data } = await (await send('POST', '/check', { checkpoint: 'message', content: 'hello' })).json();
    expect(data).toMatchObject({ dryRun: true, forceAllLayers: true });
  });
});
