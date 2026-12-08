import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { constitutionHash } from '../../../agents/core/safety/layers/classifier-layer.js';

let server;
let base;
const policies = [
  { policyId: 'P1', mode: 'shadow', layers: ['rules', 'classifier'], constitution: 'edited after training' },
  { policyId: 'P2', mode: 'shadow', layers: ['rules', 'classifier'], constitution: 'two' },
  { policyId: 'P3', mode: 'shadow', layers: ['rules'], constitution: 'three' }
];
const runtime = (safetyLabClient) => ({
  registry: { list: () => policies },
  controls: { snapshot: () => ({ killSwitch: { on: false }, quarantined: {} }) },
  cascade: { installedLayerNames: () => ['rules', 'classifier'] },
  layerStatus: [],
  safetyLabClient
});

beforeAll(() => {
  const app = express();
  app.use('/api/trust-safety', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); });

describe('GET /status safetyLab (b3)', () => {
  it('reports the lab, the active classifier and stale labels', async () => {
    setSafetyRuntime(runtime({ health: async () => ({ device: 'mps', mpsMemoryFraction: 0.45, idleUnloadSeconds: 600, memory: { availableBytes: 1 }, models: [{ name: 'classifier', loaded: true }],
      classifier: { modelId: 'SCLF-1', labels: ['P1'], constitutionHashes: { P1: constitutionHash('original') } }, nli: { loaded: false } }) }));
    const { data } = await (await fetch(`${base}/status`)).json();
    expect(data.safetyLab).toMatchObject({ reachable: true, device: 'mps', classifier: { modelId: 'SCLF-1' } });
    expect(data.safetyLab.staleness).toEqual({ changed: ['P1'], untrained: ['P2'] });
  });

  it('reports an unreachable lab without failing the status call', async () => {
    setSafetyRuntime(runtime({ health: async () => { throw new Error('ECONNREFUSED'); } }));
    const res = await fetch(`${base}/status`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.safetyLab).toMatchObject({ reachable: false, error: expect.stringContaining('ECONNREFUSED'), staleness: { untrained: ['P1', 'P2'] } });
  });

  it('is null when the runtime has no lab client', async () => {
    setSafetyRuntime(runtime(undefined));
    expect((await (await fetch(`${base}/status`)).json()).data.safetyLab).toBe(null);
  });
});
