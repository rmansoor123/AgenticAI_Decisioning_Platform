-- 025 (Postgres): ATO campaigns (plan ATO-4 rulings 14, 21) — clusters of accounts sharing infrastructure, keyed hashes only. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS ato_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_runids ON ato_campaigns USING GIN ((data->'runIds') jsonb_path_ops);
