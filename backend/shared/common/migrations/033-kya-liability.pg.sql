-- 033 (Postgres): Know Your Agent K4 (plan K4 Task 1) — one liability case per disputed agent purchase, and the lookups K4 makes in
-- tables that exist already: the requests of a reservation, the ledger rows of a subject, the disputes on agent purchases (the last two
-- are skipped where Payments is not installed). No stored row changes. Idempotent (PG >= 14). Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/033-kya-liability.pg.sql
CREATE TABLE IF NOT EXISTS kya_liability (
    liability_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kya_liability_dispute ON kya_liability ((data->>'disputeId'));
CREATE INDEX IF NOT EXISTS idx_kya_liability_status ON kya_liability ((data->>'status'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_liability_operator ON kya_liability ((data->>'operatorId'), created_at);
CREATE INDEX IF NOT EXISTS idx_kya_liability_run ON kya_liability ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_reservation ON kya_requests ((data->>'reservationId'), created_at) WHERE (data->>'reservationId') IS NOT NULL;
DO $$ BEGIN
  IF to_regclass('financial_ledger') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_financial_ledger_seller ON financial_ledger ((data->>'sellerId'), created_at);
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('pay_disputes') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_pay_disputes_agent_purchase ON pay_disputes ((data->>'agentPurchase'), created_at) WHERE (data->>'agentPurchase') IS NOT NULL;
  END IF;
END $$;
