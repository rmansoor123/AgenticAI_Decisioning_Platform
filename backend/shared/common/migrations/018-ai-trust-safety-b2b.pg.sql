-- 018 (Postgres): AI Trust & Safety phase b2b — safety_scans outbox, review_checks
-- (pre-existing in live volumes; created idempotently here) and scan lookup indexes.
-- Mirrors backend/shared/common/migrations/018-ai-trust-safety-b2b.js and init-postgres.sql.
CREATE TABLE IF NOT EXISTS safety_scans (
    scan_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS review_checks (
    check_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_scans_target ON safety_scans ((data->>'targetId'), (data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_safety_scans_status ON safety_scans ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_safety_scans_seller ON safety_scans ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings ((data->>'category'));
CREATE INDEX IF NOT EXISTS idx_review_checks_seller ON review_checks ((data->>'sellerId'));
