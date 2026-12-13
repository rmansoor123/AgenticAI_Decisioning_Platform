-- 024 (Postgres): ATO recovery + notifications — seller_notifications; indexes for recovery cases, case-bound holds, FUNDS_LOST risk events and recovery labels (cleanup by runId). Needs 023 (ato_payout_holds). Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS seller_notifications (
    notification_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications ((data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_status ON seller_notifications ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases ((data->>'checkpoint'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases ((data->>'sellerId'), (data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_cases_run ON cases ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels ((data->>'runId'));
