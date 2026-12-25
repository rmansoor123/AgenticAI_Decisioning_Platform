// R2 / R9: the CLI refuses without the key, off Postgres and off Kafka; --help and --dry-run need no Kafka; output carries
// counts and run ids only.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { main, parseOptions, HARD_MAX_EVENTS, MAX_SEED } from '../simulator/cli.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { planRun } from '../simulator/plan.js';
import { CHECKOUT_TOPIC } from '../constants.js';
import { compactTs } from '../simulator/catalog.js';
import { TEST_KEY } from './helpers/events.js';

const NOW = Date.parse('2026-12-10T12:00:30.000Z');
async function deps(backend = 'postgres') {
  const db = fakeQueryDb();
  for (let i = 0; i < 25; i++) await db.insert('sellers', 'seller_id', `SLR-C${i}`, { sellerId: `SLR-C${i}` });
  return { initializeDb: vi.fn(async () => backend), getDbOps: () => db, getDbBackendType: () => backend, getStreamingBackend: vi.fn(async () => ({ produce: vi.fn() })), getStreamingBackendType: () => 'kafka' };
}
const run = async (argv, { env = { PAYMENTS_HASH_KEY: TEST_KEY }, d } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW, deps: d ?? await deps() });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

describe('payments:simulate', () => {
  it('parses and bounds its options', () => {
    expect(parseOptions({ seed: '5' }, NOW)).toMatchObject({ mode: 'run', seed: 5, buyers: 150, merchants: 20, minutes: 60, historyDays: 14, maxEvents: 20000, anchorMs: Date.parse('2026-12-10T12:00:00.000Z') });
    expect(parseOptions({ seed: '5', patterns: 'none', buyers: '10' }, NOW).patterns).toEqual([]);
    expect(() => parseOptions({}, NOW)).toThrow(/--seed/);
    expect(() => parseOptions({ seed: '5', patterns: 'nope' }, NOW)).toThrow(/unknown pattern/);
    expect(() => parseOptions({ seed: '5', 'max-events': String(HARD_MAX_EVENTS + 1) }, NOW)).toThrow();
    expect(() => parseOptions({ seed: '5', anchor: '2027-01-01T00:00:00.000Z' }, NOW)).toThrow(/future/);
    expect(parseOptions({ cleanup: 'PSIM-5_20261210T1200' }, NOW)).toEqual({ mode: 'cleanup', runId: 'PSIM-5_20261210T1200' });
  });
  it('--help needs nothing', async () => {
    const d = await deps();
    const r = await run(['--help'], { env: {}, d });
    expect(r.code).toBe(0);
    expect(r.out).toContain('npm run payments:simulate');
    expect(d.initializeDb).not.toHaveBeenCalled();
  });
  it('refuses a run without PAYMENTS_HASH_KEY (code only) before any I/O', async () => {
    const d = await deps();
    const r = await run(['--seed', '5'], { env: {}, d });
    expect(r.code).toBe(1);
    expect(r.err).toBe('refused: hash_key_missing');
    expect(d.initializeDb).not.toHaveBeenCalled();
  });
  it('refuses off Postgres', async () => {
    const r = await run(['--seed', '5'], { d: await deps('sqlite') });
    expect(r).toMatchObject({ code: 1, err: 'refused: db_backend_not_postgres' });
  });
  it('--dry-run plans with real merchants, prints counts only and never touches Kafka', async () => {
    const d = await deps();
    const r = await run(['--seed', '5', '--buyers', '60', '--merchants', '5', '--dry-run'], { d });
    expect(r.code).toBe(0);
    const summary = JSON.parse(r.out);
    expect(summary).toMatchObject({ runId: 'PSIM-5_20261210T1200', dryRun: true, counts: { buyers: 60 } });
    expect(summary.skipped).toEqual([{ pattern: 'ato_linked_spend', reason: 'no_ato_infrastructure' }]);
    expect(r.out).not.toMatch(/BYR-|CHK-|SLR-|ctok_|cfp_|adr_|dfp_|100\.7/);
    expect(d.getStreamingBackend).not.toHaveBeenCalled();
  });
  it('a run produces every event through the streaming engine', async () => {
    const d = await deps();
    const r = await run(['--seed', '6', '--buyers', '50', '--merchants', '5', '--minutes', '30', '--history-days', '2'], { d });
    expect(r.code).toBe(0);
    const engine = await d.getStreamingBackend.mock.results[0].value;
    expect(engine.produce.mock.calls.length).toBe(JSON.parse(r.out.split('\n')[0]).counts.events);
  });
  it('names the run PSIM-<seed>_<ts>: the largest allowed seed still yields a valid run id and PAN-free, schema-valid events', async () => {
    const d = await deps();
    const seed = MAX_SEED;
    const r = await run(['--seed', String(seed), '--buyers', '60', '--merchants', '5', '--minutes', '30', '--history-days', '2', '--dry-run'], { d });
    expect(r.code).toBe(0);
    const { runId } = JSON.parse(r.out);
    expect(runId).toBe(`PSIM-${seed}_${compactTs(Date.parse('2026-12-10T12:00:00.000Z'))}`);
    const merchants = ['SLR-C0', 'SLR-C1', 'SLR-C2', 'SLR-C3', 'SLR-C4'];
    const plan = planRun({ runId, seed, hasher: createKeyedHasher(TEST_KEY), merchants, buyers: 60, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 30, historyDays: 2 });
    expect(plan.events.length).toBeGreaterThan(100);
    for (const e of plan.events) {
      const n = e.topic === CHECKOUT_TOPIC ? normalizeCheckoutEvent(e.value, { accountField: 'buyerId' }) : normalizeIssuerEvent(e.value, { accountField: 'buyerId' });
      expect(n.ok, `${e.topic}: ${n.reason}`).toBe(true);
      expect(findPanLike(e.value)).toBeNull();
      expect(findPanLike(e.key)).toBeNull();
    }
  });
  it('seeds above the cap are refused with a code (a long seed digit run would make the run id PAN-shaped)', async () => {
    expect(MAX_SEED).toBe(9999);
    expect(() => parseOptions({ seed: '10000' }, NOW)).toThrow(/seed_out_of_range/);
    expect(() => parseOptions({ seed: '2147483647' }, NOW)).toThrow(/seed_out_of_range/);
    expect(parseOptions({ seed: '9999' }, NOW).seed).toBe(9999);
    expect(findPanLike({ runId: 'PSIM-2147483647_20261210T1200' })).not.toBeNull();   // the reason for the cap
    expect(findPanLike({ runId: `PSIM-${MAX_SEED}_20261210T1200` })).toBeNull();
    const d = await deps();
    const r = await run(['--seed', '2147483647', '--dry-run'], { d });
    expect(r).toMatchObject({ code: 1 });
    expect(r.err).toMatch(/^seed_out_of_range/);
    expect(d.initializeDb).not.toHaveBeenCalled();
  });
  it('--cleanup and --status accept the underscore run id and refuse extra flags', async () => {
    const d = await deps();
    const r = await run(['--status', 'PSIM-5_20261210T1200'], { d });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ runId: 'PSIM-5_20261210T1200', rows: { pay_checkouts: 0 } });
    expect((await run(['--cleanup', 'PSIM-5_20261210T1200', '--seed', '5'], { d })).code).toBe(1);
  });
  it('never runs by default: no flags, or a run flag without a seed, refuses before any I/O', async () => {
    const d = await deps();
    for (const argv of [[], ['--dry-run'], ['--wait'], ['--buyers', '60']]) {
      const r = await run(argv, { d });
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/--seed is required/);
    }
    expect(d.initializeDb).not.toHaveBeenCalled();
    expect(d.getStreamingBackend).not.toHaveBeenCalled();
  });
  it('P3: --disputes is opt-in, --dispute-day-ms is bounded and needs --disputes', () => {
    expect(parseOptions({ seed: '5' }, NOW)).toMatchObject({ disputes: false, disputeDayMs: 60000 });
    expect(parseOptions({ seed: '5', disputes: true, 'dispute-day-ms': '2000' }, NOW)).toMatchObject({ disputes: true, disputeDayMs: 2000 });
    expect(() => parseOptions({ seed: '5', disputes: true, 'dispute-day-ms': '50' }, NOW)).toThrow(/--dispute-day-ms/);
    expect(() => parseOptions({ seed: '5', 'dispute-day-ms': '2000' }, NOW)).toThrow(/needs --disputes/);
  });
  it('P3: a run with --disputes produces the planned chargebacks after the checkouts (sleep injected)', async () => {
    const d = await deps();
    const produce = vi.fn(async () => {});
    d.getStreamingBackend = vi.fn(async () => ({ produce }));
    const out = []; const err = [];
    const code = await main(['--seed', '5', '--disputes', '--dispute-day-ms', '100'], { env: { PAYMENTS_HASH_KEY: TEST_KEY }, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW, deps: d, sleep: async () => {} });
    expect(code).toBe(0);
    const topics = produce.mock.calls.map(c => c[0]);
    const first = topics.indexOf('payments.disputes');
    expect(first).toBeGreaterThan(0);
    expect(topics.slice(first).every(t => t === 'payments.disputes')).toBe(true);
    expect(out.join('\n')).toMatch(/"disputesProduced":\d+/);
  });
});

describe('payments:simulate --cleanup and the payments graph (plan P4 ruling 23)', () => {
  it('passes a graph only when GRAPH_BACKEND=neo4j and always closes it; without it no graph is created', async () => {
    const d = await deps();
    const deleteRun = vi.fn(async () => 4);
    const close = vi.fn(async () => {});
    d.createGraph = vi.fn(async () => ({ graph: { deleteRun }, close }));
    const off = await run(['--cleanup', 'PSIM-5_20261210T1200'], { d });
    expect(off.code).toBe(0);
    expect(d.createGraph).not.toHaveBeenCalled();
    expect(JSON.parse(off.out).deleted).not.toHaveProperty('neo4j');
    const on = await run(['--cleanup', 'PSIM-5_20261210T1200'], { d, env: { PAYMENTS_HASH_KEY: TEST_KEY, GRAPH_BACKEND: 'neo4j' } });
    expect(on.code).toBe(0);
    expect(deleteRun).toHaveBeenCalledWith('PSIM-5_20261210T1200');
    expect(JSON.parse(on.out).deleted.neo4j).toEqual({ deleted: 4 });
    expect(close).toHaveBeenCalledTimes(1);
    deleteRun.mockRejectedValueOnce(Object.assign(new Error('bolt 10.0.0.3'), { code: 'ServiceUnavailable' }));
    const failed = await run(['--cleanup', 'PSIM-5_20261210T1200'], { d, env: { PAYMENTS_HASH_KEY: TEST_KEY, GRAPH_BACKEND: 'neo4j' } });
    expect(failed.code).toBe(0);
    expect(JSON.parse(failed.out).deleted.neo4j).toEqual({ error: 'ServiceUnavailable' });
    expect(failed.out + failed.err).not.toMatch(/10\.0\.0\.3/);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
