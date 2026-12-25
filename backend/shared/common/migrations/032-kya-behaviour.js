/**
 * 032 — Know Your Agent K3 (plan K3 Task 1): kya_behaviour, kya_campaigns, kya_reputation_events. Idempotent. Without it the
 * gateway boots and K1 and K2 work: only K3 is off (migration_032_missing). The Postgres twin is 032-kya-behaviour.pg.sql
 * (also in init-postgres.sql); it alone has the GIN index on a campaign's runIds.
 */
export const TABLES = { kya_behaviour: 'behaviour_id', kya_campaigns: 'campaign_id', kya_reputation_events: 'event_id' };
/** [table, index suffix, fields] — one definition for both twins' index names. `created_at` is the table's own column, by which db_ops.query
 *  orders: `operator_created` serves an operator's newest rows, `operator_ts` the list and the count of operators since a time. */
export const INDEXES = [
  ['kya_behaviour', 'ts', ['ts']], ['kya_behaviour', 'operator', ['operatorId']], ['kya_behaviour', 'run', ['runId']], ['kya_behaviour', 'request', ['requestId']],
  ['kya_behaviour', 'operator_created', ['operatorId', 'created_at']], ['kya_behaviour', 'operator_ts', ['operatorId', 'ts']],
  ['kya_campaigns', 'operator', ['operatorId']], ['kya_campaigns', 'status', ['status']],
  ['kya_reputation_events', 'ts', ['ts']], ['kya_reputation_events', 'operator', ['operatorId']], ['kya_reputation_events', 'run', ['runId']]
];
/** Array fields with a GIN index (Postgres only). */
export const GIN_INDEXES = [['kya_campaigns', 'run_ids', 'runIds']];
const j = (f) => (f === 'created_at' ? f : `json_extract(data, '$.${f}')`);
const SQLITE_INDEXES = INDEXES.map(([t, s, fs]) => `CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(j).join(', ')})`);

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
