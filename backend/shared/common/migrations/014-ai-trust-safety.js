const TABLES = {
  safety_policies: 'policy_id',
  safety_verdicts: 'verdict_id',
  safety_controls: 'control_id',
  containment_events: 'event_id',
  capability_manifests: 'agent_id'
};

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
  db.exec(`CREATE INDEX IF NOT EXISTS idx_safety_verdicts_checkpoint ON safety_verdicts(json_extract(data, '$.checkpoint'))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_containment_events_agent ON containment_events(json_extract(data, '$.agentId'))`);
};

export const down = (db) => {
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
