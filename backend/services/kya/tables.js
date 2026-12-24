// backend/services/kya/tables.js — migration 030 tables (plan K1 R9, ruling 17). Boot never fails without them: KYA reports
// migration_030_missing, the ingress and the data routes answer 503 migrationRequired, /status still answers.
export const KYA_TABLES = Object.freeze({
  kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id',
  kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'
});
const ALT = Object.keys(KYA_TABLES).join('|');
const NAMES = new RegExp(`\\b(${ALT})\\b`);
const SQLITE_MISSING = new RegExp(`no such table:\\s*(${ALT})\\b`, 'i');

/** Postgres 42P01 naming a kya_ table (a message-less 42P01 counts), or SQLite "no such table: kya_x". Anything else is
 *  false, so callers fail loudly instead of answering 503 migrationRequired. Same rules as the payments helper. */
export function isMissingKyaTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || NAMES.test(msg);
  return SQLITE_MISSING.test(msg);
}
