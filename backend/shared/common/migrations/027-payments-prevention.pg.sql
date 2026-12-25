-- 027 (Postgres): Payments P2 (plan P2 ruling 20) — checkout actions (one row per checkout and policy: would-have or
-- executed, liability carrier, amount at risk) and time-boxed velocity holds (target kind + stored keyed hash or BIN, event-time
-- expiry). Idempotent (PG >= 14). Every row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/027-payments-prevention.pg.sql
CREATE TABLE IF NOT EXISTS pay_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_holds (
    hold_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds ((data->>'targetRef'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds ((data->>'heldAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds ((data->>'runId'));
