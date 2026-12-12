-- 021 (Postgres): AI Trust & Safety phase e — safety_audit_log, safety_appeals, safety_fairness_audits, safety_reviewers.
-- Mirrors backend/shared/common/migrations/021-ai-trust-safety-e.js and init-postgres.sql. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS safety_audit_log (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_appeals (
    appeal_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_fairness_audits (
    audit_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_reviewers (
    reviewer_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (((data->>'seq')::bigint));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log ((data->>'prevHash'));
CREATE INDEX IF NOT EXISTS idx_safety_audit_log_type ON safety_audit_log ((data->>'type'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_status ON safety_appeals ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_target ON safety_appeals ((data->>'targetKey'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_seller ON safety_appeals ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_safety_fairness_audits_window ON safety_fairness_audits ((data->>'windowEnd'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers ((data->>'tokenSha256'));
CREATE INDEX IF NOT EXISTS idx_cases_entity ON cases ((data->>'entityId'));
CREATE OR REPLACE FUNCTION safety_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'safety_audit_log is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER safety_audit_log_append_only BEFORE UPDATE OR DELETE ON safety_audit_log FOR EACH ROW EXECUTE FUNCTION safety_audit_log_append_only();
CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate BEFORE TRUNCATE ON safety_audit_log FOR EACH STATEMENT EXECUTE FUNCTION safety_audit_log_append_only();
