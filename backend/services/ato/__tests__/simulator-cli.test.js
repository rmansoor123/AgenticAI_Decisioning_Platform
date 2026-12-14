// The controller CLI, offline end to end: plan -> writeRun -> (stub Kafka delivering to a real AtoIngestion on the same
// fake db) -> --wait report -> --cleanup. No Kafka, no Postgres, no LLM.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createAtoIngestion } from '../ingestion.js';
import { parseOptions, runSimulatorCli, waitForIngestion, HARD_MAX_EVENTS, USAGE } from '../simulator/cli.js';

const NOW = Date.parse('2026-12-12T10:00:30.000Z');
const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
function world() {
  const db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  const sellers = new Map();
  for (let i = 0; i < 10; i++) sellers.set(`SLR-C${i}`, { data: { sellerId: `SLR-C${i}`, country: COUNTRIES[i] } });
  db.tables.set('sellers', sellers);
  const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 66 }), log: () => {} });
  const engine = { produce: vi.fn(async (_t, _k, v) => { await ing.ingest(v); }), disconnect: vi.fn(async () => {}) };
  const logs = [];
  const deps = { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, getStreaming: vi.fn(async () => engine), streamingType: () => 'kafka', log: (m) => logs.push(m), nowMs: NOW, sleep: async () => {}, createMailbox: () => null };
  return { db, engine, logs, deps, ing };
}
const argv = (...a) => ['node', 'cli.js', ...a];
const count = (db, t) => db.tables.get(t)?.size || 0;
const SMALL = ['--sellers', '8', '--history-days', '6', '--minutes', '30'];

describe('parseOptions', () => {
  it('derives the run id from seed and anchor and applies defaults', () => {
    expect(parseOptions({ seed: '7' }, NOW)).toMatchObject({ mode: 'run', seed: 7, minutes: 60, sellers: 30, historyDays: 14, maxEvents: 20000, campaigns: ['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue'], runId: 'SIM-7-20261212T1000', anchorMs: Date.parse('2026-12-12T10:00:00.000Z'), dryRun: false, wait: false });
    expect(parseOptions({ seed: '1', campaigns: 'none', sellers: '3' }, NOW)).toMatchObject({ campaigns: [], sellers: 3 });
    expect(parseOptions({ seed: '1', campaigns: 'phishing, sim_swap', anchor: '2026-12-11T08:15:42Z', 'dry-run': true, wait: true }, NOW)).toMatchObject({ campaigns: ['phishing', 'sim_swap'], runId: 'SIM-1-20261211T0815', dryRun: true, wait: true });
    expect(parseOptions({ cleanup: 'SIM-7-20261212T1000' }, NOW)).toEqual({ mode: 'cleanup', runId: 'SIM-7-20261212T1000' });
    expect(parseOptions({ status: 'SCHED-20261212' }, NOW)).toEqual({ mode: 'status', runId: 'SCHED-20261212' });
    expect(HARD_MAX_EVENTS).toBe(50000);
  });
  it.each([
    [{}, /--seed is required/], [{ seed: 'x' }, /--seed/], [{ seed: '1', minutes: '10' }, /--minutes/], [{ seed: '1', campaigns: 'botnet' }, /unknown campaign/],
    [{ seed: '1', sellers: '5' }, /--sellers must be >= 8/], [{ seed: '1', 'max-events': String(HARD_MAX_EVENTS + 1) }, /--max-events/],
    [{ seed: '1', 'history-days': '2' }, /--history-days must be an integer 6-30/],
    [{ seed: '1', anchor: '2027-01-01T00:00:00Z' }, /future/], [{ seed: '1', anchor: 'yesterday' }, /ISO/],
    [{ cleanup: 'SIM-1', seed: '1' }, /takes no other flags/], [{ status: 'bad id' }, /run id/], [{ cleanup: 'SIM-1', status: 'SIM-1' }, /takes no other flags/]
  ])('rejects %j', (values, re) => { expect(() => parseOptions(values, NOW)).toThrow(re); });
});

describe('waitForIngestion', () => {
  it('polls until every planned event is ingested, or gives up at the deadline', async () => {
    const db = fakeQueryDb();
    const plan = { runId: 'SIM-1-W', events: [{ eventId: 'A' }, { eventId: 'B' }] };
    let t = 0;
    const log = vi.fn();
    const sleep = vi.fn(async () => { t += 1000; if (t === 2000) { await db.insert('auth_events', 'event_id', 'A', { eventId: 'A', runId: 'SIM-1-W', ts: '2026-12-12T10:00:00.000Z' }); await db.insert('auth_events', 'event_id', 'B', { eventId: 'B', runId: 'SIM-1-W', ts: '2026-12-12T10:00:01.000Z' }); } });
    expect(await waitForIngestion({ getDb: () => db, plan, timeoutMs: 60000, pollMs: 1000, sleep, log, now: () => t })).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('  ingested 0/2 ...');
    t = 0;
    const never = { runId: 'SIM-1-X', events: [{ eventId: 'Z' }] };
    expect(await waitForIngestion({ getDb: () => db, plan: never, timeoutMs: 3000, pollMs: 1000, sleep: async () => { t += 1000; }, log, now: () => t })).toEqual([]);
  });
});

describe('runSimulatorCli', () => {
  it('--help prints usage without touching the database or Kafka', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--help') })).toBe(0);
    expect(w.logs).toEqual([USAGE]);
    expect(w.deps.initDb).not.toHaveBeenCalled();
    expect(w.deps.getStreaming).not.toHaveBeenCalled();
  });
  it('rejects unknown flags (parseFlags is strict)', async () => {
    const w = world();
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '1', '--sellerz', '8') })).rejects.toThrow(/unknown flag --sellerz/);
    expect(w.deps.initDb).not.toHaveBeenCalled();
  });
  it('refuses to run off Postgres or without migration 022', async () => {
    const w = world();
    await expect(runSimulatorCli({ ...w.deps, backendType: () => 'sqlite', argv: argv('--seed', '1') })).rejects.toThrow(/DB_BACKEND=postgres/);
    const noTable = { ...w.db, count: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } };
    await expect(runSimulatorCli({ ...w.deps, getDb: () => noTable, argv: argv('--seed', '1') })).rejects.toThrow(/apply migration 022/);
  });
  it('--dry-run and an over-cap plan write nothing; off Kafka refuses before writing', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--seed', '2', ...SMALL, '--dry-run') })).toBe(0);
    expect(w.logs.at(-1)).toBe('dry run: nothing written');
    expect(w.logs.some(l => /^plan SIM-2-20261212T1000: \d+ events, 8 sellers, \d+ labels/.test(l))).toBe(true);
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '2', ...SMALL, '--max-events', '10') })).rejects.toThrow(/above --max-events 10; nothing was written/);
    await expect(runSimulatorCli({ ...w.deps, streamingType: () => 'memory', argv: argv('--seed', '2', ...SMALL) })).rejects.toThrow(/STREAMING_BACKEND=kafka/);
    expect(w.engine.produce).not.toHaveBeenCalled();
    for (const t of ['seller_identities', 'ato_ground_truth', 'ip_reputation']) expect(count(w.db, t)).toBe(0);
  });
  it('runs, waits for ingestion, reports scores by band and attack type, then cleans up to zero rows', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--seed', '4', ...SMALL, '--wait') })).toBe(0);
    const calls = w.engine.produce.mock.calls;
    const planned = calls.length;
    expect(planned).toBeGreaterThan(50);
    expect(calls.every(([topic, key, v]) => topic === 'auth.events' && key === v.sellerId && v.runId === 'SIM-4-20261212T1000')).toBe(true);
    expect(calls.every(([, , v], i) => i === 0 || calls[i - 1][2].ts <= v.ts)).toBe(true);
    expect(w.ing.status()).toMatchObject({ ingested: planned, rejected: 0, failed: 0 });
    expect(count(w.db, 'auth_events')).toBe(planned);
    expect(w.logs.some(l => /^ingested \d+\/\d+; scoring latency p50/.test(l) && l.includes(`${planned}/${planned}`))).toBe(true);
    expect(w.logs.some(l => l.startsWith('  benign: {'))).toBe(true);
    for (const t of ['phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue', 'credential_stuffing']) expect(w.logs.some(l => l.startsWith(`  label ${t}: max score`))).toBe(true);
    expect(w.logs.join('\n')).not.toMatch(/SLR-C\d/);   // no seller ids in the output
    expect(w.engine.disconnect).toHaveBeenCalled();

    // the same seed in the same minute is a run that already exists: refused before writing anything
    const before = planned;
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '4', ...SMALL) })).rejects.toThrow(/already has rows/);
    expect(w.engine.produce.mock.calls.length).toBe(before);

    w.logs.length = 0;
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--status', 'SIM-4-20261212T1000') })).toBe(0);
    expect(w.logs[0]).toMatch(/^SIM-4-20261212T1000 rows: \{"auth_events":\d+/);
    const deleteRun = vi.fn(async () => 7);   // Task 9: the injected campaign graph is cleaned of the run too
    expect(await runSimulatorCli({ ...w.deps, createGraph: () => ({ deleteRun }), argv: argv('--cleanup', 'SIM-4-20261212T1000') })).toBe(0);
    expect(deleteRun).toHaveBeenCalledWith('SIM-4-20261212T1000');
    expect(w.logs.find(l => l.startsWith('deleted: '))).toContain('"neo4j":{"deleted":7,"error":null}');
    for (const t of ['auth_events', 'auth_sessions', 'auth_devices', 'account_change_journal', 'seller_identities', 'ato_ground_truth', 'ip_reputation']) expect(count(w.db, t)).toBe(0);
    expect(count(w.db, 'sellers')).toBe(10);
  });
  it('a reused run id with existing rows is refused even when sellers are free', async () => {
    const w = world();
    await w.db.insert('auth_events', 'event_id', 'AEV-LEFT', { eventId: 'AEV-LEFT', runId: 'SIM-6-20261212T1000' });
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '6', ...SMALL) })).rejects.toThrow(/SIM-6-20261212T1000 already has rows.*--cleanup SIM-6-20261212T1000/);
    expect(w.engine.produce).not.toHaveBeenCalled();
    expect(count(w.db, 'seller_identities')).toBe(0);
  });
  it('a produce failure tells the operator how to clean up and still disconnects', async () => {
    const w = world();
    w.engine.produce.mockImplementationOnce(async () => { throw Object.assign(new Error('broker down'), { code: 'KAFKA_DOWN' }); });
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '5', ...SMALL) })).rejects.toThrow(/broker down/);
    expect(w.logs).toContain('run SIM-5-20261212T1000 stopped. Clean up with: npm run ato:simulate -- --cleanup SIM-5-20261212T1000');
    expect(w.engine.disconnect).toHaveBeenCalled();
  });
});
