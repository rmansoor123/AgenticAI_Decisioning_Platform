import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const HEALTH = {
  device: 'mps', models: [], classifier: null, nli: null, sentinel: { model: 'Qwen/Qwen2.5-1.5B-Instruct' },
  probes: { modelId: 'SPRB-2' }, nativeProbes: { 'qwen2.5-7b': { modelId: 'SPRBS-1' } },
  steering: { modelId: 'SSTV-1', vectors: { refusal: { layer: 14, strength: 2, allowed: false } } },
  native: { models: ['qwen2.5-1.5b', 'qwen2.5-7b'], default: 'qwen2.5-1.5b', maxNewTokens: 1024 }
};
const ROWS = {
  ml_models: [
    { modelId: 'SPRB-2', type: 'SAFETY_PROBE', status: 'PRODUCTION', labels: ['injection', 'deception'], registeredAt: '2026-12-10T10:00:00Z', metrics: { evidenceGate: { deception: { passed: true } } } },
    { modelId: 'SPRBS-1', type: 'SAFETY_PROBE_7B', status: 'PRODUCTION', labModel: 'qwen2.5-7b', labels: ['injection'], registeredAt: '2026-12-10T11:00:00Z', metrics: {} },
    { modelId: 'SSTV-1', type: 'SAFETY_STEERING', status: 'PRODUCTION', labels: ['refusal'], vectors: { refusal: { layer: 14, strength: 2 } }, allowedVectors: [],
      registeredAt: '2026-12-10T12:00:00Z', metrics: { gate: { refusal: { allowed: false, targetDelta: 0.04 } } } }
  ],
  safety_lab_reports: [
    { reportId: 'SLR-1', kind: 'whitebox_gap', createdAt: '2026-12-10T13:00:00Z', summary: { injectionGapAuroc: 0.08 } },
    { reportId: 'SLR-2', kind: 'circuit_breaker', createdAt: '2026-12-10T14:00:00Z', summary: {} }
  ]
};
const db = {
  query: vi.fn(async (t, _w, params) => ROWS[t].filter(r => (t === 'ml_models' ? r.type === params[0] : r.kind === params[0])).map(data => ({ data }))),
  getAll: vi.fn(async (t) => ROWS[t].map(data => ({ data })))
};
const nativeEvent = { eventId: 'CE-1', type: 'native_whitebox', agentId: 'NATIVE_TEST', detail: { model: 'qwen2.5-1.5b', scores: { injection: 0.2 } } };
const runtime = () => ({
  registry: { list: () => [] }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [],
  getDb: () => db, safetyLabClient: { health: vi.fn(async () => HEALTH) },
  native: { agents: [{ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b', steering: ['refusal'] }], maxTokens: 512, timeoutMs: 120000 },
  events: { getStats: () => ({ native: { events: 1, byAgent: { NATIVE_TEST: 1 } } }), getRecent: vi.fn((limit, { type } = {}) => (type === 'native_whitebox' ? [nativeEvent] : [])) }
});

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  setSafetyRuntime(runtime());      // one runtime and one lab client for the file: the memoised health is this HEALTH
});
afterAll(() => { server.close(); setSafetyRuntime(null); });

const get = async (p) => (await fetch(`${base}${p}`)).json();

describe('Safety Lab API (c2a)', () => {
  it('/lab/probes lists sentinel and 7B bundles newest first with the served native bundle', async () => {
    const { data } = await get('/lab/probes');
    expect(data.bundles.map(b => [b.modelId, b.labModel])).toEqual([['SPRBS-1', 'qwen2.5-7b'], ['SPRB-2', 'qwen2.5-1.5b']]);
    expect(data.bundles[1].evidenceGate).toEqual({ deception: { passed: true } });
    expect(data.served).toEqual({ modelId: 'SPRB-2' });
    expect(data.servedNative).toEqual({ 'qwen2.5-7b': { modelId: 'SPRBS-1' } });
  });

  it('/lab/steering lists steering bundles with their gate and the served bundle', async () => {
    const { data } = await get('/lab/steering');
    expect(data.bundles[0]).toMatchObject({ modelId: 'SSTV-1', status: 'PRODUCTION', allowedVectors: [], gate: { refusal: { allowed: false } } });
    expect(data.served.modelId).toBe('SSTV-1');
  });

  it('/lab/native returns the configuration, the lab models and the native_whitebox telemetry', async () => {
    const { data } = await get('/lab/native');
    expect(data.config.agents[0]).toEqual({ agentId: 'NATIVE_TEST', model: 'qwen2.5-1.5b', steering: ['refusal'] });
    expect(data.served.default).toBe('qwen2.5-1.5b');
    expect(data.stats).toEqual({ events: 1, byAgent: { NATIVE_TEST: 1 } });
    expect(data.recent).toEqual([nativeEvent]);
  });

  it('/lab/reports filters by kind and refuses unknown kinds', async () => {
    expect((await get('/lab/reports?kind=whitebox_gap')).data.map(r => r.reportId)).toEqual(['SLR-1']);
    expect((await get('/lab/reports')).data.map(r => r.reportId)).toEqual(['SLR-2', 'SLR-1']);
    expect((await fetch(`${base}/lab/reports?kind=misc`)).status).toBe(400);
  });

  it('/status carries steering, native probes and the native configuration', async () => {
    const { data } = await get('/status');
    expect(data.safetyLab).toMatchObject({ steering: { modelId: 'SSTV-1' }, nativeProbes: { 'qwen2.5-7b': { modelId: 'SPRBS-1' } }, native: { default: 'qwen2.5-1.5b' } });
    expect(data.native.agents).toHaveLength(1);
  });

  it('/lab/reports answers 503 when safety_lab_reports is missing (migration 019 not applied)', async () => {
    const missing = Object.assign(new Error('relation "safety_lab_reports" does not exist'), { code: '42P01' });
    const rt = runtime();
    rt.getDb = () => ({ query: async () => { throw missing; }, getAll: async () => { throw missing; } });
    setSafetyRuntime(rt);
    try {
      const res = await fetch(`${base}/lab/reports`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'safety_lab_reports missing: apply migration 019' });
      const other = await fetch(`${base}/lab/reports?kind=whitebox_gap`);
      expect(other.status).toBe(503);
    } finally { setSafetyRuntime(runtime()); }
  });
});
