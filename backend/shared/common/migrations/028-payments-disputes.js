/**
 * 028 — Payments P3 (plan P3 Task 1, ruling 1): pay_disputes, pay_dispute_evidence, pay_losses and the existing ledger's
 * financial_ledger table. Idempotent. Without it the gateway boots: payments disputes report migration_028_missing
 * (ingestion, scoring and prevention are unaffected). The Postgres twin is 028-payments-disputes.pg.sql (also in
 * init-postgres.sql).
 */
export const TABLES = { pay_disputes: 'dispute_id', pay_dispute_evidence: 'evidence_id', pay_losses: 'loss_id', financial_ledger: 'entry_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes (${j('state')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes (${j('openedAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes (${j('followUpsDone')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence (${j('disputeId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses (${j('source')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger (${j('reference')})`,
  `CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger (${j('ledgerEntryGroup')})`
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
