-- 022 (Postgres): ATO identity layer — seller_identities, auth_devices, auth_sessions, auth_events,
-- account_change_journal (append-only; simulated rows deletable for cleanup), ip_reputation, ato_ground_truth. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS seller_identities (
    seller_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_devices (
    device_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS account_change_journal (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ip_reputation (
    ip TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_identities_run ON seller_identities ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_seller ON auth_devices ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_run ON auth_devices ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_seller_created ON auth_sessions ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_run ON auth_sessions ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events ((data->>'ip'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events ((data->>'deviceId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events ((data->>'type'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ts ON auth_events ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_seller_ts ON account_change_journal ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_run ON account_change_journal ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ip_reputation_runs ON ip_reputation USING gin ((data->'runIds'));
CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth ((data->>'runId'));
CREATE OR REPLACE FUNCTION account_change_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.data->>'simulated' = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'account_change_journal is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER account_change_journal_guard BEFORE UPDATE OR DELETE ON account_change_journal FOR EACH ROW EXECUTE FUNCTION account_change_journal_guard();
CREATE OR REPLACE TRIGGER account_change_journal_no_truncate BEFORE TRUNCATE ON account_change_journal FOR EACH STATEMENT EXECUTE FUNCTION account_change_journal_guard();
