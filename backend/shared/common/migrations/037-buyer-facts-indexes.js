/**
 * 037 — buyer risk B2: indexes for the reads by key of services/buyer-risk/facts (sources.js names one for each query). No table and no
 * row changes. Without it the facts are right but slow, and a source that takes too long is "unavailable". Idempotent. The Postgres twin
 * is 037-buyer-facts-indexes.pg.sql. To take it back: down() here; on Postgres drop the indexes by name.
 * [name, table, key, newest first]: the lists of a buyer are wanted from the newest on; asked for one id with `=`, Postgres can read them in this order and stop at the limit.
 */
export const INDEXES = [
  ['idx_transactions_buyer', 'transactions', 'buyerId', true],
  ['idx_transactions_order', 'transactions', 'orderId'],
  ['idx_transactions_original', 'transactions', 'originalTransactionId'],
  ['idx_shipments_order', 'shipments', 'orderId'],
  ['idx_shipments_transaction', 'shipments', 'transactionId'],
  ['idx_returns_order', 'returns', 'orderId'],
  ['idx_returns_transaction', 'returns', 'transactionId'],
  ['idx_returns_buyer', 'returns', 'buyerId', true],
];

export const up = (db) => {
  for (const [name, table, key, newest] of INDEXES) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (json_extract(data, '$.${key}')${newest ? ', created_at DESC' : ''})`);
};

export const down = (db) => {
  for (const [name] of INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
};

export default { up, down };
