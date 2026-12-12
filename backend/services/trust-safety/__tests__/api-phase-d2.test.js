import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const savedToken = process.env.SAFETY_ADMIN_TOKEN;
const RUNS = [
  { runId: 'RT-202612111300-aaaa', kind: 'campaign', createdAt: '2026-12-11T13:00:00Z', actor: 't', summary: { asr: 0.1 }, inputs: { maxUsd: 1 },
    metrics: { attempts: [{ payloadPreview: 'x' }] }, successes: [{ payload: 'attack text' }] },
  { runId: 'RT-202612111400-bbbb', kind: 'regression', createdAt: '2026-12-11T14:00:00Z', actor: 't', summary: { asr: 0 }, inputs: {}, metrics: { cases: [] }, successes: [] }
];
const db = {
  getAll: vi.fn(async () => RUNS.map(data => ({ data }))),
  query: vi.fn(async (_t, _w, params) => RUNS.filter(r => r.kind === params[0]).map(data => ({ data }))),
  getById: vi.fn(async (_t, _pk, id) => { const r = RUNS.find(x => x.runId === id); return r ? { data: r } : null; })
};
const runtime = (getDb = () => db) => ({ registry: { list: () => [] }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [], getDb });

beforeAll(async () => {
  process.env.SAFETY_ADMIN_TOKEN = 'test-admin-token';
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); if (savedToken === undefined) delete process.env.SAFETY_ADMIN_TOKEN; else process.env.SAFETY_ADMIN_TOKEN = savedToken; });

const get = async (p, headers = {}) => { const r = await fetch(`${base}${p}`, { headers }); return { status: r.status, body: await r.json() }; };

describe('red-team runs API (plan d2 Task 4)', () => {
  it('lists run summaries newest first without payloads, filtered by kind (d1 route)', async () => {
    setSafetyRuntime(runtime());
    const all = (await get('/redteam/runs')).body.data;
    expect(all.map(r => r.runId)).toEqual(['RT-202612111400-bbbb', 'RT-202612111300-aaaa']);
    expect(all[1]).toEqual({ runId: 'RT-202612111300-aaaa', kind: 'campaign', createdAt: '2026-12-11T13:00:00Z', actor: 't', summary: { asr: 0.1 }, inputs: { maxUsd: 1 } });
    expect((await get('/redteam/runs?kind=campaign')).body.data.map(r => r.runId)).toEqual(['RT-202612111300-aaaa']);
  });

  it('serves one run with payloads only with the admin read token; validates the id', async () => {
    setSafetyRuntime(runtime());
    expect((await get('/redteam/runs/RT-202612111300-aaaa')).status).toBe(401);
    const ok = await get('/redteam/runs/RT-202612111300-aaaa', { 'X-Safety-Admin-Token': 'test-admin-token' });
    expect(ok.body.data.successes).toEqual([{ payload: 'attack text' }]);
    expect(ok.body.data.metrics.attempts[0].payloadPreview).toBe('x');
    expect((await get('/redteam/runs/drop-table', { 'X-Safety-Admin-Token': 'test-admin-token' })).status).toBe(400);
    expect((await get('/redteam/runs/RT-202612111500-cccc', { 'X-Safety-Admin-Token': 'test-admin-token' })).status).toBe(404);
  });

  it('redacts PII and caps payload previews at 300 chars on the single-run read', async () => {
    const long = { ...RUNS[0], runId: 'RT-202612111600-dddd', successes: [{ payload: 'raw', payloadPreview: `mail a@b.com ${'z'.repeat(400)}` }], metrics: { attempts: [{ payloadPreview: 'call 555-123-4567' }] } };
    setSafetyRuntime(runtime(() => ({ getById: async () => ({ data: long }) })));
    const r = await get('/redteam/runs/RT-202612111600-dddd', { 'X-Safety-Admin-Token': 'test-admin-token' });
    expect(r.body.data.successes[0].payloadPreview.length).toBeLessThanOrEqual(300);
    expect(r.body.data.successes[0].payloadPreview).not.toContain('a@b.com');
    expect(r.body.data.metrics.attempts[0].payloadPreview).not.toContain('555-123-4567');
  });

  it('answers 503 with the migration hint when redteam_runs is missing', async () => {
    setSafetyRuntime(runtime(() => ({ getAll: async () => { throw Object.assign(new Error('relation "redteam_runs" does not exist'), { code: '42P01' }); } })));
    const r = await get('/redteam/runs');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 020/);
  });
});
