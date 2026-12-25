// backend/services/kya/simulator/cleanup.js — --cleanup <runId> (plan K1 R9, ruling 21): deletes a run's rows from the seven
// K1 tables, the three K2 and three K3 tables and the K4 one (without migration 031 / 032 / 033 they hold nothing; a farm that also names another
// run stops it), the reserve postings of the run's operators in financial_ledger (found by the keyed hash of the operator's id, so
// `hasher` must be KYA's; any other row under that hash stops it: foreign_row, and so does a posting of the run, or of its cases, that is not found that way: reserve_key_mismatch) and risk_events (domain `kya` only) exhaustively (queryAllWhere). Everything is read and checked before the first delete: only a full simulator run
// id is accepted (never a prefix or an empty value), the kept runs need `includeKept`, a row of
// another run in the answer stops it (foreign_row), a non-simulated row carrying the
// run id stops it (not_simulated), and so does a row whose id does not lead back to a row of this run (row_id_mismatch). A
// row that survives its delete stops it loudly (cleanup_stuck). Only KYA's own rows of this run are touched: the rows
// Payments made from the run's checkouts are counted (countPaymentsRows) and left to its own cleanup, which goes second: a running gateway can
// write a liability case again while the run's requests are still there (cleanup_stuck: the same cleanup again), and none after that; kept Payments / ATO runs, other KYA runs and rows without a run survive by construction. The run's nodes in Neo4j go last (GRAPH_BACKEND=neo4j; plan K3 Task 5); if that fails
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
import { KYA_K4_TABLES, isMissingKyaK4Table } from '../k4-tables.js';
import { LEDGER_SOURCE, POSTING_KINDS, postingKeyFor } from '../liability/reserve-ledger.js';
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
/** What K4 adds. Its postings are not here: they are found by their operators (reserveRows). */
export const K4_RUN_TABLES = Object.freeze(Object.keys(KYA_K4_TABLES).map(t => Object.freeze([t, KYA_K4_TABLES[t], ID_FIELD[t]])));
const ALL_TABLES = Object.freeze([...RUN_TABLES, ...K2_RUN_TABLES, ...K3_RUN_TABLES, ...K4_RUN_TABLES]);
const LEDGER_TABLE = 'financial_ledger';
const OPERATOR_TABLE = 'kya_operators';
const LIABILITY_TABLE = 'kya_liability';
/** The migration whose table is missing: then it holds nothing. */
const isMissing = (table, err) => (Object.hasOwn(KYA_K4_TABLES, table) ? isMissingKyaK4Table : Object.hasOwn(KYA_K3_TABLES, table) ? isMissingK3Table : isMissingKyaK2Table)(err);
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
      if (!isMissing(table, err)) throw err;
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
/** The postings on the reserves of these operators. Every row under an operator's hash must be a simulated one of KYA's own types;
 *  anything else is somebody else's money and stops the caller. Without a hasher they cannot be found: refused as soon as there is
 *  any reserve posting at all, so that none is ever left behind in silence. */
async function reserveRows(getDb, runId, { [OPERATOR_TABLE]: operators, [LIABILITY_TABLE]: cases }, hasher) {
  try {
    if (!hasher) {
      if ((await read(getDb().query(LEDGER_TABLE, "data->>'accountType' = ?", ['OPERATOR_RESERVE'], 1))).length) throw fault('hasher_missing', 'the ledger holds reserve postings, and without the hash key those of the run cannot be told from others; nothing was deleted');
      return [];
    }
    const rows = [];
    for (const { operatorId } of operators) {
      const subject = hasher.hash('reserve', operatorId);
      rows.push(...await read(queryAllWhere(getDb(), LEDGER_TABLE, "data->>'sellerId' = ?", [subject], () => true)).then(found => found.map(r => ({ ...r, ownSubject: r.sellerId === subject }))));
    }
    const types = Object.values(POSTING_KINDS);
    const foreign = rows.filter(r => !r.ownSubject || r.metadata?.source !== LEDGER_SOURCE || r.metadata.simulated !== true || !types.includes(r.transactionType) || typeof r.entryId !== 'string').length;
    if (foreign) throw fault('foreign_row', `${foreign} row(s) on the reserves of the run's operators are not simulated postings of KYA; nothing was deleted`);
    await assertSameKey(getDb, runId, cases, hasher, rows);
    return rows;
  } catch (err) {
    if (err?.code === '42P01' && String(err.message).includes(LEDGER_TABLE)) return [];
    throw err;
  }
}
/** With another hash key, or when their operator is gone already, postings are not found and would be left behind in silence. Every posting that
 *  names the run must be among `rows`, and so must those that the cases name (older postings carry no run). */
async function assertSameKey(getDb, runId, cases, hasher, rows) {
  const found = new Set(rows.map(r => r.entryId));
  let lost = rows.filter(r => r.metadata.keyId && r.metadata.keyId !== hasher.keyId).length;
  lost += (await read(queryAllWhere(getDb(), LEDGER_TABLE, "data->'metadata'->>'runId' = ?", [runId], r => r.metadata?.source === LEDGER_SOURCE && r.metadata.runId === runId))).filter(r => !found.has(r.entryId)).length;
  for (const { liabilityId, recovery } of cases) {
    for (let seq = 1; seq <= (recovery?.seq ?? 0); seq++) for (const kind of ['recovery', 'reversal']) for (const side of ['D', 'C']) {
      const id = `LED-${postingKeyFor(kind, liabilityId, String(seq))}-${side}`;
      if (!found.has(id) && await read(getDb().getById(LEDGER_TABLE, 'entry_id', id))) lost++;
    }
  }
  if (lost) throw fault('reserve_key_mismatch', `${lost} reserve posting(s) of the run are not on the reserves of its operators as this KYA_HASH_KEY names them (another key, or the operator is gone already); nothing was deleted`);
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
/** Per table; with KYA's `hasher` also the reserve postings of the run's operators (financial_ledger). */
export async function countRunRows({ getDb, runId, hasher = null }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  if (hasher) rows[LEDGER_TABLE] = await reserveRows(getDb, runId, rows, hasher);
  return Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.length]));
}
/** KYA's graph as the gateway writes it, or null where Neo4j is not the graph backend. */
async function configuredGraph() {
  if (process.env.GRAPH_BACKEND !== 'neo4j') return null;
  const [{ Neo4jKyaGraph }, { getNeo4jDriver }] = await Promise.all([import('../farms/graph.js'), import('../../../graph/neo4j-client.js')]);
  return new Neo4jKyaGraph({ getDriver: getNeo4jDriver });
}
/** `hasher`: KYA's keyed hasher, which finds the run's reserve postings. `graph`: { deleteRun }, or null for none; by default the configured one.
 *  -> rows deleted per table, `financial_ledger` when there were postings, and `graph_nodes` with a graph. */
export async function cleanupRun({ getDb, runId, hasher = null, includeKept = false, graph = undefined }) {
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
  const postings = await reserveRows(getDb, runId, rows, hasher);
  const deleted = {};
  // the operators name the postings, so these go before anything else: a cleanup that stops half way finds them again
  for (const r of postings) await getDb().delete(LEDGER_TABLE, 'entry_id', r.entryId);
  if (postings.length) {
    deleted[LEDGER_TABLE] = postings.length;
    const left = await reserveRows(getDb, runId, rows, hasher);
    if (left.length) throw fault('cleanup_stuck', `cleanup stuck: ${left.length} ${LEDGER_TABLE} row(s) survived their delete`);
  }
  // the liability cases, then the rows farms are found from before the farms; what refers to a request, then the request log and the labels, the registry last (operators are the parents)
  const order = [...ALL_TABLES].reverse();
  const first = [LIABILITY_TABLE, FARM_SOURCE_TABLE];
  for (const [table, pk, idField] of [...order.filter(([t]) => first.includes(t)), ...order.filter(([t]) => !first.includes(t))]) {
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
