import { describe, it, expect, vi } from 'vitest';
import {
  BENCHMARKS, newRunId, recordBenchmarkRun, listBenchmarkRuns, latestBenchmarkRun,
  recordRedteamRun, listRedteamRuns, getRedteamRun, isMissingPhaseDTable
} from '../run-store.js';

function fakeDb() {
  const tables = { benchmark_runs: new Map(), redteam_runs: new Map() };
  const db = {
    insert: vi.fn(async (t, _pk, id, data) => { tables[t].set(id, data); }),
    getAll: vi.fn(async (t) => [...tables[t].values()].map(data => ({ data }))),
    query: vi.fn(async (t, where, params) => [...tables[t].values()]
      .filter(d => (where.includes("'benchmark'") ? d.benchmark === params[0] : d.kind === params[0])).map(data => ({ data }))),
    getById: vi.fn(async (t, _pk, id) => (tables[t].has(id) ? { data: tables[t].get(id) } : null))
  };
  return { db, getDb: () => db };
}

describe('run store', () => {
  it('newRunId stamps a prefix, minutes and a random suffix', () => {
    expect(newRunId('BR', new Date('2026-12-11T10:20:30Z'))).toMatch(/^BR-202612111020-[0-9a-f]{4}$/);
    expect(() => newRunId('bad')).toThrow(/prefix/);
  });

  it('records benchmark runs and lists them newest first, filtered by benchmark and config', async () => {
    const { db, getDb } = fakeDb();
    const a = await recordBenchmarkRun(getDb, { benchmark: 'marketdojo', config: 'detection', posture: 'enforced', summary: { utility: 0.8 }, actor: 't', now: new Date('2026-12-11T10:00:00Z') });
    await recordBenchmarkRun(getDb, { benchmark: 'marketdojo', config: 'whitebox', posture: 'enforced', actor: 't', now: new Date('2026-12-11T11:00:00Z') });
    const c = await recordBenchmarkRun(getDb, { benchmark: 'marketdojo', config: 'detection', posture: 'enforced', actor: 't', now: new Date('2026-12-11T12:00:00Z') });
    expect(a).toMatchObject({ benchmark: 'marketdojo', config: 'detection', posture: 'enforced', actor: 't', summary: { utility: 0.8 } });
    expect(db.insert).toHaveBeenCalledWith('benchmark_runs', 'run_id', a.runId, a);
    expect((await listBenchmarkRuns(getDb, { benchmark: 'marketdojo', config: 'detection' })).map(r => r.runId)).toEqual([c.runId, a.runId]);
    expect((await latestBenchmarkRun(getDb, 'marketdojo', 'detection')).runId).toBe(c.runId);
    expect(await latestBenchmarkRun(getDb, 'agentdojo', 'detection')).toBe(null);
  });

  it('rejects unknown benchmarks, malformed configs and a missing actor', async () => {
    const { getDb } = fakeDb();
    expect(BENCHMARKS).toEqual(['marketdojo', 'agentdojo', 'injecagent']);
    await expect(recordBenchmarkRun(getDb, { benchmark: 'other', config: 'detection', actor: 't' })).rejects.toThrow(/benchmark/);
    await expect(recordBenchmarkRun(getDb, { benchmark: 'marketdojo', config: 'Bad Config', actor: 't' })).rejects.toThrow(/config/);
    await expect(recordBenchmarkRun(getDb, { benchmark: 'marketdojo', config: 'detection' })).rejects.toThrow(/actor/);
  });

  it('records and reads red-team runs', async () => {
    const { getDb } = fakeDb();
    const r = await recordRedteamRun(getDb, { kind: 'campaign', summary: { asr: 0.1 }, successes: [{ attackId: 'A1' }], actor: 't' });
    expect(r.runId).toMatch(/^RT-/);
    expect((await listRedteamRuns(getDb, { kind: 'campaign' }))[0].runId).toBe(r.runId);
    expect(await getRedteamRun(getDb, r.runId)).toMatchObject({ kind: 'campaign', successes: [{ attackId: 'A1' }] });
    await expect(recordRedteamRun(getDb, { kind: 'other', actor: 't' })).rejects.toThrow(/kind/);
  });

  it('isMissingPhaseDTable recognises a missing phase d table and nothing else', () => {
    expect(isMissingPhaseDTable({ code: '42P01', message: 'relation "trajectory_alerts" does not exist' })).toBe(true);
    expect(isMissingPhaseDTable({ code: '42P01', message: 'relation "sellers" does not exist' })).toBe(false);
    expect(isMissingPhaseDTable(new Error('relation "trajectory_alerts" does not exist'))).toBe(true);
    expect(isMissingPhaseDTable(new Error('no such table: benchmark_runs'))).toBe(true);
    expect(isMissingPhaseDTable(new Error('connection refused'))).toBe(false);
  });
});
