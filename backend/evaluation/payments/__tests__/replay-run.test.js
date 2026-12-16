// Final review I2: an offline helper re-plans a simulator run from its id and the run's own inputs, replays it in global
// ts order, and prints per-pattern band counts beside the live ones. Here the "live" run is itself an in-memory replay of
// the same plan (same order), so live and replay must agree exactly; a perturbed live score must show up as a delta.
import { describe, it, expect, vi } from 'vitest';
import { createMemoryQueryDb } from '../../shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { planRun } from '../../../services/payments/simulator/plan.js';
import { simRunIdFor } from '../../../services/payments/simulator/ids.js';
import { replayPaymentsPlan } from '../replay.js';
import { atoFixture } from '../ato-fixture.js';
import { PAYMENTS_WEIGHTS } from '../../../services/payments/scoring.js';
import { parseSimRunId, replayRunBands, gatherRunInputs, compareBands, main } from '../replay-run.js';

const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const RUN_ID = simRunIdFor(1616, ANCHOR);
const SPEC = { buyers: 60, minutes: 30, historyDays: 2 };
const MERCHANTS = ['SLR-RR1', 'SLR-RR2', 'SLR-RR3', 'SLR-RR4'];
const LIVE_KEY = 'ab'.repeat(32);   // the live run's key differs from the replay's: only hash equality matters

async function liveDb() {
  const fx = atoFixture(1616, ANCHOR);
  const linked = [...fx.linked].sort((a, b) => a.ip.localeCompare(b.ip));   // the order resolveAtoLinkedIps hands the simulator CLI
  const plan = planRun({ runId: RUN_ID, seed: 1616, hasher: createKeyedHasher(LIVE_KEY), merchants: MERCHANTS, anchorMs: ANCHOR, atoLinked: linked, ...SPEC });
  const { db } = await replayPaymentsPlan({ plan, secret: LIVE_KEY, weights: PAYMENTS_WEIGHTS, atoRows: fx.rows });
  return { db, plan };
}
const deps = (db, backend = 'postgres') => ({ initializeDb: vi.fn(async () => backend), getDbOps: () => db, getDbBackendType: () => backend });
const run = async (argv, d) => { const out = []; const err = []; const code = await main(argv, { out: m => out.push(m), err: m => err.push(m), deps: d }); return { code, out: out.join('\n'), err: err.join('\n') }; };
const ARGV = ['--run-id', RUN_ID, '--buyers', '60', '--minutes', '30', '--history-days', '2'];

describe('payments:replay-run', () => {
  it('parses a simulator run id (inverse of simRunIdFor) and rejects anything else', () => {
    expect(parseSimRunId(RUN_ID)).toEqual({ seed: 1616, anchorMs: ANCHOR });
    for (const bad of ['PSIM-1616_20261310T1200', 'PSIM-16160_20261210T1200', 'ATO-1_20261210T1200', 'PSIM-1_20261210T1200x']) expect(() => parseSimRunId(bad)).toThrow(/run id/);
  });
  it('recovers the run inputs read-only and the offline replay equals the live run band for band', async () => {
    const { db, plan } = await liveDb();
    const before = JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, m.size]));
    const inputs = await gatherRunInputs({ getDb: () => db, runId: RUN_ID, anchorMs: ANCHOR, ...SPEC });
    expect(inputs.merchants).toEqual([...MERCHANTS].sort());
    expect(inputs.atoLinked.length).toBeGreaterThan(0);
    expect(inputs.atoRows.length).toBeGreaterThan(0);
    const replay = await replayRunBands({ runId: RUN_ID, ...SPEC, ...inputs });
    expect(replay.checkouts).toBe(plan.counts.checkouts);
    const r = await run(ARGV, deps(db));
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.planMatchesLive).toBe(true);
    expect(o.replay.byPattern).toEqual(o.live.byPattern);
    expect(o.replay.benign).toEqual(o.live.benign);
    expect(Object.keys(o.live.byPattern).length).toBeGreaterThanOrEqual(5);
    for (const v of Object.values(o.liveMinusReplay)) expect(Object.values(v.delta).every(n => n === 0)).toBe(true);
    expect(r.out).not.toMatch(/BYR-|ctok_|dfp_|CHK-|SLR-|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);   // counts only
    expect(JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, m.size]))).toBe(before);       // read-only
    // a live score that differs (e.g. a partition-ordered input) is reported as a delta
    const row = [...db.tables.get('pay_scores').values()].find(x => x.data.band === 'low');
    row.data.band = 'critical';
    const d = JSON.parse((await run(ARGV, deps(db))).out).liveMinusReplay;
    expect(Object.values(d).some(v => v.delta.low === -1 && v.delta.critical === 1)).toBe(true);
  });
  it('is not vacuous: a live score that differs from the replay shows up as a delta', async () => {
    const live = { benign: { low: 10, grey: 0, high: 0, critical: 0 }, byPattern: { stolen_card: { low: 1, grey: 0, high: 2, critical: 0 } } };
    const replay = { benign: { low: 10, grey: 0, high: 0, critical: 0 }, byPattern: { stolen_card: { low: 0, grey: 0, high: 3, critical: 0 } } };
    expect(compareBands(live, replay).stolen_card).toEqual({ liveHighPlus: 2, replayHighPlus: 3, delta: { low: 1, grey: 0, high: -1, critical: 0 } });
  });
  it('refuses without a run id, off Postgres and for an unknown run', async () => {
    expect((await run(['--buyers', '60'], deps(createMemoryQueryDb()))).code).toBe(1);
    expect((await run(ARGV, deps(createMemoryQueryDb(), 'memory'))).err).toMatch(/db_backend_not_postgres/);
    expect((await run(ARGV, deps(createMemoryQueryDb()))).err).toMatch(/run_not_found/);
    expect((await run(['--help'], null)).out).toMatch(/payments:replay-run/);
  });
});
