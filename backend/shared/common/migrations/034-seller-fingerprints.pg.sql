-- 034 (Postgres): seller risk S2 (plan S2 Task 2) — keyed fingerprints of the details of a seller, so that sellers can be compared
-- without a readable value. Old rows stay when a seller changes details. No existing table changes. Idempotent (PG >= 14). How to take
-- it back: see 034-seller-fingerprints.js. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/034-seller-fingerprints.pg.sql
CREATE TABLE IF NOT EXISTS seller_fingerprints (
    seller_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    simulated BOOLEAN NOT NULL,
    PRIMARY KEY (seller_id, kind, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_seller_fingerprints_value ON seller_fingerprints (kind, fingerprint, simulated);
