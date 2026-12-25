/**
 * 033 — Know Your Agent K4 (plan K4 Task 1): kya_liability, and the lookups K4 makes in tables that exist already. Idempotent; no
 * stored row changes. Without it the gateway boots and K1 to K3 work: only liability is off (migration_033_missing). The Postgres
 * twin is 033-kya-liability.pg.sql (also in init-postgres.sql); it alone also indexes financial_ledger and pay_disputes.
 */
export const TABLES = { kya_liability: 'liability_id' };
/** [table, index suffix, fields, options] — one definition for both twins' index names. `created_at` is the table's own column, by
 *  which db_ops.query orders. partial: only rows that have the first field. */
export const INDEXES = [
  ['kya_liability', 'dispute', ['disputeId'], { unique: true }], ['kya_liability', 'status', ['status', 'created_at']],
  ['kya_liability', 'operator', ['operatorId', 'created_at']], ['kya_liability', 'run', ['runId']],
  ['kya_requests', 'reservation', ['reservationId', 'created_at'], { partial: true }]
];
/** Postgres only, and only where the table exists. */
export const PAYMENTS_INDEXES = [
  ['financial_ledger', 'seller', ['sellerId', 'created_at']], ['pay_disputes', 'agent_purchase', ['agentPurchase', 'created_at'], { partial: true }]
];
const j = (f) => (f === 'created_at' ? f : `json_extract(data, '$.${f}')`);
const SQLITE_INDEXES = INDEXES.map(([t, s, fs, { unique = false, partial = false } = {}]) => [
  `idx_${t}_${s}`, `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(j).join(', ')})${partial ? ` WHERE ${j(fs[0])} IS NOT NULL` : ''}`
]);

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
  for (const [, sql] of SQLITE_INDEXES) db.exec(sql);
};

export const down = (db) => {
  for (const [name] of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
