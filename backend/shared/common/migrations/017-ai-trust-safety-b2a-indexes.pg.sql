-- 017 (Postgres): expression indexes for b2a messaging / label lookups. Idempotent.
-- Mirrors backend/shared/common/migrations/017-ai-trust-safety-b2a-indexes.js and init-postgres.sql.
CREATE INDEX IF NOT EXISTS idx_conversations_seller ON conversations ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_conversations_buyer ON conversations ((data->>'buyerId'));
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages ((data->>'conversationId'));
CREATE INDEX IF NOT EXISTS idx_messages_verdict ON messages ((data->>'verdictId'));
CREATE INDEX IF NOT EXISTS idx_messages_state_reason ON messages ((data->>'deliveryState'), (data->>'holdReason'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_policy ON safety_labels ((data->>'policyId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_verdict ON safety_labels ((data->>'verdictId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_case ON safety_labels ((data->>'caseId'));
