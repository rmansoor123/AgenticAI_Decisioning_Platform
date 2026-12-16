// backend/services/payments/tables.js — migration 026 tables (plan P1 ruling 7). Boot never fails without them:
// ingestion reports migration_026_missing, the data routes answer 503 migrationRequired.
export const PAYMENTS_TABLES = Object.freeze({ pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' });
const NAMES = new RegExp(`\\b(${Object.keys(PAYMENTS_TABLES).join('|')})\\b`);

/** A missing-table error naming a payments table (table-specific, never any 42P01); a message-less 42P01 counts. */
export function isMissingPaymentsTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01' && !msg) return true;
  return NAMES.test(msg) && (err?.code === '42P01' || /(does not exist|no such table)/i.test(msg));
}
