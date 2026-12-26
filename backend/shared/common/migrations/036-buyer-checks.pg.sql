-- 036 (Postgres): buyer risk B1 — one row per buyer trust check. A table that exists stays as it is. Idempotent. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/036-buyer-checks.pg.sql
CREATE TABLE IF NOT EXISTS buyer_checks (
    check_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
