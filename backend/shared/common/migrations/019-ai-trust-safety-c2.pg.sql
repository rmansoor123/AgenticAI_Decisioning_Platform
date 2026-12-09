-- 019 (Postgres): AI Trust & Safety phase c2 — safety_lab_reports (white-box lab results until phase d's scorecard).
-- Mirrors backend/shared/common/migrations/019-ai-trust-safety-c2.js and init-postgres.sql.
CREATE TABLE IF NOT EXISTS safety_lab_reports (
    report_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_safety_lab_reports_kind ON safety_lab_reports ((data->>'kind'));
