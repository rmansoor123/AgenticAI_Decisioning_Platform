// backend/services/payments/simulator/cleanup.js — --cleanup <runId> (R4): deletes a run's rows from every payments table (P1 tables, `pay_actions`, `pay_holds`, `pay_disputes`, `pay_dispute_evidence`, `pay_losses`),
// its ground truth, its payments risk_events, its dispute cases (`cases` rows of type payments_dispute) and its `pay_campaigns` rows (plan P4 ruling 23: spanning semantics — a campaign that only cleaned runs touched is deleted, one spanning a kept run or with live members is detached, never deleted; a missing 029 table holds none), the run's Neo4j nodes through an optional `graph.deleteRun` (after Postgres, failure isolated, code only) and its `financial_ledger` rows (found by the posting keys its disputes and
// losses recorded: ledger rows carry no run id), exhaustively (queryAllByRun never truncates). A non-simulated row carrying
// the run tag stops the cleanup before anything is deleted (not_simulated); a row that survives its delete stops it loudly
// (cleanup_stuck); a ledger row of a run's posting key that is not a simulated payments row (metadata.source 'payments' and
// metadata.simulated true) also stops it (not_simulated). risk_events of other domains are never touched. Run it after ingestion went idle (a late event of the
// run would otherwise re-create rows; re-run the cleanup).
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, RISK_EVENT_DOMAIN, DISPUTE_CASE_TYPE, errorCode } from '../constants.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, isMissingPreventionTable, isMissingDisputeTable, isMissingIntelligenceTable } from '../tables.js';
import { CampaignStore } from '../campaigns/store.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';
import { ledgerRowsOf } from '../disputes/ledger-adapter.js';
import { postingKeyFor } from '../disputes/ids.js';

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

/** Ledger rows of a run (plan P3 ruling 2): the ledger rows carry no run id, so they are found by the posting keys the
 *  run's disputes and losses recorded. A missing 028 table holds none. */
function postingKeysOf(rows) {
  const keys = new Set();
  for (const d of rows.pay_disputes || []) for (const p of Object.values(d.postings || {})) if (typeof p?.postingKey === 'string') keys.add(p.postingKey);
  for (const l of rows.pay_losses || []) {
    if (typeof l.posting?.postingKey === 'string') keys.add(l.posting.postingKey);
    // Final review M1: an analyst write-off / refund's key is a pure function of (kind, checkout), so a row whose write-ahead
    // intent lacks it (a crash between the ledger write and the row update, written before the intent carried it) still
    // leads to its ledger rows.
    if ((l.source === 'write_off' || l.source === 'refund') && typeof l.checkoutId === 'string' && l.checkoutId) keys.add(postingKeyFor(l.source, l.checkoutId));
  }
  return [...keys].sort();
}
async function ledgerRows(getDb, keys) {
  const out = [];
  try {
    for (const k of keys) out.push(...(await ledgerRowsOf(getDb(), k)));
  } catch (err) {
    if (isMissingDisputeTable(err)) return [];
    throw err;
  }
  return out;
}
/** A run's dispute cases (plan P3 ruling 12): `cases` rows of type payments_dispute carrying the run id (idx_cases_run);
 *  other case types of the run (none today) are never touched. */
async function disputeCases(getDb, runId) {
  return (await queryAllByRun(getDb(), 'cases', runId)).filter(c => c.type === DISPUTE_CASE_TYPE);
}
/** A run's campaigns (plan P4 ruling 23): every pay_campaigns row whose runIds contain the run; a missing 029 table holds none. */
async function runCampaigns(getDb, runId) {
  try { return await new CampaignStore({ getDb }).listSpanningRun(runId); } catch (err) { if (isMissingIntelligenceTable(err)) return []; throw err; }
}
const isSimulatedPaymentsEntry = (r) => r.metadata?.source === 'payments' && r.metadata?.simulated === true;

async function readRun(getDb, runId) {
  const rows = {};
  for (const [table] of RUN_TABLES) rows[table] = await runRows(getDb, table, runId);
  rows.cases = await disputeCases(getDb, runId);
  rows.pay_campaigns = await runCampaigns(getDb, runId);
  return rows;
}

export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  const out = {};
  for (const [table] of RUN_TABLES) out[table] = rows[table].length;
  out.cases = rows.cases.length;
  out.pay_campaigns = rows.pay_campaigns.length;
  out.financial_ledger = (await ledgerRows(getDb, postingKeysOf(rows))).length;
  return out;
}

export async function cleanupRun({ getDb, runId, graph = null }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  const keys = postingKeysOf(rows);
  const ledger = await ledgerRows(getDb, keys);
  const real = Object.entries(rows).filter(([t]) => t !== 'pay_campaigns').flatMap(([, v]) => v).filter(r => r.simulated !== true).length + ledger.filter(r => !isSimulatedPaymentsEntry(r)).length;
  if (real) throw Object.assign(new Error(`${real} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'not_simulated' });
  const deleted = {};
  // The ledger rows first: their posting keys live on the dispute / loss rows, so a crash after those were deleted
  // would leave ledger rows no later cleanup could find.
  for (const r of ledger) await getDb().delete('financial_ledger', 'entry_id', r.entryId);
  deleted.financial_ledger = ledger.length;
  for (const [table, pk, idField] of RUN_TABLES) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const c of rows.cases) await getDb().delete('cases', 'case_id', c.caseId);
  deleted.cases = rows.cases.length;
  // Plan P4 ruling 23: a campaign only this run (and other cleaned runs) touched is deleted; one spanning a kept run or with
  // live members is detached (the run's members, checkouts and tag removed), never deleted.
  const store = new CampaignStore({ getDb });
  for (const c of rows.pay_campaigns) {
    const rest = store.detachRun(c, runId);
    if (rest.runIds.length === 0 && c.simulated === true && rest.members.length === 0) await store.delete(c.campaignId);
    else await store.upsert({ ...rest, updatedAt: new Date().toISOString() });
  }
  deleted.pay_campaigns = rows.pay_campaigns.length;
  for (const [table] of RUN_TABLES) {
    const left = (await runRows(getDb, table, runId)).length;
    if (left) throw Object.assign(new Error(`cleanup stuck: ${left} ${table} row(s) survived their delete`), { code: 'cleanup_stuck' });
  }
  const casesLeft = (await disputeCases(getDb, runId)).length;
  if (casesLeft) throw Object.assign(new Error(`cleanup stuck: ${casesLeft} cases row(s) survived their delete`), { code: 'cleanup_stuck' });
  const ledgerLeft = (await ledgerRows(getDb, keys)).length;
  if (ledgerLeft) throw Object.assign(new Error(`cleanup stuck: ${ledgerLeft} financial_ledger row(s) survived their delete`), { code: 'cleanup_stuck' });
  const campaignsLeft = (await runCampaigns(getDb, runId)).length;
  if (campaignsLeft) throw Object.assign(new Error(`cleanup stuck: ${campaignsLeft} pay_campaigns row(s) still carry the run`), { code: 'cleanup_stuck' });
  // Plan P4 ruling 23: the run's Neo4j nodes, after Postgres (failure isolated, code only; never the message).
  if (graph && typeof graph.deleteRun === 'function') {
    try { deleted.neo4j = { deleted: await graph.deleteRun(runId) }; } catch (err) { deleted.neo4j = { error: errorCode(err) }; }
  }
  return deleted;
}
