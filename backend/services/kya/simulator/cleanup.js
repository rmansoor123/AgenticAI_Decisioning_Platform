// backend/services/kya/simulator/cleanup.js — --cleanup <runId> (plan K1 R9, ruling 21): deletes a run's rows from the seven
// K1 tables exhaustively (queryAllWhere). Everything is read and checked before the first delete: only a full simulator run
// id is accepted (never a prefix or an empty value), the kept runs need `includeKept`, a row of
// another run in the answer stops it (foreign_row), a non-simulated row carrying the
// run id stops it (not_simulated), and so does a row whose id does not lead back to a row of this run (row_id_mismatch). A
// row that survives its delete stops it loudly (cleanup_stuck). Only kya_* rows of this run are touched: kept Payments / ATO
// runs, other KYA runs and rows without a run survive by construction. Not deleted (documented): audit entries (append-only
// by design), Redis nonce and rate keys (TTL <= 70 s / 20 s, the application counter 2 h, keyed hashes only), Kafka events (retention).
import { queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { KYA_TABLES } from '../tables.js';
import { SIM_RUN_ID_RE, SIM_RUN_PREFIX } from '../constants.js';
import { withTimeout } from '../timeouts.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';
import { KEPT_SEEDS } from './seed-rules.js';

/** A whole run is read at once: longer than a request may wait. */
export const RUN_READ_TIMEOUT_MS = 60000;
const ID_FIELD = { kya_operators: 'operatorId', kya_agents: 'agentId', kya_keys: 'keyId', kya_principal_credentials: 'credentialId', kya_mandates: 'mandateId', kya_requests: 'requestId', [GROUND_TRUTH_TABLE]: 'labelId' };
export const RUN_TABLES = Object.freeze(Object.keys(KYA_TABLES).map(t => Object.freeze([t, KYA_TABLES[t], ID_FIELD[t]])));
const fault = (code, message = code) => Object.assign(new Error(message), { code });
const assertRun = (runId) => { if (typeof runId !== 'string' || !SIM_RUN_ID_RE.test(runId)) throw fault('run_id_invalid'); };
export const isKeptRun = (runId) => KEPT_SEEDS.some(seed => runId.startsWith(`${SIM_RUN_PREFIX}${seed}_`));
const read = (promise) => withTimeout(promise, RUN_READ_TIMEOUT_MS, 'kya_store_timeout');

/** Every row the database gives for the run. One that is not of the run is not dropped but stops the caller: then the query
 *  does not do what it says, and nothing may be deleted on its word. */
async function readRun(getDb, runId) {
  const rows = {};
  for (const [table] of RUN_TABLES) {
    rows[table] = await read(queryAllWhere(getDb(), table, "data->>'runId' = ?", [runId], () => true));
    if (rows[table].some(r => r.runId !== runId)) throw fault('foreign_row', `the ${table} rows read for run ${runId} include another run's`);
  }
  return rows;
}
export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  return Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.length]));
}
export async function cleanupRun({ getDb, runId, includeKept = false }) {
  assertRun(runId);
  if (isKeptRun(runId) && includeKept !== true) throw fault('run_kept');
  const rows = await readRun(getDb, runId);
  const real = Object.values(rows).flat().filter(r => r.simulated !== true).length;
  if (real) throw fault('not_simulated', `${real} non-simulated row(s) carry run ${runId}; nothing was deleted`);
  for (const [table, pk, idField] of RUN_TABLES) {
    for (const r of rows[table]) {
      const id = r[idField];
      const target = typeof id === 'string' && id !== '' ? rowData(await read(getDb().getById(table, pk, id))) : null;
      if (target?.runId !== runId || target.simulated !== true) throw fault('row_id_mismatch', `a ${table} row of run ${runId} does not name itself; nothing was deleted`);
    }
  }
  const deleted = {};
  // the request log and the labels first, the registry last (operators are the parents)
  for (const [table, pk, idField] of [...RUN_TABLES].reverse()) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const [table, left] of Object.entries(await countRunRows({ getDb, runId }))) {
    if (left) throw fault('cleanup_stuck', `cleanup stuck: ${left} ${table} row(s) survived their delete`);
  }
  return deleted;
}
