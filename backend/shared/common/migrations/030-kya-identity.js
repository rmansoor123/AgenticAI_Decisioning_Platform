/**
 * 030 — Know Your Agent K1 (plan K1 R9, ruling 17): kya_operators, kya_agents, kya_keys, kya_principal_credentials,
 * kya_mandates, kya_requests, kya_ground_truth. Idempotent. Without it the gateway boots: KYA reports migration_030_missing,
 * the ingress and the data routes answer 503. The Postgres twin is 030-kya-identity.pg.sql (also in init-postgres.sql).
 * 031+ belong to K2-K4.
 */
export const TABLES = {
  kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id',
  kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'
};
/** [table, index suffix, fields] — one definition for both twins' index names. */
export const INDEXES = [
  ['kya_operators', 'status', ['status']], ['kya_operators', 'run', ['runId']],
  ['kya_agents', 'operator', ['operatorId']], ['kya_agents', 'status', ['status']], ['kya_agents', 'run', ['runId']],
  ['kya_keys', 'ref', ['keyRef']], ['kya_keys', 'operator', ['operatorId']], ['kya_keys', 'agent', ['agentId']], ['kya_keys', 'status', ['status']], ['kya_keys', 'run', ['runId']],
  ['kya_principal_credentials', 'principal', ['principalHash']], ['kya_principal_credentials', 'status', ['status']], ['kya_principal_credentials', 'run', ['runId']],
  ['kya_mandates', 'agent', ['agentId']], ['kya_mandates', 'credential', ['credentialId']], ['kya_mandates', 'status', ['status']], ['kya_mandates', 'run', ['runId']],
  ['kya_requests', 'ts', ['ts']], ['kya_requests', 'verdict_ts', ['verdict', 'ts']], ['kya_requests', 'agent_ts', ['agentId', 'ts']], ['kya_requests', 'run', ['runId']],
  ['kya_ground_truth', 'run', ['runId']]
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
