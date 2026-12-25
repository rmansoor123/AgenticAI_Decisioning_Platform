// backend/services/payments/__tests__/helpers/golden-run.js — 200 checkouts without an agent reference, through the real
// ingestion and prevention on the memory db (plan K2 step 5.1). fixtures/non-agent-golden.json holds the exact JSON text of every
// stored row, written with the code BEFORE the agent-trust overlay existed (commit "test(payments): golden rows ..."). Do not
// regenerate it to make a test pass: a difference means that checkouts without an agent are scored or stored differently.
import { createHash } from 'crypto';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../../agents/core/payment-risk/hashing.js';
import { planRun } from '../../simulator/plan.js';
import { createPaymentsIngestion } from '../../ingestion.js';
import { createPaymentsPrevention } from '../../prevention.js';
import { CHECKOUT_TOPIC } from '../../constants.js';
import { TEST_KEY } from './events.js';

export const GOLDEN_TABLES = Object.freeze(['pay_scores', 'pay_checkouts', 'pay_actions', 'risk_events']);
export const GOLDEN_CHECKOUTS = 200;
const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const ATO_IP = '198.19.1.1';

/** The newest 200 checkouts of the seed (the attack patterns run last) with their issuer results, in plan order. */
export function goldenEvents() {
  const plan = planRun({
    runId: 'PSIM-9311_20261210T1200', seed: 9311, hasher: createKeyedHasher(TEST_KEY), merchants: Array.from({ length: 12 }, (_, i) => `SLR-GOLD${i}`),
    buyers: 60, anchorMs: ANCHOR, minutes: 60, historyDays: 3, atoLinked: [{ ip: ATO_IP, networkType: 'hosting', country: 'NL' }], disputes: false
  });
  const ids = new Set(plan.events.filter(e => e.topic === CHECKOUT_TOPIC).slice(-GOLDEN_CHECKOUTS).map(e => e.value.checkoutId));
  return plan.events.filter(e => ids.has(e.value.checkoutId));
}

/** The same checkouts as made by an agent (plan K3 Task 4): a reference each, and a fixed trust answer without behaviour numbers
 *  that depends on the checkout id only (none for every ninth). */
export function agentGoldenEvents() {
  const letters = (id) => createHash('sha256').update(id).digest('hex').slice(0, 16).replace(/[0-9a-f]/g, (c) => 'ABCDEFGHIJKLMNOP'[parseInt(c, 16)]);
  return goldenEvents().map(e => (e.topic === CHECKOUT_TOPIC ? { ...e, value: { ...e.value, agentRequestRef: `KRQ-${letters(e.value.checkoutId)}` } } : e));
}
export async function agentGoldenTrust({ checkoutId }) {
  const [a, b, c, d, n] = createHash('sha256').update(`trust:${checkoutId}`).digest();
  if (n % 9 === 0) return null;
  return {
    version: 'kya-verify-v1', result: ['verified', 'verified', 'unverified', 'invalid'][a % 4], mandateCheck: 'in_scope', headroom: b % 5 === 0 ? null : Math.round(b / 255 * 100) / 1000,
    operatorStanding: ['active', 'restricted', 'not_active', 'unknown'][c % 4], hijackLevel: d % 4, codes: ['reservation_ok']
  };
}
/** SHA-256 of every table's rows, in their stored order. */
export const goldenHashes = (rows) => Object.fromEntries(GOLDEN_TABLES.map(t => [t, createHash('sha256').update(rows[t].join('\n')).digest('hex')]));

/** { table: [row as JSON text, ...] } in the order the rows were first written; computedMs (a measured time) is set to 0. */
export async function goldenRun({ events = goldenEvents(), ...over } = {}) {
  const db = fakeQueryDb({ recordCalls: false });
  const getDb = () => db;
  const clock = () => ANCHOR;
  const log = () => {};
  await db.insert('auth_events', 'event_id', 'AEV-1', { eventId: 'AEV-1', ip: ATO_IP, ts: '2026-12-08T00:00:00.000Z', networkType: 'hosting', geo: { country: 'NL' }, score: { band: 'high', value: 85 } });
  const ingestion = createPaymentsIngestion({ getDb, secret: TEST_KEY, clock, log, ...over });
  const prevention = createPaymentsPrevention({ getDb, clock, log, breaker: { slowMs: 60000 } });
  ingestion.setPrevention(prevention);
  for (const { topic, value } of events) {
    const r = await ingestion.ingest(topic, JSON.stringify(value));
    if (r.status !== 'ingested' && r.status !== 'pending') throw new Error(`golden event ${r.status}: ${r.reason}`);
    await prevention.drain({ timeoutMs: 60000 });   // one event at a time: the order of the rows never depends on timing
  }
  const text = (row) => JSON.stringify('computedMs' in row ? { ...row, computedMs: 0 } : row);
  return Object.fromEntries(GOLDEN_TABLES.map(t => [t, [...(db.tables.get(t)?.values() ?? [])].map(r => text(r.data))]));
}
