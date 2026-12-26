-- 035 (Postgres): seller verification Task 2 — one row per check that an outside service was asked for. No name, number, address, link or
-- raw answer; what each column holds and how to take it back: see 035-seller-verifications.js. No existing table changes. Idempotent.
-- Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/035-seller-verifications.pg.sql
CREATE TABLE IF NOT EXISTS seller_verifications (
    id TEXT PRIMARY KEY,
    seller_id TEXT NOT NULL,
    check_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_ref TEXT,
    link_box TEXT,
    state TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    started_day TEXT NOT NULL,
    day_slot INTEGER NOT NULL,
    answered_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    bound JSONB NOT NULL,
    result JSONB,
    live BOOLEAN NOT NULL,
    code TEXT,
    cleanup TEXT,
    claim_id TEXT,
    claimed_until TIMESTAMPTZ,
    told_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_open ON seller_verifications (seller_id, check_name) WHERE state <> 'finished';
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_day ON seller_verifications (started_day, day_slot);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_verifications_ref ON seller_verifications (provider, provider_ref);
CREATE INDEX IF NOT EXISTS idx_seller_verifications_seller ON seller_verifications (seller_id, started_at);
