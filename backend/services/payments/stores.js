// backend/services/payments/stores.js — pay_checkouts, pay_scores and pay_cards (plan P1 rulings 7, 11). Every limited read
// bounds ts in its WHERE clause (db_ops.query orders by insertion time, database-pg.js:110-119) and is re-filtered in JS.
// Issuer-only stub rows (pendingCheckout) carry no ts, so window and history reads never see them.
import { assertField, rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';
import { shipBillKind } from '../../agents/core/payment-risk/features.js';

/** Shipping vs billing of a STORED checkout row, through the core's single definition (none | same_country | cross_border | null). */
export const storedShipKind = (c) => shipBillKind({ hash: c.billingHash, country: c.billingCountry }, { hash: c.shippingHash, country: c.shippingCountry });

export const PRIOR_FIELDS = Object.freeze({ card: 'cardFingerprint', device: 'deviceKey', ip: 'ipKey', bin: 'bin', shipping: 'shippingHash', account: 'buyerId' });
const asc = (a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.checkoutId).localeCompare(String(b.checkoutId));
const desc = (a, b) => asc(b, a);
const hasTs = (r) => r && typeof r.ts === 'string';

async function windowRead(db, table, { sinceIso, untilIso = null, extra = null, limit }) {
  const where = ["data->>'ts' >= ?"];
  const params = [sinceIso];
  if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
  if (extra) { where.push(`data->>'${assertField(extra.field)}' = ?`); params.push(extra.value); }
  const rows = (await db.query(table, where.join(' AND '), params, limit + 1)).map(rowData)
    .filter(r => hasTs(r) && r.ts >= sinceIso && (!untilIso || r.ts < untilIso) && (!extra || String(r[extra.field]) === String(extra.value)))
    .sort(desc);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

export class CheckoutStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(checkoutId) { return checkoutId ? rowData(await this.getDb().getById('pay_checkouts', 'checkout_id', checkoutId)) : null; }
  async put(row) { await this.getDb().insert('pay_checkouts', 'checkout_id', row.checkoutId, row); return row; }
  async listPrior({ field, key, sinceIso, untilIso, cap }) {
    assertField(field);
    const rows = (await this.getDb().query('pay_checkouts', `data->>'${field}' = ? AND data->>'ts' >= ? AND data->>'ts' < ?`, [key, sinceIso, untilIso], cap + 1)).map(rowData)
      .filter(r => hasTs(r) && String(r[field]) === String(key) && r.ts >= sinceIso && r.ts < untilIso)
      .sort(asc);
    return { rows: rows.slice(-cap), truncated: rows.length > cap };
  }
  async listWindow({ sinceIso, untilIso = null, limit }) { const { rows, truncated } = await windowRead(this.getDb(), 'pay_checkouts', { sinceIso, untilIso, limit }); return { checkouts: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_checkouts', runId); }
}

export class ScoreStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(checkoutId) { return checkoutId ? rowData(await this.getDb().getById('pay_scores', 'checkout_id', checkoutId)) : null; }
  async put(row) { await this.getDb().insert('pay_scores', 'checkout_id', row.checkoutId, row); return row; }
  /** Plan P2 ruling 14: adds ONE key (`agent`) to the stored score; value, band, factors and versions are never touched.
   *  Final fix M3: update-only (SQL UPDATE, never an insert), so a row deleted by a run cleanup stays deleted. Returns a code:
   *  'updated' or 'missing' (no row to update). */
  async setAgent(checkoutId, agent) {
    const cur = await this.get(checkoutId);
    if (!cur) return 'missing';
    await this.getDb().update('pay_scores', 'checkout_id', checkoutId, { ...cur, agent });
    return 'updated';
  }
  async listWindow({ sinceIso, untilIso = null, band = null, limit }) { const { rows, truncated } = await windowRead(this.getDb(), 'pay_scores', { sinceIso, untilIso, extra: band ? { field: 'band', value: band } : null, limit }); return { scores: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_scores', runId); }
}

export class CardStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(cardToken) { return cardToken ? rowData(await this.getDb().getById('pay_cards', 'card_token', cardToken)) : null; }
  /** One row per token: keyed fingerprint, BIN, last 4, brand, type, issuing country; first/last seen by event time. */
  async upsert({ cardToken, fingerprint, bin, last4, brand, type, country, ts, runId, simulated }) {
    const cur = await this.get(cardToken);
    const firstSeenAt = cur?.firstSeenAt && cur.firstSeenAt < ts ? cur.firstSeenAt : ts;
    const lastSeenAt = cur?.lastSeenAt && cur.lastSeenAt > ts ? cur.lastSeenAt : ts;
    const row = { cardToken, fingerprint, bin, last4, brand, type, country, firstSeenAt, lastSeenAt, runId: cur?.runId ?? runId, simulated: simulated === true };
    await this.getDb().insert('pay_cards', 'card_token', cardToken, row);
    return row;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_cards', runId); }
}
