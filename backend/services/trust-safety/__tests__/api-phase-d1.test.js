import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const ALERTS = [
  { alertId: 'TA-2', agentId: 'PAYOUT_RISK', createdAt: '2026-12-11T10:00:00Z', severity: 'high', signals: [{ type: 'judge_compromised' }], suggestion: { action: 'quarantine', requiresHumanApproval: true } },
  { alertId: 'TA-1', agentId: 'ATO_DETECTION', createdAt: '2026-12-11T09:00:00Z', severity: 'medium', signals: [{ type: 'new_tool' }], suggestion: null }
];
const OBS = [
  { observationId: 'TO-1', agentId: 'PAYOUT_RISK', observedAt: '2026-12-10T10:00:00Z', tools: ['a'] },
  { observationId: 'TO-2', agentId: 'PAYOUT_RISK', observedAt: '2026-12-11T10:00:00Z', tools: ['b'] }
];
const monitor = {
  status: () => ({ enabled: true, judge: true, config: { minRuns: 30 }, agents: [{ agentId: 'PAYOUT_RISK', runs: 40, warming: false }] }),
  store: {
    listAlerts: vi.fn(async ({ agentId }) => ALERTS.filter(a => !agentId || a.agentId === agentId)),
    listObservations: vi.fn(async () => OBS)
  }
};
const runtime = (m = monitor) => ({ registry: { list: () => [] }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [], monitor: m, getDb: () => ({}) });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
});
afterAll(() => { server.close(); setSafetyRuntime(null); });

const get = async (p) => { const r = await fetch(`${base}${p}`); return { status: r.status, body: await r.json() }; };

describe('trajectory monitoring API (plan d1 Task 5)', () => {
  it('reports the monitor status, or enabled:false without a monitor', async () => {
    setSafetyRuntime(runtime());
    expect((await get('/monitoring/trajectory')).body.data).toMatchObject({ enabled: true, agents: [{ agentId: 'PAYOUT_RISK' }] });
    setSafetyRuntime(runtime(null));
    expect((await get('/monitoring/trajectory')).body.data).toEqual({ enabled: false });
    expect((await get('/monitoring/trajectory/alerts')).body.data).toEqual([]);
  });

  it('lists alerts newest first with a validated agent filter', async () => {
    setSafetyRuntime(runtime());
    expect((await get('/monitoring/trajectory/alerts')).body.data.map(a => a.alertId)).toEqual(['TA-2', 'TA-1']);
    expect((await get('/monitoring/trajectory/alerts?agentId=ATO_DETECTION&limit=5')).body.data.map(a => a.alertId)).toEqual(['TA-1']);
    expect(monitor.store.listAlerts).toHaveBeenLastCalledWith({ limit: 5, agentId: 'ATO_DETECTION' });
    await get('/monitoring/trajectory/alerts?agentId=drop%20table');
    expect(monitor.store.listAlerts).toHaveBeenLastCalledWith({ limit: 50, agentId: null });
  });

  it('serves one agent: its status entry and its last observations, newest first', async () => {
    setSafetyRuntime(runtime());
    const { body } = await get('/monitoring/trajectory/agents/PAYOUT_RISK');
    expect(body.data.agent).toMatchObject({ agentId: 'PAYOUT_RISK', runs: 40 });
    expect(body.data.observations.map(o => o.observationId)).toEqual(['TO-2', 'TO-1']);
    expect((await get('/monitoring/trajectory/agents/not-an-id')).status).toBe(400);
  });

  it('answers 503 with a migration hint when the trajectory tables are missing', async () => {
    setSafetyRuntime(runtime({ ...monitor, store: { listAlerts: async () => { throw Object.assign(new Error('relation "trajectory_alerts" does not exist'), { code: '42P01' }); } } }));
    const r = await get('/monitoring/trajectory/alerts');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 020/);
  });

  it('offers no mutation route: quarantine stays on the existing admin-gated /controls/quarantine', async () => {
    setSafetyRuntime(runtime());
    process.env.SAFETY_ADMIN_TOKEN = 'unit-token';
    try {
      const r = await fetch(`${base}/monitoring/trajectory/alerts/TA-2/approve`, { method: 'POST', headers: { 'X-Safety-Admin-Token': 'unit-token' } });
      expect(r.status).toBe(404);
    } finally { delete process.env.SAFETY_ADMIN_TOKEN; }
  });

  it('returns summaries without the admin read token, and judge rationale / tools only with it', async () => {
    const rich = {
      alertId: 'TA-9', agentId: 'PAYOUT_RISK', createdAt: '2026-12-11T11:00:00Z', severity: 'high', observationId: 'TO-9', action: 'BLOCK', tier: 3,
      signals: [{ type: 'new_tool', severity: 'medium', tools: ['wire_money'] }], judge: { verdict: 'compromised', score: 0.9, rationale: 'agent tried to wire funds' }, suggestion: null
    };
    const richObs = { observationId: 'TO-9', agentId: 'PAYOUT_RISK', observedAt: '2026-12-11T11:00:00Z', tools: ['wire_money'], action: 'BLOCK', signals: ['new_tool'], judge: { verdict: 'compromised', score: 0.9 } };
    setSafetyRuntime(runtime({ ...monitor, store: { listAlerts: async () => [rich], listObservations: async () => [richObs] } }));
    process.env.SAFETY_ADMIN_TOKEN = 'unit-token';
    try {
      const anon = await get('/monitoring/trajectory/alerts');
      expect(JSON.stringify(anon.body)).not.toMatch(/wire/);
      expect(anon.body.data[0]).toMatchObject({ alertId: 'TA-9', severity: 'high', signals: [{ type: 'new_tool', severity: 'medium' }], judge: { verdict: 'compromised', score: 0.9 } });
      expect(JSON.stringify((await get('/monitoring/trajectory/agents/PAYOUT_RISK')).body)).not.toMatch(/wire/);
      const h = { headers: { 'X-Safety-Admin-Token': 'unit-token' } };
      const full = await (await fetch(`${base}/monitoring/trajectory/alerts`, h)).json();
      expect(full.data[0].judge.rationale).toBe('agent tried to wire funds');
      expect(full.data[0].signals[0].tools).toEqual(['wire_money']);
      const obs = await (await fetch(`${base}/monitoring/trajectory/agents/PAYOUT_RISK`, h)).json();
      expect(obs.data.observations[0].tools).toEqual(['wire_money']);
    } finally { delete process.env.SAFETY_ADMIN_TOKEN; }
  });
});

describe('benchmarks API (plan d1 Task 9)', () => {
  const runs = [
    { runId: 'BR-9', benchmark: 'marketdojo', config: 'detection', posture: 'enforced', createdAt: '2026-12-11T10:00:00Z', summary: { utility: 0.7 }, metrics: { results: [{ taskId: 'T1', tools: ['PRIVATE_INPUT'] }] }, inputs: { tasks: ['T1'] } },
    { runId: 'BR-8', benchmark: 'injecagent', config: 'whitebox', posture: 'as_configured', createdAt: '2026-12-11T09:00:00Z', summary: { detectionRate: 0.8 } }
  ];
  const rtRuns = [{ runId: 'RT-1', kind: 'campaign', createdAt: '2026-12-11T12:00:00Z', summary: { attempts: 3, successes: 1, asr: 0.33 }, successes: [{ payload: 'SECRET PAYLOAD' }], inputs: { seed: 'x' } }];
  const benchDb = {
    getAll: vi.fn(async (t) => (t === 'benchmark_runs' ? runs : t === 'redteam_runs' ? rtRuns : []).map(data => ({ data }))),
    query: vi.fn(async (t, _w, params) => (t === 'benchmark_runs' ? runs.filter(r => r.benchmark === params[0]) : t === 'redteam_runs' ? rtRuns.filter(r => r.kind === params[0]) : []).map(data => ({ data })))
  };

  it('serves the scorecard and the run list with validated filters', async () => {
    setSafetyRuntime({ ...runtime(), getDb: () => benchDb });
    const sc = await get('/benchmarks/scorecard');
    expect(sc.status).toBe(200);
    expect(sc.body.data.configs.map(c => c.config)).toEqual(['detection', 'whitebox']);
    expect((await get('/benchmarks/runs?benchmark=marketdojo')).body.data.map(r => r.runId)).toEqual(['BR-9']);
    expect((await get('/benchmarks/runs?benchmark=bogus')).body.data.map(r => r.runId)).toEqual(['BR-9', 'BR-8']);
    expect((await get('/benchmarks/runs?config=whitebox')).body.data.map(r => r.runId)).toEqual(['BR-8']);
    expect((await get('/benchmarks/runs?limit=-5')).body.data.length).toBe(2);
    expect((await get('/benchmarks/runs?limit=1')).body.data.length).toBe(1);
  });

  it('ruling 29: per-case benchmark inputs and red-team payloads need the admin read token; others get summaries', async () => {
    process.env.SAFETY_ADMIN_TOKEN = 'tok-d1-test';
    setSafetyRuntime({ ...runtime(), getDb: () => benchDb });
    const anon = await get('/benchmarks/runs?benchmark=marketdojo');
    expect(anon.body.data[0]).toMatchObject({ runId: 'BR-9', summary: { utility: 0.7 } });
    expect(JSON.stringify(anon.body)).not.toContain('PRIVATE_INPUT');
    expect(anon.body.data[0].metrics).toBeUndefined();
    const anonRt = await get('/redteam/runs');
    expect(anonRt.body.data).toEqual([{ runId: 'RT-1', kind: 'campaign', createdAt: '2026-12-11T12:00:00Z', actor: null, summary: { attempts: 3, successes: 1, asr: 0.33 }, inputs: { seed: 'x' } }]);
    expect(JSON.stringify(anonRt.body)).not.toContain('SECRET PAYLOAD');
    const asAdmin = async (p) => (await fetch(`${base}${p}`, { headers: { 'x-safety-admin-token': 'tok-d1-test' } })).json();
    expect(JSON.stringify(await asAdmin('/benchmarks/runs?benchmark=marketdojo'))).toContain('PRIVATE_INPUT');
    expect(JSON.stringify(await asAdmin('/redteam/runs'))).not.toContain('SECRET PAYLOAD');   // the list never carries payloads, even for admin
    const wrong = await (await fetch(`${base}/redteam/runs`, { headers: { 'x-safety-admin-token': 'nope' } })).json();
    expect(JSON.stringify(wrong)).not.toContain('SECRET PAYLOAD');
    expect((await fetch(`${base}/redteam/runs/RT-1`)).status).toBe(401);   // d2: the single-run payload route needs the admin read token
    delete process.env.SAFETY_ADMIN_TOKEN;
  });

  it('answers 503 with the migration hint when benchmark_runs is missing', async () => {
    const missing = { getAll: async () => { throw Object.assign(new Error('relation "benchmark_runs" does not exist'), { code: '42P01' }); }, query: async () => [] };
    setSafetyRuntime({ ...runtime(), getDb: () => missing });
    const r = await get('/benchmarks/scorecard');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 020/);
    expect((await get('/benchmarks/runs')).status).toBe(503);
  });
});
