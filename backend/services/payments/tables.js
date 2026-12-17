// backend/services/payments/tables.js — migration 026 tables (plan P1 ruling 7). Boot never fails without them:
// ingestion reports migration_026_missing, the data routes answer 503 migrationRequired.
export const PAYMENTS_TABLES = Object.freeze({ pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' });
const ALT = Object.keys(PAYMENTS_TABLES).join('|');
const NAMES = new RegExp(`\\b(${ALT})\\b`);
const SQLITE_MISSING = new RegExp(`no such table:\\s*(${ALT})\\b`, 'i');

/** Missing payments table: Postgres 42P01 (undefined_table; .code survives pool.query in database-pg.js) naming a pay_ table
 *  (a message-less 42P01 counts), or SQLite "no such table: pay_x". Anything else (42703 missing column, other tables,
 *  generic errors) is false so callers fail loudly instead of answering 503 migrationRequired. */
export function isMissingPaymentsTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || NAMES.test(msg);
  return SQLITE_MISSING.test(msg);
}

/** Migration 027 (plan P2 ruling 20). Boot never fails without them: prevention reports migration_027_missing. */
export const PREVENTION_TABLES = Object.freeze({ pay_actions: 'action_id', pay_holds: 'hold_id' });
const PREV_ALT = Object.keys(PREVENTION_TABLES).join('|');
const PREV_NAMES = new RegExp(`\\b(${PREV_ALT})\\b`);
const PREV_SQLITE_MISSING = new RegExp(`no such table:\\s*(${PREV_ALT})\\b`, 'i');

/** Missing P2 table: Postgres 42P01 naming pay_actions / pay_holds (a message-less 42P01 counts), or SQLite "no such
 *  table". Same rules as isMissingPaymentsTable, for the 027 tables only. */
export function isMissingPreventionTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || PREV_NAMES.test(msg);
  return PREV_SQLITE_MISSING.test(msg);
}
