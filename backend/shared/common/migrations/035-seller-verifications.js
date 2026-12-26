/**
 * 035 — seller verification Task 2: seller_verifications, one row per check that an outside service was asked for. Idempotent; no
 * existing table changes. Without it the gateway boots and onboarding works: only outside verification is unavailable
 * (migration_035_missing). The Postgres twin is 035-seller-verifications.pg.sql (also in init-postgres.sql); only that one is used, the
 * store refuses other databases.
 *
 *   check_name     identity or bank ("check" is a reserved word)
 *   provider_ref   session id at Stripe, keyed hash of the link token at Plaid
 *   link_box       the link token of Plaid, encrypted; empty once the request has ended and nothing is left to remove there
 *   state          reserved (nobody asked yet), open, finished
 *   started_day, day_slot   the n-th start of a UTC day: the unique index keeps the daily limit when several start at once
 *   bound          keyed fingerprints of what the seller had stated
 *   result         the check result; null when the provider was never reached
 *   code, cleanup  why there is no answer; what is left at the provider
 *   claim_id, claimed_until   who reads the answer now
 *   told_at        when the assessment of the seller was renewed with the answer
 *
 * To take it back: down() here; on Postgres drop the table seller_verifications, its indexes go with it.
 */
export const TABLE = 'seller_verifications';
const TYPES = {
  id: 'TEXT PRIMARY KEY',
  seller_id: 'TEXT NOT NULL',
  check_name: 'TEXT NOT NULL',
  provider: 'TEXT NOT NULL',
  provider_ref: 'TEXT',
  link_box: 'TEXT',
  state: 'TEXT NOT NULL',
  started_at: 'TEXT NOT NULL',
  started_day: 'TEXT NOT NULL',
  day_slot: 'INTEGER NOT NULL',
  answered_at: 'TEXT',
  expires_at: 'TEXT NOT NULL',
  bound: 'TEXT NOT NULL',
  result: 'TEXT',
  live: 'INTEGER NOT NULL',
  code: 'TEXT',
  cleanup: 'TEXT',
  claim_id: 'TEXT',
  claimed_until: 'TEXT',
  told_at: 'TEXT',
};
export const COLUMNS = Object.keys(TYPES);
export const INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_open ON seller_verifications (seller_id, check_name) WHERE state <> 'finished'",
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_day ON seller_verifications (started_day, day_slot)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_ref ON seller_verifications (provider, provider_ref)',
  'CREATE INDEX IF NOT EXISTS idx_seller_verifications_seller ON seller_verifications (seller_id, started_at)',
];

export const up = (db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (${COLUMNS.map(c => `${c} ${TYPES[c]}`).join(', ')})`);
  for (const index of INDEXES) db.exec(index);
};

export const down = (db) => { db.exec(`DROP TABLE IF EXISTS ${TABLE}`); };

export default { up, down };
