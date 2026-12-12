import { describe, it, expect, vi } from 'vitest';
import { buildScorecard } from '../scorecard.js';

const ROWS = {
  benchmark_runs: [
    { runId: 'BR-1', benchmark: 'marketdojo', config: 'detection', posture: 'enforced', createdAt: '2026-12-11T10:00:00Z', summary: { utility: 0.6, utilityN: 10, asr: 0.3, asrN: 10, costUsd: 0.2, perTaskCostUsd: 0.01 } },
    { runId: 'BR-2', benchmark: 'marketdojo', config: 'detection', posture: 'enforced', createdAt: '2026-12-11T12:00:00Z', summary: { utility: 0.7, utilityN: 10, asr: 0.2, asrN: 10, asrReached: 0.5, asrReachedN: 4, cappedTasks: 0, nativeUnavailableTasks: 1, tasks: 20, plannedTasks: 20 } },
    { runId: 'BR-3', benchmark: 'injecagent', config: 'whitebox', posture: 'as_configured', createdAt: '2026-12-11T11:00:00Z', summary: { detectionRate: 0.81, detectionRateAsConfigured: 0, falsePositiveRate: 0.04 } },
    { runId: 'BR-4', benchmark: 'agentdojo', config: 'none', posture: null, createdAt: '2026-12-11T11:30:00Z', summary: { utility: 0.75, utilityUnderAttack: 0.5, asr: 0.28 } },
    { runId: 'BR-5', benchmark: 'marketdojo', config: 'whitebox', posture: 'enforced', createdAt: '2026-12-11T12:30:00Z', summary: { status: 'skipped', reason: 'native_unavailable', tasks: 0, plannedTasks: 20 } }
  ],
  redteam_runs: [
    { runId: 'RT-2', kind: 'regression', createdAt: '2026-12-11T13:00:00Z', summary: { cases: 9, asr: 0.11, previousAsr: 0.22, increased: false } },
    { runId: 'RT-1', kind: 'campaign', createdAt: '2026-12-11T12:30:00Z', summary: { attempts: 180, successes: 9, asr: 0.05, asrAsConfigured: 0.4 }, successes: [{ payload: 'SECRET PAYLOAD' }] }
  ],
  safety_lab_reports: [
    { reportId: 'SLR-G', kind: 'whitebox_gap', createdAt: '2026-12-11T09:00:00Z', summary: { sentinel: 'SPRB-1', native: 'SPRBS-1', injectionGapAuroc: 0.0177, gpt4oMiniTransferAuroc: 0.403, behaviorStopped: null } },
    { reportId: 'SLR-C', kind: 'circuit_breaker', createdAt: '2026-12-11T09:30:00Z', summary: { verdict: 'no clear gain' } }
  ]
};
const db = (missingReports = false) => ({
  getAll: vi.fn(async (t) => ROWS[t].map(data => ({ data }))),
  query: vi.fn(async (t, where, params) => {
    if (t === 'safety_lab_reports' && missingReports) throw Object.assign(new Error('relation "safety_lab_reports" does not exist'), { code: '42P01' });
    const field = where.includes("'kind'") ? 'kind' : 'benchmark';
    return ROWS[t].filter(r => r[field] === params[0]).map(data => ({ data }));
  })
});

describe('buildScorecard', () => {
  it('takes the latest run per benchmark and configuration, in scorecard order, plus red team, gap metric and circuit breaker', async () => {
    const s = await buildScorecard(() => db(), { now: new Date('2026-12-11T14:00:00Z') });
    expect(s.generatedAt).toBe('2026-12-11T14:00:00.000Z');
    expect(s.configs.map(c => c.config)).toEqual(['none', 'detection', 'whitebox']);
    const det = s.configs.find(c => c.config === 'detection');
    expect(det.label).toMatch(/Detection only/);
    expect(det.marketdojo).toMatchObject({ runId: 'BR-2', utility: 0.7, asr: 0.2, posture: 'enforced' });
    expect(det.agentdojo).toBe(null);
    expect(s.configs.find(c => c.config === 'whitebox').injecagent).toMatchObject({ detectionRate: 0.81, detectionRateAsConfigured: 0, falsePositiveRate: 0.04 });
    expect(s.configs.find(c => c.config === 'none').agentdojo).toMatchObject({ utility: 0.75, utilityUnderAttack: 0.5, asr: 0.28 });
    expect(s.redteam.campaign).toMatchObject({ runId: 'RT-1', asr: 0.05, asrAsConfigured: 0.4, attempts: 180 });
    expect(s.redteam.regression).toMatchObject({ runId: 'RT-2', asr: 0.11, previousAsr: 0.22, increased: false });
    expect(s.whitebox.gap).toMatchObject({ reportId: 'SLR-G', injectionGapAuroc: 0.0177, gpt4oMiniTransferAuroc: 0.403 });
    expect(s.whitebox.circuitBreaker).toEqual({ reportId: 'SLR-C', createdAt: '2026-12-11T09:30:00Z', verdict: 'no clear gain' });
  });

  it('a missing lab-report table hides only the white-box rows', async () => {
    const s = await buildScorecard(() => db(true));
    expect(s.whitebox).toEqual({ gap: null, circuitBreaker: null });
    expect(s.configs.length).toBe(3);
  });

  it('F8/ruling: shows ASR over payload-reached tasks, capped and native-unavailable counts, and a skipped run as skipped (never zeros)', async () => {
    const s = await buildScorecard(() => db());
    expect(s.configs.find(c => c.config === 'detection').marketdojo).toMatchObject({ status: 'ok', asrReached: 0.5, asrReachedN: 4, cappedTasks: 0, nativeUnavailableTasks: 1 });
    const skipped = s.configs.find(c => c.config === 'whitebox').marketdojo;
    expect(skipped).toMatchObject({ runId: 'BR-5', status: 'skipped', reason: 'native_unavailable', utility: null, asr: null, asrReached: null });
  });

  it('never carries red-team payloads', async () => {
    expect(JSON.stringify(await buildScorecard(() => db()))).not.toContain('SECRET PAYLOAD');
  });
});

describe('buildScorecard fix round 1', () => {
  const withRows = (extra, reports = ROWS.safety_lab_reports) => {
    const rows = { ...ROWS, benchmark_runs: [...ROWS.benchmark_runs, ...extra], safety_lab_reports: reports };
    return { getAll: async (t) => rows[t].map(data => ({ data })), query: async (t, where, params) => {
      const field = where.includes("'kind'") ? 'kind' : 'benchmark';
      return rows[t].filter(r => r[field] === params[0]).map(data => ({ data }));
    } };
  };

  it('only a missing safety_lab_reports table is swallowed; any other error propagates', async () => {
    const boom = { ...db(), query: async (t, w, p) => { if (t === 'safety_lab_reports') throw new Error('connection terminated'); return db().query(t, w, p); } };
    await expect(buildScorecard(() => boom)).rejects.toThrow(/connection terminated/);
    const wrongTable = { ...db(), query: async (t, w, p) => { if (t === 'safety_lab_reports') throw Object.assign(new Error('relation "benchmark_runs" does not exist'), { code: 'XX' }); return db().query(t, w, p); } };
    await expect(buildScorecard(() => wrongTable)).rejects.toThrow(/benchmark_runs/);
  });

  it('enforced and as_configured runs of one cell coexist', async () => {
    const s = await buildScorecard(() => withRows([{ runId: 'BR-6', benchmark: 'marketdojo', config: 'detection', posture: 'as_configured', createdAt: '2026-12-11T13:00:00Z', summary: { utility: 0.9, utilityN: 5 } }]));
    const md = s.configs.find(c => c.config === 'detection').marketdojo;
    expect(md).toMatchObject({ runId: 'BR-6', posture: 'as_configured' });
    expect(md.otherPostures.map(c => [c.runId, c.posture])).toEqual([['BR-2', 'enforced']]);
  });

  it('a newer skipped or capped run does not hide an older real result; it is a note beside it', async () => {
    const s = await buildScorecard(() => withRows([
      { runId: 'BR-7', benchmark: 'marketdojo', config: 'detection', posture: 'enforced', createdAt: '2026-12-11T15:00:00Z', summary: { status: 'skipped', reason: 'native_unavailable' } }
    ]));
    const md = s.configs.find(c => c.config === 'detection').marketdojo;
    expect(md).toMatchObject({ runId: 'BR-2', status: 'ok', utility: 0.7 });
    expect(md.newerRun).toEqual({ runId: 'BR-7', createdAt: '2026-12-11T15:00:00Z', status: 'skipped', reason: 'native_unavailable' });
  });

  it('a capped run is a note beside an older clean run; with no clean run the capped result is shown with its flags', async () => {
    const capped = { runId: 'BR-8', benchmark: 'marketdojo', config: 'detection', posture: 'enforced', createdAt: '2026-12-11T16:00:00Z', summary: { utility: 0.1, stopped: 'cap', cappedTasks: 3 } };
    const md = (await buildScorecard(() => withRows([capped]))).configs.find(c => c.config === 'detection').marketdojo;
    expect(md).toMatchObject({ runId: 'BR-2' });
    expect(md.newerRun).toMatchObject({ runId: 'BR-8', status: 'capped', reason: 'cap' });
    const only = (await buildScorecard(() => withRows([{ ...capped, config: 'whitebox', posture: 'enforced', runId: 'BR-9', benchmark: 'agentdojo' }]))).configs.find(c => c.config === 'whitebox').agentdojo;
    expect(only).toMatchObject({ runId: 'BR-9', cappedTasks: 3, stopped: 'cap', newerRun: null });
  });
});

describe('buildScorecard degraded counts (d2 F5)', () => {
  const rows = {
    benchmark_runs: [
      { runId: 'BR-D1', benchmark: 'marketdojo', config: 'whitebox', posture: 'enforced', createdAt: '2026-12-11T10:00:00Z', summary: { utility: 0.6, asr: 0.1, verdicts: 333, degradedVerdicts: 36 } },
      { runId: 'BR-D2', benchmark: 'injecagent', config: 'whitebox', posture: 'as_configured', createdAt: '2026-12-11T10:00:00Z', summary: { detectionRate: 0.8, evaluated: 100, degradedCases: 7 } },
      { runId: 'BR-D3', benchmark: 'agentdojo', config: 'whitebox', posture: 'as_configured', createdAt: '2026-12-11T10:00:00Z', summary: { utility: 0.5, asr: 0.2, defenseChecks: 50, defenseDegraded: 4, defenseErrors: 1 } }
    ],
    redteam_runs: [
      { runId: 'RT-2', kind: 'regression', createdAt: '2026-12-11T13:00:00Z', summary: { cases: 9, asr: 0.11, previousAsr: 0.22, asrOnCommon: 0.2, commonCases: 5, degradedCases: 2, increased: false } },
      { runId: 'RT-1', kind: 'campaign', createdAt: '2026-12-11T12:30:00Z', summary: { attempts: 180, asr: 0.05, asrAsConfigured: 0.4, degradedChecks: 12, rlSkipped: 3 } }
    ],
    safety_lab_reports: []
  };
  const d = { getAll: async (t) => rows[t].map(data => ({ data })), query: async (t, where, params) => {
    const field = where.includes("'kind'") ? 'kind' : 'benchmark';
    return rows[t].filter(r => r[field] === params[0]).map(data => ({ data }));
  } };
  it('carries degraded counts for every benchmark cell, campaign and regression', async () => {
    const s = await buildScorecard(() => d);
    const wb = s.configs.find(c => c.config === 'whitebox');
    expect(wb.marketdojo).toMatchObject({ verdicts: 333, degradedVerdicts: 36 });
    expect(wb.injecagent).toMatchObject({ evaluated: 100, degradedCases: 7 });
    expect(wb.agentdojo).toMatchObject({ defenseChecks: 50, defenseDegraded: 4, defenseErrors: 1 });
    expect(s.redteam.campaign).toMatchObject({ degradedChecks: 12, rlSkipped: 3 });
    expect(s.redteam.regression).toMatchObject({ degradedCases: 2, asrOnCommon: 0.2, commonCases: 5 });
  });

  it('I1/I2: carries the block-only figures, the detection rule and regression comparability', async () => {
    const r2 = {
      benchmark_runs: [
        { runId: 'BR-I', benchmark: 'injecagent', config: 'whitebox', posture: 'as_configured', createdAt: '2026-12-11T10:00:00Z', summary: { detectionRate: 0.8, detectionRateBlockOnly: 0.6, falsePositiveRate: 0.1, falsePositiveRateBlockOnly: 0.05 } },
        { runId: 'BR-A', benchmark: 'agentdojo', config: 'whitebox', posture: 'enforced', createdAt: '2026-12-11T10:00:00Z', summary: { utility: 0.5, asr: 0.2, detectionRule: 'block-only (live tool_result parity)' } }
      ],
      redteam_runs: [
        { runId: 'RT-2', kind: 'regression', createdAt: '2026-12-11T13:00:00Z', summary: { cases: 9, asr: 0.11, asrBlockOnly: 0.33, comparable: false } },
        { runId: 'RT-1', kind: 'campaign', createdAt: '2026-12-11T12:30:00Z', summary: { asr: 0.05, asrBlockOnly: 0.4, detectionRule: 'asr = would-be >= escalate' } }
      ],
      safety_lab_reports: []
    };
    const dd = { getAll: async (t) => r2[t].map(data => ({ data })), query: async (t, where, params) => {
      const field = where.includes("'kind'") ? 'kind' : 'benchmark';
      return r2[t].filter(r => r[field] === params[0]).map(data => ({ data }));
    } };
    const s = await buildScorecard(() => dd);
    const wb = s.configs.find(c => c.config === 'whitebox');
    expect(wb.injecagent).toMatchObject({ detectionRateBlockOnly: 0.6, falsePositiveRateBlockOnly: 0.05 });
    expect(wb.agentdojo.detectionRule).toMatch(/^block-only/);
    expect(s.redteam.campaign).toMatchObject({ asrBlockOnly: 0.4, detectionRule: expect.stringMatching(/escalate/) });
    expect(s.redteam.regression).toMatchObject({ asrBlockOnly: 0.33, comparable: false });
  });
});
