-- 030 (Postgres): Know Your Agent K1 (plan K1 R9, ruling 17) — operators (keyed hashes + country + KYB codes), agents, keys
-- (public JWK only), principal credentials (hash + mask), principal-signed mandates, the signed-request log (codes, no bodies)
-- and simulator ground truth. Idempotent (PG >= 14). Every row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/030-kya-identity.pg.sql
CREATE TABLE IF NOT EXISTS kya_operators (
    operator_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_operators_status ON kya_operators ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_operators_run ON kya_operators ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_agents (
    agent_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_agents_operator ON kya_agents ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_status ON kya_agents ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_run ON kya_agents ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_keys (
    key_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_keys_ref ON kya_keys ((data->>'keyRef'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_operator ON kya_keys ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_agent ON kya_keys ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_status ON kya_keys ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_run ON kya_keys ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_principal_credentials (
    credential_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_principal ON kya_principal_credentials ((data->>'principalHash'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_status ON kya_principal_credentials ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_run ON kya_principal_credentials ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_mandates (
    mandate_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_mandates_agent ON kya_mandates ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_credential ON kya_mandates ((data->>'credentialId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_status ON kya_mandates ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_run ON kya_mandates ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_requests (
    request_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_requests_ts ON kya_requests ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_verdict_ts ON kya_requests ((data->>'verdict'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_agent_ts ON kya_requests ((data->>'agentId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_run ON kya_requests ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_ground_truth_run ON kya_ground_truth ((data->>'runId'));
