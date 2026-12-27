-- 038 (Postgres): buyer risk B3a — keyed fingerprints of what buyer accounts used, so that accounts can be compared without a readable
-- value. No existing table changes. Idempotent. How to take it back: see 038-buyer-fingerprints.js. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/038-buyer-fingerprints.pg.sql
CREATE TABLE IF NOT EXISTS buyer_fingerprints (
    buyer_id TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    key_id TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    first_seen_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    read_at TIMESTAMPTZ NOT NULL,
    cut_off BOOLEAN NOT NULL,
    unreadable TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (buyer_id, source, kind, fingerprint)
);
-- the table in its first form, made before the review
ALTER TABLE buyer_fingerprints ADD COLUMN IF NOT EXISTS unreadable TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_buyer_fingerprints_value ON buyer_fingerprints (source, kind, fingerprint);
