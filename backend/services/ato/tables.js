// backend/services/ato/tables.js
/** ATO-1 tables (migration 022). Boot never fails without them (R4): ingestion reports migration_022_missing, routes answer 503. */
export const ATO_TABLES = Object.freeze({
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
});
const NAMES = new RegExp(`\\b(${Object.keys(ATO_TABLES).join('|')})\\b`);

export function isMissingAtoTable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
