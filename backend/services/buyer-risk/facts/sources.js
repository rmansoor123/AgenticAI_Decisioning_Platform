// backend/services/buyer-risk/facts/sources.js — the only place that reads tables. Every read is by key and limited, has a time limit of
// its own, and is never stored. Postgres only: the other backends swallow errors and answer with nothing or with unfiltered rows, which
// would read as "none". Tables of labels (ground truth) are not in the list and must not be added.
import { getDbBackendType } from '../../../shared/common/database-factory.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { idOf, pastTimeOf } from './read.js';

export const TIMEOUT_MS = 2000;
/** Queries of this process at a time. db_ops cannot cancel one, so a query that was given up still holds a connection of the pool that the
 *  whole platform shares (20): it counts until it really ends. Beyond the limit a read is not made. One buyer and one return take 9. */
export const MAX_OPEN = 10;
let open = 0;
export const openReads = () => open;

/** Without `key` the key of the table is asked. index: what the query needs to be quick; 037 makes those that no earlier migration has. */
export const QUERIES = Object.freeze({
  transactions: { table: 'transactions', many: true, limit: 50, index: 'transactions_pkey' },
  transactionsOfOrder: { table: 'transactions', key: 'orderId', many: true, limit: 50, index: 'idx_transactions_order' },
  transactionsAbout: { table: 'transactions', key: 'originalTransactionId', many: true, limit: 50, index: 'idx_transactions_original' },
  transactionsOfBuyer: { table: 'transactions', key: 'buyerId', limit: 500, index: 'idx_transactions_buyer' },
  shipmentsOfOrder: { table: 'shipments', key: 'orderId', many: true, limit: 50, index: 'idx_shipments_order' },
  shipmentsOfTransaction: { table: 'shipments', key: 'transactionId', many: true, limit: 50, index: 'idx_shipments_transaction' },
  returnsOfOrder: { table: 'returns', key: 'orderId', many: true, limit: 50, index: 'idx_returns_order' },
  returnsOfTransaction: { table: 'returns', key: 'transactionId', many: true, limit: 50, index: 'idx_returns_transaction' },
  returnsOfBuyer: { table: 'returns', key: 'buyerId', limit: 500, index: 'idx_returns_buyer' },
  checkoutsOfBuyer: { table: 'pay_checkouts', key: 'buyerId', limit: 200, index: 'idx_pay_checkouts_buyer_ts' },
  disputesOfCheckouts: { table: 'pay_disputes', key: 'checkoutId', many: true, limit: 1000, index: 'idx_pay_disputes_checkout' },
  lossesOfCheckouts: { table: 'pay_losses', key: 'checkoutId', many: true, limit: 1000, index: 'idx_pay_losses_checkout' },
});

const TABLES = {
  transactions: { pk: 'transaction_id', at: (d) => d.timestamp ?? d.createdAt },
  shipments: { pk: 'shipment_id', at: (d) => d.createdAt },
  returns: { pk: 'return_id', at: (d) => d.createdAt },
  pay_checkouts: { pk: 'checkout_id', at: (d) => d.ts },
  pay_disputes: { pk: 'dispute_id', at: (d) => d.openedAt },
  pay_losses: { pk: 'loss_id', at: (d) => d.ts },
};

/** Buyers of Payments come from a simulator: there a row counts as simulated unless it says that it is not. */
const isSimulated = (table, data) => (table.startsWith('pay_') ? data.simulated !== false : data.simulated === true);

/** Why there are no rows to rest on; the facts take answer, reason and source from here. */
export const missing = (answer, reason, source) => ({ ok: false, answer, reason, source, rows: [], cutOff: false });
const LATE = Symbol('late');

export function createSources({ db, now, isPostgres = () => getDbBackendType() === 'postgres', timeoutMs = TIMEOUT_MS }) {
  async function inTime(ask) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(LATE), timeoutMs); });
    open++;
    const asked = Promise.resolve().then(ask).finally(() => { open--; });
    try { return await Promise.race([asked, late]); } finally { clearTimeout(timer); }
  }
  const rowOf = (table, row) => {
    const data = rowData(row);
    if (!data || typeof data !== 'object') throw new Error('row_unreadable');
    return { table, id: row[TABLES[table].pk], data, at: pastTimeOf(TABLES[table].at(data), now()), simulated: isSimulated(table, data) };
  };

  /** -> { ok: true, rows, cutOff } or missing(...). `value`: an id, or a list of ids for a query with `many`. */
  async function read(name, value) {
    const { table, key, limit, many = false } = QUERIES[name];
    const fail = (reason) => missing('unavailable', reason, table);
    if (many && !value.length) return { ok: true, rows: [], cutOff: false, source: table };
    if (!isPostgres()) return fail('not_postgres');
    if (open >= MAX_OPEN) return fail('busy');
    try {
      const values = many ? value : [value];
      const column = key ? `data->>'${key}'` : TABLES[table].pk;
      const where = many ? `${column} IN (${values.map(() => '?').join(', ')})` : `${column} = ?`;
      const found = await inTime(() => db.query(table, where, values, limit + 1));
      if (found === LATE) return fail('source_timeout');
      const rows = found.map(r => rowOf(table, r));
      const asked = new Set(values);
      // A row that was not asked for means that the filter did not work: then nothing of the answer can be trusted.
      if (!rows.every(r => asked.has(key ? idOf(r.data[key]) : r.id))) return fail('source_failed');
      return { ok: true, rows: rows.slice(0, limit), cutOff: rows.length > limit, source: table };
    } catch {
      return fail('source_failed');   // the error itself could hold values
    }
  }
  return { read };
}
