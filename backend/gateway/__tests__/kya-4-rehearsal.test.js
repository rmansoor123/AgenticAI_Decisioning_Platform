// kya-4.integration.js, played from its first check to its last look without a stack: the database, Kafka and Redis are stand-ins
// (helpers/offline-stack.js), and the run has a development seed. It shows that the suite holds together, that it asks for what the services
// really answer, and that it removes what it writes. What Postgres, Kafka and Redis do is shown only by the controller's run.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { createServer } from 'http';
import { PAUSE } from './helpers/kya-4-checks.js';

const stack = await vi.hoisted(async () => {
  const { offlineDb, offlineKafka, OfflineRedis } = await import('./helpers/offline-stack.js');
  return { db: offlineDb({ unique: { kya_liability: ['disputeId'] } }), kafka: offlineKafka(), redis: new OfflineRedis() };
});
vi.mock('../../shared/common/database-factory.js', () => ({ initializeDb: async () => 'postgres', getDbBackendType: () => 'postgres', getDbOps: () => stack.db }));
vi.mock('../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => stack.kafka, getStreamingBackendType: () => 'kafka' }));
vi.mock('../../shared/common/redis-client.js', () => ({ getRedisClient: () => stack.redis, isRedisAvailable: () => true, closeRedis: async () => {} }));
// the real table and the real guard answer first; only then is the seed exchanged for one of development
const asked = vi.hoisted(() => []);
vi.mock('../../evaluation/kya/seeds.js', async (load) => { const real = await load(); return { ...real, assertK4Seed: (...args) => { asked.push(real.assertK4Seed(...args)); return 7; } }; });

const { AGENT_SAFETY_POLICIES } = await import('../../agents/core/safety/policies/agent-safety-pack.js');
const { normalizePolicy } = await import('../../agents/core/safety/policy-registry.js');
const { KYA_PACK } = await import('../../services/kya/policies/kya-pack.js');

// what a database holds before the suite: 40 policies and the kept runs, one with a posting of its own
const { db } = stack;
const policies = [...KYA_PACK.policies, ...AGENT_SAFETY_POLICIES].map(normalizePolicy);
while (policies.length < 40) policies.push({ policyId: `TS-FILLER-${policies.length}`, mode: 'shadow' });
for (const p of policies) await db.insert('safety_policies', 'policy_id', p.policyId, p);
await db.insert('safety_controls', 'control_id', 'global', { killSwitch: { on: false } });
for (const runId of ['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139', 'PSIM-4646_20261220T2052']) await db.insert('pay_checkouts', 'checkout_id', `CHK-${runId}`, { checkoutId: `CHK-${runId}`, runId, simulated: true });
await db.insert('kya_operators', 'operator_id', 'KOP-KEPT', { operatorId: 'KOP-KEPT', runId: 'KSIM-3030_20261221T0000', simulated: true, status: 'active' });
for (const [side, entryType, accountType] of [['D', 'DEBIT', 'SUSPENSE'], ['C', 'CREDIT', 'SETTLEMENT']]) await db.insert('financial_ledger', 'entry_id', `LED-KEPT-${side}`, { entryId: `LED-KEPT-${side}`, ledgerEntryGroup: 'LED-KEPT', entryType, accountType, amount: 12.5, sellerId: 'PLATFORM', metadata: {} });
// a kept K4 run whose case is not what the rules say now: a sweep that followed it would write it anew
const KEPT_K4 = 'KSIM-3070_20261225T2200';
await db.insert('pay_checkouts', 'checkout_id', 'CHK-KEPT', { checkoutId: 'CHK-KEPT', agentRequestRef: 'KRQ-KEPT', amountCents: 100, currency: 'USD', runId: KEPT_K4, simulated: true });
await db.insert('pay_disputes', 'dispute_id', 'PDS-KEPT', { disputeId: 'PDS-KEPT', checkoutId: 'CHK-KEPT', state: 'evidence_due', agentPurchase: true, amountCents: 100, currency: 'USD', runId: KEPT_K4, simulated: true });
await db.insert('kya_liability', 'liability_id', 'KLB-KEPT', { liabilityId: 'KLB-KEPT', disputeId: 'PDS-KEPT', checkoutId: 'CHK-KEPT', status: 'proposed', version: 1, proposal: { party: 'principal', digest: 'old' }, recovery: null, attentionCodes: [], history: [], runId: KEPT_K4, simulated: true });
const contents = () => JSON.stringify([...db.tables].map(([t, rows]) => [t, [...rows].map(([id, r]) => [id, r.data])]).filter(([, rows]) => rows.length).sort());
const start = contents();

// a posting on a reserve that arrives when its operator is already deleted: the cleanup refuses, and the suite has to remove it
const late = { rows: [], arrived: 0 };
const { delete: remove } = db;
db.delete = async (table, pk, id) => {
  const row = db.tables.get(table)?.get(id)?.data;
  if (table === 'financial_ledger' && String(row?.sellerId).startsWith('krv_') && late.rows.length < 2 && !late.arrived && (!late.rows.length || late.rows[0].ledgerEntryGroup === row.ledgerEntryGroup)) late.rows.push(row);
  await remove(table, pk, id);
  if (table !== 'kya_operators' || late.arrived || late.rows.length < 2 || [...db.tables.get(table).values()].some(o => o.data.runId !== 'KSIM-3030_20261221T0000')) return;
  late.arrived = late.rows.length;
  setTimeout(() => { for (const x of late.rows) db.insert('financial_ledger', 'entry_id', x.entryId, x); }, 5);
};

const env = { DB_BACKEND: 'postgres', STREAMING_BACKEND: 'kafka', CACHE_BACKEND: 'redis', PORT: String(await closedPort()), PAYMENTS_DISPUTE_DRAFTER: 'true' };   // the drafter stays off whatever this says
for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
Object.assign(PAUSE, { settleMs: 20, lateMs: 20 });
/** A port on which nothing listens: the check for a running gateway is the real one, and must not find the real one. */
async function closedPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const { port } = server.address();
  await new Promise((r) => { server.close(r); });
  return port;
}

// registered before the suite's own hook, so it runs after it
afterAll(() => {
  vi.unstubAllEnvs();
  expect(late.arrived).toBe(2);
  expect(contents()).toBe(start);
  expect(stack.kafka.groups).toEqual([]);
});
await import('./kya-4.integration.js');

it('the suite itself runs with seed 3073 only', () => { expect(asked).toEqual([3073]); });
describe('the stand-ins', () => {
  it('keep no order of keys', async () => {
    await db.insert('it_probe', 'id', 'x', { liabilityId: 1, a: { zz: 1, b: 2 } });
    expect(JSON.stringify((await db.getById('it_probe', 'id', 'x')).data)).toBe('{"a":{"b":2,"zz":1},"liabilityId":1}');
    await db.delete('it_probe', 'id', 'x');
  });
});
