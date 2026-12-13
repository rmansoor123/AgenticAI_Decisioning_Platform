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
const NAMES = new RegExp(`\\b(${[...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES)].join('|')})\\b`);

export function isMissingAtoTable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
