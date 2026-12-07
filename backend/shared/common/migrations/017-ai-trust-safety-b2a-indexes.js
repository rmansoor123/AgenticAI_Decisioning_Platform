/**
 * 017 — expression indexes for the b2a messaging / label lookups (indexed
 * db_ops.query() instead of getAll scans). Idempotent. The Postgres twin is
 * 017-ai-trust-safety-b2a-indexes.pg.sql (also folded into init-postgres.sql);
 * apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/017-ai-trust-safety-b2a-indexes.pg.sql
 */
export const INDEXES = [
  ['idx_conversations_seller', 'conversations', ['sellerId']],
  ['idx_conversations_buyer', 'conversations', ['buyerId']],
  ['idx_messages_conversation', 'messages', ['conversationId']],
  ['idx_messages_verdict', 'messages', ['verdictId']],
  ['idx_messages_state_reason', 'messages', ['deliveryState', 'holdReason']],
  ['idx_safety_labels_policy', 'safety_labels', ['policyId']],
  ['idx_safety_labels_verdict', 'safety_labels', ['verdictId']],
  ['idx_safety_labels_case', 'safety_labels', ['caseId']]
];

export const up = (db) => {
  for (const [name, table, fields] of INDEXES) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${fields.map(f => `json_extract(data, '$.${f}')`).join(', ')})`);
  }
};

export const down = (db) => {
  for (const [name] of INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
};

export default { up, down };
