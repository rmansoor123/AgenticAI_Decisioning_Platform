-- 026 (Postgres): Payments P1 (plan P1 ruling 7) — cards (token + keyed fingerprint, never a PAN), checkouts (keyed
-- hashes + countries), deterministic scores and simulator ground truth. Idempotent (PG >= 14). Every row carries runId
-- and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/026-payments-checkout.pg.sql
CREATE TABLE IF NOT EXISTS pay_cards (
    card_token TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards ((data->>'fingerprint'));
CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_checkouts (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_card_ts ON pay_checkouts ((data->>'cardFingerprint'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_device_ts ON pay_checkouts ((data->>'deviceKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ip_ts ON pay_checkouts ((data->>'ipKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_bin_ts ON pay_checkouts ((data->>'bin'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ship_ts ON pay_checkouts ((data->>'shippingHash'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_buyer_ts ON pay_checkouts ((data->>'buyerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_scores (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores ((data->>'band'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth ((data->>'runId'));
