-- 029 (Postgres): Payments P4 (plan P4 Task 1, rulings 13-14, 23) — detected cross-account campaigns. Keyed infrastructure
-- keys only (pia_/pic_/pid_/pii_/pib_/pis_ + 24 letters), member and checkout run tags for cleanup by runId (spanning
-- campaigns are detached, not removed). The model score needs no DDL (one JSONB key on pay_scores). Idempotent (PG >= 14).
-- Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/029-payments-intelligence.pg.sql
CREATE TABLE IF NOT EXISTS pay_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_runids ON pay_campaigns USING GIN ((data->'runIds') jsonb_path_ops);
