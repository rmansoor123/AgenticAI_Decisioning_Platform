// backend/services/payments/simulator/cleanup.js — --cleanup <runId> (R4): deletes a run's rows from every payments table (P1 tables, `pay_actions`, `pay_holds`, `pay_disputes`, `pay_dispute_evidence`, `pay_losses`),
// its ground truth and its payments risk_events, exhaustively (queryAllByRun never truncates). A non-simulated row carrying
// the run tag stops the cleanup before anything is deleted (not_simulated); a row that survives its delete stops it loudly
// (cleanup_stuck). risk_events of other domains are never touched. Run it after ingestion went idle (a late event of the
// run would otherwise re-create rows; re-run the cleanup).
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, RISK_EVENT_DOMAIN } from '../constants.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, isMissingPreventionTable, isMissingDisputeTable } from '../tables.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

export const RUN_TABLES = Object.freeze([
  ['pay_checkouts', PAYMENTS_TABLES.pay_checkouts, 'checkoutId'],
  ['pay_scores', PAYMENTS_TABLES.pay_scores, 'checkoutId'],
  ['pay_cards', PAYMENTS_TABLES.pay_cards, 'cardToken'],
  [GROUND_TRUTH_TABLE, PAYMENTS_TABLES[GROUND_TRUTH_TABLE], 'labelId'],
  ['risk_events', 'event_id', 'eventId'],
  ['pay_actions', PREVENTION_TABLES.pay_actions, 'actionId'],
  ['pay_holds', PREVENTION_TABLES.pay_holds, 'holdId'],
  ['pay_disputes', DISPUTE_TABLES.pay_disputes, 'disputeId'],
  ['pay_dispute_evidence', DISPUTE_TABLES.pay_dispute_evidence, 'evidenceId'],
  ['pay_losses', DISPUTE_TABLES.pay_losses, 'lossId']
].map(r => Object.freeze(r)));

function assertRun(runId) { if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId'); }
// Migrations 027 / 028 may be absent (prevention / disputes OFF): their tables then hold no rows of any run. Any other read
// error propagates.
const OPTIONAL_TABLES = new Map([
  ...Object.keys(PREVENTION_TABLES).map(t => [t, isMissingPreventionTable]),
  ...Object.keys(DISPUTE_TABLES).map(t => [t, isMissingDisputeTable])
]);
async function runRows(getDb, table, runId) {
  try {
    return (await queryAllByRun(getDb(), table, runId)).filter(r => table !== 'risk_events' || r.domain === RISK_EVENT_DOMAIN);
  } catch (err) {
    if (OPTIONAL_TABLES.get(table)?.(err)) return [];
    throw err;
  }
}

export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const out = {};
  for (const [table] of RUN_TABLES) out[table] = (await runRows(getDb, table, runId)).length;
  return out;
}

export async function cleanupRun({ getDb, runId }) {
  assertRun(runId);
  const rows = {};
  for (const [table] of RUN_TABLES) rows[table] = await runRows(getDb, table, runId);
  const real = Object.values(rows).flat().filter(r => r.simulated !== true).length;
  if (real) throw Object.assign(new Error(`${real} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'not_simulated' });
  const deleted = {};
  for (const [table, pk, idField] of RUN_TABLES) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const [table] of RUN_TABLES) {
    const left = (await runRows(getDb, table, runId)).length;
    if (left) throw Object.assign(new Error(`cleanup stuck: ${left} ${table} row(s) survived their delete`), { code: 'cleanup_stuck' });
  }
  return deleted;
}
