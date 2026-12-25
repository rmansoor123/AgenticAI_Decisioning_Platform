-- 031 (Postgres): Know Your Agent K2 (plan K2 rulings 2, 3, 15) — one verification per agent checkout, the policy actions recorded
-- for it, the pages agents read, and the Payments lookup from a checkout back to its signed request (only agent checkouts carry
-- agentRequestRef, so the index is partial; skipped where Payments is not installed). Idempotent (PG >= 14). Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/031-kya-verification.pg.sql
CREATE TABLE IF NOT EXISTS kya_verifications (
    verification_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_verifications_checkout ON kya_verifications ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_request ON kya_verifications ((data->>'requestId'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_ts ON kya_verifications ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_result_ts ON kya_verifications ((data->>'result'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_operator_ts ON kya_verifications ((data->>'operatorId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_agent_ts ON kya_verifications ((data->>'agentId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_verifications_run ON kya_verifications ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_actions_verification ON kya_actions ((data->>'verificationId'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_policy_ts ON kya_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_subject_ts ON kya_actions ((data->>'subjectId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_ts ON kya_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_actions_run ON kya_actions ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_pages (
    page_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_pages_run ON kya_pages ((data->>'runId'));
DO $$ BEGIN
  IF to_regclass('pay_checkouts') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_pay_checkouts_agent_ref ON pay_checkouts ((data->>'agentRequestRef')) WHERE (data->>'agentRequestRef') IS NOT NULL;
  END IF;
END $$;
