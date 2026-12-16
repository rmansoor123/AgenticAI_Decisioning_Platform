// backend/evaluation/payments/replay.js
/**
 * Offline replay of a payments simulator plan through the REAL ingestion (validation, BIN table, stores, history, linkage,
 * feature maths, scoring) on a private in-memory query db (ruling 16). Nothing touches Postgres, Kafka or an LLM; risk
 * events are off. Events are ingested in plan order (ts order), exactly as the runner publishes them. Evaluation-only:
 * this tree may read the plan's labels (label wall).
 */
import { createMemoryQueryDb } from '../shared/memory-query-db.js';
import { writeRun } from '../../services/payments/simulator/runner.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { scoreCheckout } from '../../agents/core/payment-risk/score-event.js';

/** Same contract as createPaymentsScorer().score and the same function underneath; it hands { raw, signal } to `capture`. */
export function createCapturingScorer({ weights, capture }) {
  return { weights, score: (event, history, transient) => scoreCheckout({ event, history, transient, weights, onFeatures: (f) => capture(event.checkoutId, f) }) };
}

export async function replayPaymentsPlan({ plan, secret, weights, atoRows = [], capture = null, clock = () => Date.parse(plan.windows.anchor) }) {
  const db = createMemoryQueryDb({ recordCalls: false });
  const getDb = () => db;
  for (const r of atoRows) await db.insert('auth_events', 'event_id', r.eventId, r);
  const queue = [];
  await writeRun({ plan, getDb, produce: async (topic, _key, value) => { queue.push({ topic, value }); } });
  const ingestion = createPaymentsIngestion({ getDb, secret, scorer: capture ? createCapturingScorer({ weights, capture }) : null, weights, clock, log: () => {}, riskEventsEnabled: false });
  const results = { ingested: 0, pending: 0, duplicates: 0, rejected: 0, failed: 0 };
  for (const { topic, value } of queue) {
    const r = await ingestion.ingest(topic, value);
    if (r.status === 'ingested') results.ingested++;
    else if (r.status === 'pending') results.pending++;
    else if (r.status === 'duplicate') results.duplicates++;
    else if (r.status === 'rejected') results.rejected++;
    else results.failed++;
  }
  if (results.rejected || results.failed) throw Object.assign(new Error(`replay of ${plan.runId} incomplete: ${JSON.stringify(results)}`), { code: 'replay_incomplete' });
  return { db, getDb, ingestion, results };
}
