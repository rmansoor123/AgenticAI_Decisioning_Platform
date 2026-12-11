import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { SafetyLabError } from '../../../agents/core/safety/layers/safety-lab-client.js';

let server;
let base;
const ROWS = [{ modelId: 'SSAE-1', type: 'SAFETY_SAE', status: 'PRODUCTION', layer: 14, dSae: 12288, k: 32, labelledFeatures: 1024,
  metrics: { fvu: 0.18, deadFraction: 0.07, liveFeatures: 11000 }, registeredAt: '2026-12-11T10:00:00Z' }];
const lab = {
  health: vi.fn(async () => ({ sae: { modelId: 'SSAE-1', layer: 14 } })),
  saeFeatures: vi.fn(async ({ q }) => ({ modelId: 'SSAE-1', total: 1, features: [{ id: 5, label: `match ${q}`, frequency: 0.01, maxActivation: 3 }] })),
  saeFeature: vi.fn(async (id) => { if (id === '99') throw new SafetyLabError('x', { status: 404, code: 'unknown_feature' }); return { id: Number(id), examples: [] }; })
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  setSafetyRuntime({ registry: { list: () => [] }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [],
    getDb: () => ({ query: vi.fn(async (_t, _w, params) => ROWS.filter(r => r.type === params[0]).map(data => ({ data }))) }), safetyLabClient: lab });
});
afterAll(() => { server.close(); setSafetyRuntime(null); });

describe('Safety Lab SAE API (c2b)', () => {
  it('/lab/sae lists SAE bundles and the served SAE', async () => {
    const { data } = await (await fetch(`${base}/lab/sae`)).json();
    expect(data.bundles[0]).toMatchObject({ modelId: 'SSAE-1', status: 'PRODUCTION', layer: 14, fvu: 0.18, deadFraction: 0.07, liveFeatures: 11000, labelledFeatures: 1024 });
    expect(data.served).toEqual({ modelId: 'SSAE-1', layer: 14 });
  });

  it('proxies the feature browser with bounded parameters and maps lab 404s', async () => {
    const { data } = await (await fetch(`${base}/lab/sae/features?q=pay&limit=999`)).json();
    expect(data.features[0].label).toBe('match pay');
    expect(lab.saeFeatures).toHaveBeenCalledWith({ q: 'pay', offset: 0, limit: 200 });
    expect((await (await fetch(`${base}/lab/sae/features/5`)).json()).data).toEqual({ id: 5, examples: [] });
    expect((await fetch(`${base}/lab/sae/features/99`)).status).toBe(404);
    expect((await fetch(`${base}/lab/sae/features/abc`)).status).toBe(400);
  });
});
