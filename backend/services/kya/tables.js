// backend/services/kya/tables.js — migration 030 tables (plan K1 R9, ruling 17). Boot never fails without them: KYA reports
// migration_030_missing, the ingress and the data routes answer 503 migrationRequired, /status still answers.
export const KYA_TABLES = Object.freeze({
  kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id',
  kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'
});
/** Migration 031 (plan K2 ruling 15). A map of its own: the boot probe reads KYA_TABLES, and a missing 031 must switch off
 *  verification only (migration_031_missing), never K1. */
export const KYA_K2_TABLES = Object.freeze({ kya_verifications: 'verification_id', kya_actions: 'action_id', kya_pages: 'page_id' });

/** Postgres 42P01 naming one of these tables (a message-less 42P01 counts), or SQLite "no such table: kya_x". Anything else is
 *  false, so callers fail loudly instead of answering 503 migrationRequired. Same rules as the payments helper. */
export function missingTableTest(tables) {
  const alt = Object.keys(tables).join('|');
  const names = new RegExp(`\\b(${alt})\\b`);
  const sqliteMissing = new RegExp(`no such table:\\s*(${alt})\\b`, 'i');
  return (err) => {
    const msg = String(err?.message || '');
    if (err?.code === '42P01') return !msg || names.test(msg);
    return sqliteMissing.test(msg);
  };
}
export const isMissingKyaTable = missingTableTest(KYA_TABLES);
export const isMissingKyaK2Table = missingTableTest(KYA_K2_TABLES);
