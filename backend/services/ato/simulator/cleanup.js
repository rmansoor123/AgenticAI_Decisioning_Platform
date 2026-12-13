// backend/services/ato/simulator/cleanup.js
/** --cleanup <runId> (R2): deletes a run's rows from every identity, prevention and ATO-3 table (notifications; simulated rows of safety_labels, risk_events, cases) and from ground truth, exhaustively (the shared
 *  queryAllByRun / queryAllWhere helpers never truncate). Shared ip_reputation rows lose the run id and are deleted only
 *  when no run references them. The journal is append-only: only simulated rows may be deleted (the migration 022
 *  trigger enforces it too), and a non-simulated row tagged with the run stops the cleanup before anything is deleted.
 *  Anything that survives its delete stops the cleanup loudly (code cleanup_stuck).
 *  With a mailbox (Mailpit client) the run's messages are deleted last ({ deleted, error } under `mailpit`).
 *  seller_identities goes first: ingestion rejects events of an unknown identity before writing, so in-flight events of
 *  the run stop adding rows; the final per-table re-read catches any that slipped in (re-run the cleanup). */
import { queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, errorCode } from '../constants.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES, SHARED_RUN_TABLES, isMissingAtoTable } from '../tables.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

const JOURNAL = 'account_change_journal';
const PK = Object.freeze({ ...ATO_TABLES, ...PREVENTION_TABLES, ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES });
// Tables a missing migration leaves out (023, 024): they hold no rows of any run.
const OPTIONAL = new Set([...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES)]);
const SHARED = Object.freeze(Object.keys(SHARED_RUN_TABLES));
// [table, primary-key column (from the one table map in tables.js), id field]. seller_identities first (in-flight
// events of the run are then rejected before they write); prevention rows after the events; ATO-3 rows last (labels
// and risk events reference cases, so cases go last).
export const RUN_TABLES = Object.freeze([
  ['seller_identities', 'sellerId'],
  ['auth_events', 'eventId'],
  ['auth_sessions', 'sessionId'],
  ['auth_devices', 'deviceId'],
  [JOURNAL, 'entryId'],
  [GROUND_TRUTH_TABLE, 'labelId'],
  ['ato_actions', 'actionId'],
  ['kill_chain_states', 'chainId'],
  ['step_up_challenges', 'challengeId'],
  ['ato_payout_holds', 'holdId'],
  ['seller_notifications', 'notificationId'],
  ['safety_labels', 'labelId'],
  ['risk_events', 'eventId'],
  ['cases', 'caseId']
].map(([table, idField]) => Object.freeze([table, PK[table], idField])));
const COUNT_ORDER = Object.freeze(['auth_events', 'auth_sessions', 'auth_devices', JOURNAL, 'seller_identities', GROUND_TRUTH_TABLE, 'ato_actions', 'kill_chain_states', 'step_up_challenges', 'ato_payout_holds', 'seller_notifications', 'safety_labels', 'risk_events', 'cases']);

function assertRun(runId) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
}
// A table of a migration not yet applied (023, 024) holds no rows of any run; anything else is rethrown.
async function runRows(getDb, table, runId) {
  try {
    return await queryAllByRun(getDb(), table, runId);
  } catch (err) {
    if (OPTIONAL.has(table) && isMissingAtoTable(err)) return [];
    throw err;
  }
}
const sharedIpRows = (getDb, runId) => queryAllWhere(getDb(), 'ip_reputation', "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])],
  (d) => Array.isArray(d.runIds) && d.runIds.includes(runId));
const stuck = (table, n) => Object.assign(new Error(`cleanup stuck: ${n} ${table} row(s) survived their delete`), { code: 'cleanup_stuck' });

export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const out = {};
  for (const table of COUNT_ORDER) out[table] = (await runRows(getDb, table, runId)).length;
  out.ip_reputation = (await sharedIpRows(getDb, runId)).length;
  return out;
}

export async function cleanupRun({ getDb, runId, mailbox = null }) {
  assertRun(runId);
  const real = (await runRows(getDb, JOURNAL, runId)).filter(r => r.simulated !== true);
  if (real.length) {
    throw Object.assign(new Error(`${JOURNAL} is append-only: ${real.length} non-simulated entry(ies) carry run ${runId}; nothing was deleted`), { code: 'journal_not_simulated' });
  }
  // Ruling 17: the shared platform tables are cleaned only of SIMULATED rows of the run; a real row carrying the run tag
  // stops the cleanup before anything is deleted (like the journal guard above).
  for (const table of SHARED) {
    const realShared = (await runRows(getDb, table, runId)).filter(r => r.simulated !== true);
    if (realShared.length) {
      throw Object.assign(new Error(`${table}: ${realShared.length} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'shared_row_not_simulated' });
    }
  }
  const recipients = mailbox ? [...new Set((await runRows(getDb, 'seller_notifications', runId)).map(r => r.recipient).filter(Boolean))] : [];
  const result = {};
  for (const [table, pk, field] of RUN_TABLES) {
    const rows = await runRows(getDb, table, runId);
    for (const r of rows) await getDb().delete(table, pk, r[field]);
    const left = await runRows(getDb, table, runId);
    if (left.length) throw stuck(table, left.length);
    result[table] = rows.length;
  }
  let deleted = 0;
  let detached = 0;
  for (const r of await sharedIpRows(getDb, runId)) {
    const rest = r.runIds.filter(x => x !== runId);
    if (rest.length === 0) { await getDb().delete('ip_reputation', 'ip', r.ip); deleted++; }
    else { await getDb().insert('ip_reputation', 'ip', r.ip, { ...r, runIds: rest, runId: rest.includes(r.runId) ? r.runId : rest[0] }); detached++; }
  }
  const left = await sharedIpRows(getDb, runId);
  if (left.length) throw stuck('ip_reputation', left.length);
  result.ip_reputation = { deleted, detached };
  const out = Object.fromEntries([...COUNT_ORDER, 'ip_reputation'].map(k => [k, result[k]]));
  if (mailbox) {
    try {
      const r = await mailbox.deleteRun(runId, { recipients });
      out.mailpit = r && typeof r === 'object' ? { deleted: Number.isInteger(r.deleted) ? r.deleted : 0, error: r.error == null ? null : String(r.error).slice(0, 64) } : { deleted: 0, error: 'mailpit_bad_result' };
    } catch (err) { out.mailpit = { deleted: 0, error: errorCode(err) }; }
  }
  return out;
}
