// backend/evaluation/payments/replay.js
/**
 * Offline replay of a payments simulator plan through the REAL ingestion (validation, BIN table, stores, history, linkage,
 * feature maths, scoring) on a private in-memory query db (ruling 16). Nothing touches Postgres, Kafka or an LLM; risk
 * events are off. Events are ingested in plan order (ts order), exactly as the runner publishes them. Evaluation-only:
 * this tree may read the plan's labels (label wall).
 * P2 (Task 8): an optional `prevention({ getDb, clock })` factory attaches the REAL prevention pipeline after the ingestion
 * is created; ingestion hands each step off at admission (final fix I1) and the replay waits for every admitted pass, its
 * follow-ups and the executor FIFO (pipeline.drain, REPLAY_PREVENTION_TIMEOUT_MS) before it throws prevention_incomplete
 * when any checkout or settle was skipped (circuit breaker, queue bound), failed or timed out. The FIFO runs the steps in
 * ingest order, so results do not depend on timing. Existing callers pass no factory.
 * P4 (Task 9, A8): `model` (a ModelScorer) is handed to the ingestion; `intelligence` is a factory
 * `({ getDb, clock }) => ({ hook, service }) | null`, called right after the private db exists and before the ingestion is
 * created, whose `hook` the ingestion observes (offline, the hook's backstop timeout is the replay's, so results never depend
 * on timing); `onBeforeIngest({ topic, value, ctx })` runs before each event is ingested (e.g. campaign ticks on simulated time).
 * The factory's result is returned as `intelligence`.
 */
import { createMemoryQueryDb } from '../shared/memory-query-db.js';
import { writeRun } from '../../services/payments/simulator/runner.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { scoreCheckout } from '../../agents/core/payment-risk/score-event.js';

/** Same contract as createPaymentsScorer().score and the same function underneath; it hands { raw, signal } to `capture` and,
 *  when given, the gathered inputs and the scored (enriched) event to `captureInputs` (plan P4 Task 2; additive). */
export function createCapturingScorer({ weights, capture, captureInputs = null }) {
  return {
    weights,
    score: (event, history, transient) => scoreCheckout({
      event, history, transient, weights,
      onInputs: captureInputs ? (inputs) => captureInputs(event.checkoutId, inputs, event) : null,
      onFeatures: (f) => capture(event.checkoutId, f)
    })
  };
}

/** An offline replay waits for every prevention step (results never depend on timing). */
export const REPLAY_PREVENTION_TIMEOUT_MS = 600000;

/** The prevention counters that mean a checkout or a settle was skipped, failed or timed out (P2 Task 8). */
const PREVENTION_GAPS = Object.freeze(['skippedBreaker', 'skippedQueueFull', 'issuersSkipped', 'breakerTrips', 'agentFailed', 'failed', 'holdFailed', 'passFailed']);

/** Fails loudly (code prevention_incomplete) unless every ingested checkout reached pass 1 and nothing was skipped, failed or
 *  timed out: an offline evaluation never produces metrics over skipped checkouts. Returns the prevention status. */
export function assertPreventionComplete({ runId, prevention, ingestion }) {
  const st = prevention.status();
  const gaps = Object.fromEntries([
    ...PREVENTION_GAPS.map(k => [k, Number(st[k]) || 0]),
    ['preventionTimeouts', ingestion.stats.preventionTimeouts], ['preventionFailed', ingestion.stats.preventionFailed],
    ['pass1Missing', ingestion.stats.ingested - st.checkouts]   // stats.ingested counts committed checkouts only
  ].filter(([, v]) => v !== 0));
  if (Object.keys(gaps).length) throw Object.assign(new Error(`prevention replay of ${runId} incomplete: ${JSON.stringify(gaps)}`), { code: 'prevention_incomplete' });
  return st;
}

export async function replayPaymentsPlan({ plan, secret, weights, atoRows = [], capture = null, captureInputs = null, clock = () => Date.parse(plan.windows.anchor), prevention = null, model = null, intelligence = null, onBeforeIngest = null }) {
  const db = createMemoryQueryDb({ recordCalls: false });
  const getDb = () => db;
  const ctx = intelligence ? (intelligence({ getDb, clock }) ?? null) : null;
  for (const r of atoRows) await db.insert('auth_events', 'event_id', r.eventId, r);
  const queue = [];
  await writeRun({ plan, getDb, produce: async (topic, _key, value) => { queue.push({ topic, value }); } });
  const ingestion = createPaymentsIngestion({
    getDb, secret, scorer: capture ? createCapturingScorer({ weights, capture, captureInputs }) : null, weights, clock, log: () => {}, riskEventsEnabled: false, preventionTimeoutMs: REPLAY_PREVENTION_TIMEOUT_MS,
    ...(model ? { model } : {}), ...(ctx?.hook ? { intelligence: ctx.hook, intelligenceTimeoutMs: REPLAY_PREVENTION_TIMEOUT_MS } : {})
  });
  const pipeline = prevention ? prevention({ getDb, clock }) : null;
  if (pipeline) ingestion.setPrevention(pipeline);
  const results = { ingested: 0, pending: 0, duplicates: 0, rejected: 0, failed: 0 };
  for (const { topic, value } of queue) {
    if (onBeforeIngest) await onBeforeIngest({ topic, value, ctx });
    const r = await ingestion.ingest(topic, value);
    if (r.status === 'ingested') results.ingested++;
    else if (r.status === 'pending') results.pending++;
    else if (r.status === 'duplicate') results.duplicates++;
    else if (r.status === 'rejected') results.rejected++;
    else results.failed++;
  }
  if (results.rejected || results.failed) throw Object.assign(new Error(`replay of ${plan.runId} incomplete: ${JSON.stringify(results)}`), { code: 'replay_incomplete' });
  let preventionStatus = null;
  if (pipeline) {
    if ((await pipeline.drain({ timeoutMs: REPLAY_PREVENTION_TIMEOUT_MS })) === 'timeout') throw Object.assign(new Error(`prevention replay of ${plan.runId} incomplete: drain_timeout`), { code: 'prevention_incomplete' });
    preventionStatus = assertPreventionComplete({ runId: plan.runId, prevention: pipeline, ingestion });
  }
  return { db, getDb, ingestion, results, prevention: preventionStatus, intelligence: ctx };
}
