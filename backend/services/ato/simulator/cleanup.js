// backend/services/ato/simulator/cleanup.js
/** --cleanup <runId> (R2): deletes a run's rows from every identity, prevention and ATO-3 table (notifications; simulated rows of safety_labels, risk_events, cases) and from ground truth, exhaustively (the shared
 *  queryAllByRun / queryAllWhere helpers never truncate). Shared ip_reputation rows lose the run id and are deleted only
 *  when no run references them. The journal is append-only: only simulated rows may be deleted (the migration 022
 *  trigger enforces it too), and a non-simulated row tagged with the run stops the cleanup before anything is deleted.
 *  Anything that survives its delete stops the cleanup loudly (code cleanup_stuck).
 *  With a mailbox (Mailpit client) the run's messages are deleted last ({ deleted, error } under `mailpit`).
 *  With a graph (Neo4j campaign graph) the run's account nodes and orphaned infrastructure nodes are deleted
 *  (`neo4j: { deleted, error }`, failure-isolated: a down Neo4j is reported by code, the row cleanup stands). Run it while
 *  the gateway's graph job is idle, or re-run it: a tick racing the cleanup can re-MERGE the run's nodes (F-m7).
 *  Result: `ato_campaigns` counts campaigns DELETED; `ato_campaigns_detached` (present only when > 0) counts spanning
 *  campaigns that lost this run but survive for other runs.
 *  seller_identities goes first: ingestion rejects events of an unknown identity before writing, so in-flight events of
 *  the run stop adding rows; the final per-table re-read catches any that slipped in (re-run the cleanup). */
import { queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, errorCode } from '../constants.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES, SHARED_RUN_TABLES, CAMPAIGN_TABLES, isMissingAtoTable } from '../tables.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';
import { CampaignStore, campaignRunIds } from '../campaigns/store.js';

const JOURNAL = 'account_change_journal';
const PK = Object.freeze({ ...ATO_TABLES, ...PREVENTION_TABLES, ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES, ...CAMPAIGN_TABLES });
// Tables a missing migration leaves out (023, 024): they hold no rows of any run.
const OPTIONAL = new Set([...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES), ...Object.keys(CAMPAIGN_TABLES)]);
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
  ['ato_campaigns', 'campaignId'],
  ['safety_labels', 'labelId'],
  ['risk_events', 'eventId'],
  ['cases', 'caseId']
].map(([table, idField]) => Object.freeze([table, PK[table], idField])));
const COUNT_ORDER = Object.freeze(['auth_events', 'auth_sessions', 'auth_devices', JOURNAL, 'seller_identities', GROUND_TRUTH_TABLE, 'ato_actions', 'kill_chain_states', 'step_up_challenges', 'ato_payout_holds', 'seller_notifications', 'ato_campaigns', 'safety_labels', 'risk_events', 'cases']);

function assertRun(runId) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
}
// A table of a migration not yet applied (023, 024) holds no rows of any run; anything else is rethrown.
async function runRows(getDb, table, runId) {
  try {
    // A campaign spans runs (C-F-S3): matched by its runIds, not by a single run tag.
    if (table === 'ato_campaigns') return await new CampaignStore({ getDb }).listSpanningRun(runId);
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

export async function cleanupRun({ getDb, runId, mailbox = null, graph = null }) {
  assertRun(runId);
  const real = (await runRows(getDb, JOURNAL, runId)).filter(r => r.simulated !== true);
  if (real.length) {
    throw Object.assign(new Error(`${JOURNAL} is append-only: ${real.length} non-simulated entry(ies) carry run ${runId}; nothing was deleted`), { code: 'journal_not_simulated' });
  }
  // Ruling 17: the shared platform tables are cleaned only of SIMULATED rows of the run; a real row carrying the run tag
  // stops the cleanup before anything is deleted (like the journal guard above).
  for (const table of [...SHARED, 'ato_campaigns']) {
    const realShared = (await runRows(getDb, table, runId)).filter(r => r.simulated !== true);
    if (realShared.length) {
      throw Object.assign(new Error(`${table}: ${realShared.length} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'shared_row_not_simulated' });
    }
  }
  const recipients = mailbox ? [...new Set((await runRows(getDb, 'seller_notifications', runId)).map(r => r.recipient).filter(Boolean))] : [];
  const result = {};
  // The run's accounts (still present: nothing is deleted yet) say which members of a spanning campaign to drop.
  const runSellers = new Set((await runRows(getDb, 'seller_identities', runId)).map(r => r.sellerId));
  // Campaigns go FIRST, while the run's seller_identities still exist: a re-run after a partial failure then finds the
  // campaigns already detached (membership is never derived from rows a failed run already deleted).
  // Campaigns (C-F-S3): a campaign whose runIds are all cleaned is deleted; one that also spans another run loses this
  // run (its id, its accounts, their links and the keys no remaining link uses) and stays for the next detection tick.
  let campaignsDeleted = 0;
  let campaignsDetached = 0;
  const campaigns = new CampaignStore({ getDb });
  for (const c of await runRows(getDb, 'ato_campaigns', runId)) {
    const rest = campaignRunIds(c).filter(x => x !== runId);
    const members = (c.members || []).filter(m => !runSellers.has(m));
    if (rest.length === 0 || members.length === 0) { await getDb().delete('ato_campaigns', CAMPAIGN_TABLES.ato_campaigns, c.campaignId); campaignsDeleted++; continue; }
    const links = (c.links || []).filter(l => members.includes(l.member));
    const keys = new Set(links.map(l => l.key));
    await campaigns.upsert({ ...c, runIds: rest, members, memberCount: members.length, links, infrastructure: (c.infrastructure || []).filter(i => keys.has(i.key)) });
    campaignsDetached++;
  }
  for (const [table, pk, field] of RUN_TABLES) {
    if (table === 'ato_campaigns') continue;   // handled above (detach or delete, before the identities go)
    const rows = await runRows(getDb, table, runId);
    for (const r of rows) await getDb().delete(table, pk, r[field]);
    const left = await runRows(getDb, table, runId);
    if (left.length) throw stuck(table, left.length);
    result[table] = rows.length;
  }
  const campaignsLeft = await runRows(getDb, 'ato_campaigns', runId);
  if (campaignsLeft.length) throw stuck('ato_campaigns', campaignsLeft.length);
  result.ato_campaigns = campaignsDeleted;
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
  if (campaignsDetached) out.ato_campaigns_detached = campaignsDetached;   // only when a spanning campaign survived
  if (mailbox) {
    try {
      const r = await mailbox.deleteRun(runId, { recipients });
      out.mailpit = r && typeof r === 'object' ? { deleted: Number.isInteger(r.deleted) ? r.deleted : 0, error: r.error == null ? null : String(r.error).slice(0, 64) } : { deleted: 0, error: 'mailpit_bad_result' };
    } catch (err) { out.mailpit = { deleted: 0, error: errorCode(err) }; }
  }
  if (graph) {
    try { out.neo4j = { deleted: Number(await graph.deleteRun(runId)) || 0, error: null }; } catch (err) { out.neo4j = { deleted: 0, error: errorCode(err) }; }
  }
  return out;
}
