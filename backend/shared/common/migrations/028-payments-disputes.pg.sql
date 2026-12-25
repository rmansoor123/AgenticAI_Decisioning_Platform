-- 028 (Postgres): Payments P3 (plan P3 Task 1, ruling 1) — chargeback disputes (state, deadlines, postings), their evidence
-- (facts, packets, drafts, reviews), losses (chargebacks, write-offs, refunds, the ATO funds_lost mirror) and the existing
-- ledger's own table financial_ledger (financial-platform/services/ledger.js writes it; no migration created it before).
-- Idempotent (PG >= 14). Every payments row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/028-payments-disputes.pg.sql
CREATE TABLE IF NOT EXISTS pay_disputes (
    dispute_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes ((data->>'state'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes ((data->>'openedAt'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes ((data->>'followUpsDone'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_dispute_evidence (
    evidence_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence ((data->>'disputeId'));
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_losses (
    loss_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses ((data->>'source'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses ((data->>'runId'));
CREATE TABLE IF NOT EXISTS financial_ledger (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger ((data->>'reference'));
CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger ((data->>'ledgerEntryGroup'));
