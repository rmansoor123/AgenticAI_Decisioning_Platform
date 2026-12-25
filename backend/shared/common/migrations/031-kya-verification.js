/**
 * 031 — Know Your Agent K2 (plan K2 rulings 2, 3, 15): kya_verifications, kya_actions, kya_pages. Idempotent. Without it the
 * gateway boots and K1 works: only verification is off (migration_031_missing). The Postgres twin is 031-kya-verification.pg.sql
 * (also in init-postgres.sql); it alone also indexes pay_checkouts by agentRequestRef.
 */
export const TABLES = { kya_verifications: 'verification_id', kya_actions: 'action_id', kya_pages: 'page_id' };
/** [table, index suffix, fields] — one definition for both twins' index names. */
export const INDEXES = [
  ['kya_verifications', 'checkout', ['checkoutId']], ['kya_verifications', 'request', ['requestId']], ['kya_verifications', 'ts', ['ts']], ['kya_verifications', 'result_ts', ['result', 'ts']], ['kya_verifications', 'operator_ts', ['operatorId', 'ts']], ['kya_verifications', 'agent_ts', ['agentId', 'ts']], ['kya_verifications', 'run', ['runId']],
  ['kya_actions', 'verification', ['verificationId']], ['kya_actions', 'policy_ts', ['policyId', 'ts']], ['kya_actions', 'subject_ts', ['subjectId', 'ts']], ['kya_actions', 'ts', ['ts']], ['kya_actions', 'run', ['runId']],
  ['kya_pages', 'run', ['runId']]
];
const j = (f) => `json_extract(data, '$.${f}')`;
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
