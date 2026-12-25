-- 032 (Postgres): Know Your Agent K3 (plan K3 Task 1) — one behaviour row per observed agent checkout, the farms found, and the
-- operator reputation ledger. Idempotent (PG >= 14). Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/032-kya-behaviour.pg.sql
CREATE TABLE IF NOT EXISTS kya_behaviour (
    behaviour_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_ts ON kya_behaviour ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator ON kya_behaviour ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_run ON kya_behaviour ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_request ON kya_behaviour ((data->>'requestId'));
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator_created ON kya_behaviour ((data->>'operatorId'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_behaviour_operator_ts ON kya_behaviour ((data->>'operatorId'), (data->>'ts'));
CREATE TABLE IF NOT EXISTS kya_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_operator ON kya_campaigns ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_status ON kya_campaigns ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_campaigns_run_ids ON kya_campaigns USING GIN ((data->'runIds'));
CREATE TABLE IF NOT EXISTS kya_reputation_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_ts ON kya_reputation_events ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_operator ON kya_reputation_events ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_reputation_events_run ON kya_reputation_events ((data->>'runId'));
