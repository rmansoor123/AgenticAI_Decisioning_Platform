// backend/evaluation/ato/replay.js
/**
 * Offline replay of a simulator plan through the REAL ATO ingestion (validation, stores, history, feature maths, scoring)
 * on a private in-memory query db (plan ATO-2 rulings 3, 19). Nothing touches Postgres, Kafka or an LLM. Events are
 * ingested in plan order (ts order), exactly as the runner publishes them. Evaluation-only: this tree may read the plan's
 * ground-truth labels (label wall). Used by calibration (capturing scorer) and the enforced-posture evaluation.
 */
import { createMemoryQueryDb } from '../shared/memory-query-db.js';
import { writeRun } from '../../services/ato/simulator/runner.js';
import { createAtoIngestion } from '../../services/ato/ingestion.js';
import { createAtoScorer } from '../../services/ato/scoring.js';
import { scoreAuthEvent } from '../../agents/core/account-security/score-event.js';

/** The live ThresholdManager bands recorded on every ATO-1 score (13b): grey 31-79, high >= 80. */
export const REPLAY_BANDS = Object.freeze({ greyFrom: 31, highFrom: 80 });

/** Same contract as createAtoScorer().score, and the same function: it delegates to the production scoreAuthEvent (fixed
 *  bands instead of the ThresholdManager). It hands the { raw, signal } that score was computed from to `capture`, and the
 *  gathered inputs plus the normalized event to `captureInputs`, so calibration data can never drift from live scoring
 *  (parity test in replay.test.js). */
export function createCapturingScorer({ weights, bands = REPLAY_BANDS, capture = null, captureInputs = null }) {
  return {
    weights,
    bands: () => ({ ...bands }),
    score: (event, accountId, history) => scoreAuthEvent({ event, accountId, history, weights, bands: { ...bands }, onFeatures: capture ? (features) => capture(event.eventId, features) : null, onInputs: captureInputs ? (inputs) => captureInputs(event.eventId, inputs, event) : null })
  };
}

export async function replayPlan({ plan, weights, bands = REPLAY_BANDS, capture = null, captureInputs = null, beforeIngest = null, onBeforeEvent = null, clock = () => Date.parse(plan.windows.anchor) }) {
  const db = createMemoryQueryDb({ recordCalls: false, appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  const getDb = () => db;
  const queue = [];
  await writeRun({ plan, getDb, produce: async (_topic, _key, value) => { queue.push(value); } });
  const scorer = (capture || captureInputs)
    ? createCapturingScorer({ weights, bands, capture, captureInputs })
    : createAtoScorer({ weights, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: bands.greyFrom - 1, AUTO_REJECT_MIN_RISK: bands.highFrom }) });
  const ingestion = createAtoIngestion({ getDb, scorer, clock, log: () => {} });
  if (beforeIngest) await beforeIngest({ getDb, db, ingestion });
  const results = { ingested: 0, duplicates: 0, rejected: 0, failed: 0 };
  for (const value of queue) {
    if (onBeforeEvent) await onBeforeEvent(value);
    const r = await ingestion.ingest(value);
    if (r.status === 'ingested') results.ingested++;
    else if (r.status === 'duplicate') results.duplicates++;
    else if (r.status === 'rejected') results.rejected++;
    else results.failed++;
  }
  if (results.rejected || results.failed) {
    throw Object.assign(new Error(`replay of ${plan.runId} incomplete: ${JSON.stringify(results)}`), { code: 'replay_incomplete' });
  }
  return { db, getDb, ingestion, results };
}
