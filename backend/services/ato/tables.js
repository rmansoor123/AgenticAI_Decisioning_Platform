// backend/services/ato/tables.js
/** ATO tables. Migration 022 (identity) and 023 (prevention). Boot never fails without them (R4): ingestion reports
 *  migration_022_missing, prevention migration_023_missing, routes answer 503 (or null prevention aggregates). */
export const ATO_TABLES = Object.freeze({
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
});
export const PREVENTION_TABLES = Object.freeze({
  kill_chain_states: 'chain_id',
  step_up_challenges: 'challenge_id',
  ato_actions: 'action_id',
  ato_payout_holds: 'hold_id'
});
/** Migration 024 (plan ATO-3): every seller notification and its delivery status. */
export const NOTIFICATION_TABLES = Object.freeze({ seller_notifications: 'notification_id' });
/** Shared platform tables that hold run-tagged simulated rows written by ATO-3 (recovery labels, FUNDS_LOST risk events,
 *  recovery and executor cases). Cleanup deletes only their simulated rows of the run (ruling 17). */
export const SHARED_RUN_TABLES = Object.freeze({ safety_labels: 'label_id', risk_events: 'event_id', cases: 'case_id' });
/** Migration 025 (plan ATO-4): ATO campaigns (accounts sharing keyed infrastructure hashes). */
export const CAMPAIGN_TABLES = Object.freeze({ ato_campaigns: 'campaign_id' });
const NAMES = new RegExp(`\\b(${[...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES), ...Object.keys(CAMPAIGN_TABLES)].join('|')})\\b`);

/** A missing-table error naming one of `names` (F5, final fix Minor 9): table-specific, so a missing table elsewhere (or
 *  any other "does not exist" error) is never swallowed. A message-less 42P01 counts (the driver gave no table name). */
export function isMissingTableNamed(err, names) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01' && !msg) return true;
  return new RegExp(`\\b(${names.join('|')})\\b`).test(msg) && (err?.code === '42P01' || /(does not exist|no such table)/i.test(msg));
}

export function isMissingAtoTable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
