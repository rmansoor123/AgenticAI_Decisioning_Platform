// backend/services/buyer-risk/facts/sources.js — the only place that reads tables. Every read is by key and limited, has a time limit of
// its own, and is never stored. Postgres only: the other backends swallow errors and answer with nothing or with unfiltered rows, which
// would read as "none". Tables of labels (ground truth) are not in the list and must not be added.
import { getDbBackendType } from '../../../shared/common/database-factory.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { idOf, pastTimeOf, spellingsOf } from './read.js';

export const TIMEOUT_MS = 2000;
/** For all reads of one call together, because the search for an order asks several times. */
export const TOTAL_MS = 6000;
/** Queries of this process at a time. db_ops cannot cancel one, so a query that was given up still holds a connection of the pool that the
 *  whole platform shares (20): it counts until it really ends. Beyond the limit a read is not made. One buyer and one return take 9. */
export const MAX_OPEN = 10;
let open = 0;
export const openReads = () => open;

/** Without `key` the key of the table is asked. spelled: other spellings of the number are asked for too. index: what the query needs to be quick; 037 makes those that no earlier migration has. */
export const QUERIES = Object.freeze({
  transactions: { table: 'transactions', spelled: true, limit: 50, index: 'transactions_pkey' },
  transactionsOfOrder: { table: 'transactions', key: 'orderId', spelled: true, limit: 50, index: 'idx_transactions_order' },
  transactionsAbout: { table: 'transactions', key: 'originalTransactionId', spelled: true, limit: 50, index: 'idx_transactions_original' },
  transactionsOfBuyer: { table: 'transactions', key: 'buyerId', spelled: true, limit: 500, index: 'idx_transactions_buyer' },
  shipmentsOfOrder: { table: 'shipments', key: 'orderId', spelled: true, limit: 50, index: 'idx_shipments_order' },
  shipmentsOfTransaction: { table: 'shipments', key: 'transactionId', spelled: true, limit: 50, index: 'idx_shipments_transaction' },
  returnsOfOrder: { table: 'returns', key: 'orderId', spelled: true, limit: 50, index: 'idx_returns_order' },
  returnsOfTransaction: { table: 'returns', key: 'transactionId', spelled: true, limit: 50, index: 'idx_returns_transaction' },
  returnsOfBuyer: { table: 'returns', key: 'buyerId', spelled: true, limit: 500, index: 'idx_returns_buyer' },
  checkoutsOfBuyer: { table: 'pay_checkouts', key: 'buyerId', spelled: true, limit: 200, index: 'idx_pay_checkouts_buyer_ts' },
  disputesOfCheckouts: { table: 'pay_disputes', key: 'checkoutId', limit: 1000, index: 'idx_pay_disputes_checkout' },
  lossesOfCheckouts: { table: 'pay_losses', key: 'checkoutId', limit: 1000, index: 'idx_pay_losses_checkout' },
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
/** A list that was not read to its end is not read: nothing can be said from what is missing in it. */
export const cutShort = (source) => ({ ...missing('unavailable', 'cut_off', source), cutOff: true });
const LATE = Symbol('late');

export function createSources({ db, now, isPostgres = () => getDbBackendType() === 'postgres', timeoutMs = TIMEOUT_MS, totalMs = TOTAL_MS }) {
  const end = performance.now() + totalMs;
  let over = false;   // a timer can end a moment before the clock says so
  async function inTime(ask) {
    const left = end - performance.now();
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => { over ||= left <= timeoutMs; resolve(LATE); }, Math.min(timeoutMs, left)); });
    open++;
    const asked = Promise.resolve().then(ask).finally(() => { open--; });
    try { return await Promise.race([asked, late]); } finally { clearTimeout(timer); }
  }
  const rowOf = (table, row) => {
    const data = rowData(row);
    if (!data || typeof data !== 'object') throw new Error('row_unreadable');
    return { table, id: row[TABLES[table].pk], data, at: pastTimeOf(TABLES[table].at(data), now()), simulated: isSimulated(table, data) };
  };

  /** -> { ok: true, rows, otherSpelling, cutOff } or missing(...). `ids`: a list.
   *  otherSpelling: rows whose number differs from every one asked for in capital letters; they are not among `rows`. */
  async function read(name, ids) {
    const { table, key, limit, spelled = false } = QUERIES[name];
    const fail = (reason) => missing('unavailable', reason, table);
    if (!ids.length) return { ok: true, rows: [], otherSpelling: [], cutOff: false, source: table };
    if (!isPostgres()) return fail('not_postgres');
    if (over || performance.now() >= end) return fail('out_of_time');
    if (open >= MAX_OPEN) return fail('busy');
    try {
      const values = spelled ? [...new Set(ids.flatMap(spellingsOf))] : ids;
      const column = key ? `data->>'${key}'` : TABLES[table].pk;
      const where = `${column} IN (${values.map(() => '?').join(', ')})`;
      const found = await inTime(() => db.query(table, where, values, limit + 1));
      if (found === LATE) return fail('source_timeout');
      const rows = found.map(r => rowOf(table, r));
      const idIn = (r) => idOf(key ? r.data[key] : r.id);
      const asked = new Set(values);
      // A row that was not asked for means that the filter did not work: then nothing of the answer can be trusted.
      if (!rows.every(r => asked.has(idIn(r)))) return fail('source_failed');
      const exact = new Set(ids);
      const read = rows.slice(0, limit);
      return { ok: true, rows: read.filter(r => exact.has(idIn(r))), otherSpelling: read.filter(r => !exact.has(idIn(r))), cutOff: rows.length > limit, source: table };
    } catch {
      return fail('source_failed');   // the error itself could hold values
    }
  }
  return { read };
}
