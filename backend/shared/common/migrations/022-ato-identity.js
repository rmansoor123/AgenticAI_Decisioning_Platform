/**
 * 022 — ATO identity layer (docs/superpowers/specs/2026-12-12-ato-design.md §4): seller_identities, auth_devices,
 * auth_sessions, auth_events, account_change_journal, ip_reputation, ato_ground_truth. Idempotent.
 * account_change_journal is append-only below the application (plan ATO-1 ruling 7): UPDATE and TRUNCATE are always
 * rejected; DELETE only for simulated rows (simulator cleanup, R2). The Postgres twin is 022-ato-identity.pg.sql
 * (also folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/022-ato-identity.pg.sql
 */
export const TABLES = {
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
};

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_seller_identities_run ON seller_identities (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_devices_seller ON auth_devices (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_devices_run ON auth_devices (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_seller_created ON auth_sessions (${j('sellerId')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_run ON auth_sessions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events (${j('ip')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events (${j('deviceId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events (${j('type')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_ts ON auth_events (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_account_change_journal_seller_ts ON account_change_journal (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_account_change_journal_run ON account_change_journal (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth (${j('runId')})`
];
const SQLITE_TRIGGERS = [
  "CREATE TRIGGER IF NOT EXISTS account_change_journal_no_update BEFORE UPDATE ON account_change_journal BEGIN SELECT RAISE(ABORT, 'account_change_journal is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS account_change_journal_no_delete BEFORE DELETE ON account_change_journal WHEN json_extract(OLD.data, '$.simulated') IS NOT 1 BEGIN SELECT RAISE(ABORT, 'account_change_journal is append-only'); END"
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
  for (const sql of SQLITE_TRIGGERS) db.exec(sql);
};

export const down = (db) => {
  db.exec('DROP TRIGGER IF EXISTS account_change_journal_no_update');
  db.exec('DROP TRIGGER IF EXISTS account_change_journal_no_delete');
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
