/**
 * 026 — Payments P1 (plan P1 ruling 7): pay_cards, pay_checkouts, pay_scores, pay_ground_truth. Idempotent. Without it
 * the gateway boots: payments ingestion reports migration_026_missing and the data routes answer 503. The Postgres twin
 * is 026-payments-checkout.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards (${j('fingerprint')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards (${j('runId')})`,
  ...['cardFingerprint', 'deviceKey', 'ipKey', 'bin', 'shippingHash', 'buyerId'].map((f, i) => `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_${['card', 'device', 'ip', 'bin', 'ship', 'buyer'][i]}_ts ON pay_checkouts (${j(f)}, ${j('ts')})`),
  `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores (${j('band')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth (${j('runId')})`
];

export const up = (db) => {
  for (const [table, pk] of Object.entries(TABLES)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        ${pk} TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `);
  }
  for (const sql of SQLITE_INDEXES) db.exec(sql);
};

export const down = (db) => {
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
