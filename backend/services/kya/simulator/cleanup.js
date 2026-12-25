// backend/services/kya/simulator/cleanup.js — --cleanup <runId> (plan K1 R9, ruling 21): deletes a run's rows from the seven
// K1 tables, the three K2 and three K3 tables (without migration 031 / 032 they hold nothing; a farm that also names another
// run stops it) and risk_events (domain `kya` only) exhaustively (queryAllWhere). Everything is read and checked before the first delete: only a full simulator run
// id is accepted (never a prefix or an empty value), the kept runs need `includeKept`, a row of
// another run in the answer stops it (foreign_row), a non-simulated row carrying the
// run id stops it (not_simulated), and so does a row whose id does not lead back to a row of this run (row_id_mismatch). A
// row that survives its delete stops it loudly (cleanup_stuck). Only KYA's own rows of this run are touched: the rows
// Payments made from the run's checkouts are counted (countPaymentsRows) and left to its own cleanup; kept Payments / ATO runs, other KYA runs and rows without a run survive by construction. The run's nodes in Neo4j go last (GRAPH_BACKEND=neo4j; plan K3 Task 5); if that fails
// the rows are gone and graph_nodes_left says what is not: the same cleanup again finishes it. The farm index of a running gateway is in its
// memory and drops the run's farms with its next tick (5 minutes); a tick that was already under way can write a farm or nodes of the run
// again, then clean up again. Not deleted (documented): audit entries (append-only
// by design), Redis nonce and rate keys (TTL <= 70 s / 20 s, the application counter 2 h, keyed hashes only) and the run's behaviour counters (`runKeysPattern`; TTL at most their window and an hour after the last checkout), Kafka events (retention).
import { queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { KYA_TABLES, KYA_K2_TABLES, isMissingKyaK2Table } from '../tables.js';
import { SIM_RUN_ID_RE, SIM_RUN_PREFIX, RISK_EVENT_DOMAIN, safeErrorCode } from '../constants.js';
import { withTimeout } from '../timeouts.js';
import { ID_FIELD as STORE_ID_FIELD } from '../stores.js';
import { KYA_K3_TABLES, isMissingK3Table } from '../k3-tables.js';
import { K3_ID_FIELD } from '../behaviour/stores.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';
import { KEPT_SEEDS } from './seed-rules.js';

/** A whole run is read at once: longer than a request may wait. */
export const RUN_READ_TIMEOUT_MS = 60000;
const ID_FIELD = { ...STORE_ID_FIELD, ...K3_ID_FIELD, [GROUND_TRUTH_TABLE]: 'labelId' };
export const RUN_TABLES = Object.freeze(Object.keys(KYA_TABLES).map(t => Object.freeze([t, KYA_TABLES[t], ID_FIELD[t]])));
/** What a K2 run adds. */
export const K2_RUN_TABLES = Object.freeze([...Object.keys(KYA_K2_TABLES).map(t => Object.freeze([t, KYA_K2_TABLES[t], ID_FIELD[t]])), Object.freeze(['risk_events', 'event_id', 'eventId'])]);
/** What K3 adds. */
export const K3_RUN_TABLES = Object.freeze(Object.keys(KYA_K3_TABLES).map(t => Object.freeze([t, KYA_K3_TABLES[t], ID_FIELD[t]])));
const ALL_TABLES = Object.freeze([...RUN_TABLES, ...K2_RUN_TABLES, ...K3_RUN_TABLES]);
/** A farm names its run in `runIds` as well as in `runId`, and belongs to that one run only (ruling S8). */
const FARM_TABLE = 'kya_campaigns';
const FARM_SOURCE_TABLE = 'kya_behaviour';
const runIdsOf = (r) => (Array.isArray(r?.runIds) ? r.runIds : []);
const namesAnotherRun = (r, runId) => runIdsOf(r).some(x => x !== runId) || (r.runId !== null && r.runId !== undefined && r.runId !== runId);
const isOfRun = (table, r, runId) => (table === FARM_TABLE
  ? Boolean(r) && (r.runId === runId || runIdsOf(r).includes(runId)) && !namesAnotherRun(r, runId)
  : r?.runId === runId);
/** Where Payments keeps rows with the run's id (names only: KYA does not import Payments). Its ground truth holds none of an
 *  agent run. */
const PAYMENTS_RUN_TABLES = Object.freeze(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
const fault = (code, message = code) => Object.assign(new Error(message), { code });
const assertRun = (runId) => { if (typeof runId !== 'string' || !SIM_RUN_ID_RE.test(runId)) throw fault('run_id_invalid'); };
export const isKeptRun = (runId) => KEPT_SEEDS.some(seed => runId.startsWith(`${SIM_RUN_PREFIX}${seed}_`));
const read = (promise) => withTimeout(promise, RUN_READ_TIMEOUT_MS, 'kya_store_timeout');

/** Every row the database gives for the run. One that is not of the run is not dropped but stops the caller: then the query
 *  does not do what it says, and nothing may be deleted on its word. */
async function readRun(getDb, runId) {
  const rows = {};
  for (const [table] of ALL_TABLES) {
    try { rows[table] = await (table === FARM_TABLE ? farmRows(getDb, runId) : tableRows(getDb, table, runId)); } catch (err) {
      if (!(Object.hasOwn(KYA_K3_TABLES, table) ? isMissingK3Table(err) : isMissingKyaK2Table(err))) throw err;
      rows[table] = [];
    }
  }
  rows.risk_events = rows.risk_events.filter(r => r.domain === RISK_EVENT_DOMAIN);   // other domains tag their events with runs too
  return rows;
}
async function tableRows(getDb, table, runId) {
  const rows = await read(queryAllWhere(getDb(), table, "data->>'runId' = ?", [runId], () => true));
  if (rows.some(r => r.runId !== runId)) throw fault('foreign_row', `the ${table} rows read for run ${runId} include another run's`);
  return rows;
}
/** The farms that list the run, and any tagged with it. One that also names another run stops the caller. */
async function farmRows(getDb, runId) {
  const listed = await read(queryAllWhere(getDb(), FARM_TABLE, "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], () => true));
  if (listed.some(r => !runIdsOf(r).includes(runId))) throw fault('foreign_row', `the ${FARM_TABLE} rows read for run ${runId} include another run's`);
  const tagged = await tableRows(getDb, FARM_TABLE, runId);
  const farms = [...new Map([...listed, ...tagged].map(r => [r.campaignId, r])).values()];
  if (farms.some(r => namesAnotherRun(r, runId))) throw fault('foreign_row', `a farm of run ${runId} also names another run; nothing was deleted`);
  return farms;
}
/** How many rows of the run Payments holds, per table; tables without any are left out, so {} means none. */
export async function countPaymentsRows({ getDb, runId }) {
  assertRun(runId);
  const counts = {};
  for (const table of [...PAYMENTS_RUN_TABLES, 'risk_events']) {
    let rows;
    try { rows = await tableRows(getDb, table, runId); } catch (err) {
      if (err?.code !== '42P01' || !String(err.message).includes(table)) throw err;   // the migrations of Payments are optional
      continue;
    }
    const n = table === 'risk_events' ? rows.filter(r => r.domain === 'payments').length : rows.length;
    if (n) counts[table] = n;
  }
  return counts;
}
export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  return Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.length]));
}
/** KYA's graph as the gateway writes it, or null where Neo4j is not the graph backend. */
async function configuredGraph() {
  if (process.env.GRAPH_BACKEND !== 'neo4j') return null;
  const [{ Neo4jKyaGraph }, { getNeo4jDriver }] = await Promise.all([import('../farms/graph.js'), import('../../../graph/neo4j-client.js')]);
  return new Neo4jKyaGraph({ getDriver: getNeo4jDriver });
}
/** `graph`: { deleteRun }, or null for none; by default the configured one. -> rows deleted per table, and `graph_nodes` with a graph. */
export async function cleanupRun({ getDb, runId, includeKept = false, graph = undefined }) {
  assertRun(runId);
  if (isKeptRun(runId) && includeKept !== true) throw fault('run_kept');
  const rows = await readRun(getDb, runId);
  const real = Object.values(rows).flat().filter(r => r.simulated !== true).length;
  if (real) throw fault('not_simulated', `${real} non-simulated row(s) carry run ${runId}; nothing was deleted`);
  for (const [table, pk, idField] of ALL_TABLES) {
    for (const r of rows[table]) {
      const id = r[idField];
      const target = typeof id === 'string' && id !== '' ? rowData(await read(getDb().getById(table, pk, id))) : null;
      if (!isOfRun(table, target, runId) || target.simulated !== true) throw fault('row_id_mismatch', `a ${table} row of run ${runId} does not name itself; nothing was deleted`);
    }
  }
  const deleted = {};
  // the rows farms are found from before the farms; what refers to a request, then the request log and the labels, the registry last (operators are the parents)
  const order = [...ALL_TABLES].reverse();
  for (const [table, pk, idField] of [...order.filter(([t]) => t === FARM_SOURCE_TABLE), ...order.filter(([t]) => t !== FARM_SOURCE_TABLE)]) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const [table, left] of Object.entries(await countRunRows({ getDb, runId }))) {
    if (left) throw fault('cleanup_stuck', `cleanup stuck: ${left} ${table} row(s) survived their delete`);
  }
  try {
    const nodes = graph === undefined ? await configuredGraph() : graph;
    if (nodes) deleted.graph_nodes = await nodes.deleteRun(runId);
  } catch (err) { throw fault('graph_nodes_left', `the rows of run ${runId} are deleted, its Neo4j nodes are not (${safeErrorCode(err)}): run the cleanup again when Neo4j answers`); }
  return deleted;
}
