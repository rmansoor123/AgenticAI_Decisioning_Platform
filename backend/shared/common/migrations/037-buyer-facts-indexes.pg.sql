-- 037 (Postgres): buyer risk B2 — indexes for the reads by key of services/buyer-risk/facts. No table and no row changes. Idempotent.
-- Writes to a table wait while its index is made. How to take it back: see 037-buyer-facts-indexes.js. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/037-buyer-facts-indexes.pg.sql
CREATE INDEX IF NOT EXISTS idx_transactions_buyer ON transactions ((data->>'buyerId'), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_order ON transactions ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_transactions_original ON transactions ((data->>'originalTransactionId'));
CREATE INDEX IF NOT EXISTS idx_shipments_order ON shipments ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_shipments_transaction ON shipments ((data->>'transactionId'));
CREATE INDEX IF NOT EXISTS idx_returns_order ON returns ((data->>'orderId'));
CREATE INDEX IF NOT EXISTS idx_returns_transaction ON returns ((data->>'transactionId'));
CREATE INDEX IF NOT EXISTS idx_returns_buyer ON returns ((data->>'buyerId'), created_at DESC);
