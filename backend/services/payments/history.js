// backend/services/payments/history.js — the core history interface (payment-risk/context.js) over pay_checkouts. Maps the
// stored buyerId to the core's accountId; the linkage source is injected (ato-linkage.js in production, null offline).
import { PRIOR_FIELDS } from './stores.js';

// A17: the core receives canonical toISOString() text whatever valid ISO form is STORED; an unparseable ts is dropped.
// Deliberately lenient (stored rows, not input): the strict instant grammar for incoming events is defined once in the core
// (agents/core/payment-risk/event-schema.js TS_RE / canonTs), and ingestion stores only what that grammar accepted.
const canonStoredTs = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const toCoreRow = (r) => ({ ts: canonStoredTs(r.ts), checkoutId: r.checkoutId, accountId: r.buyerId, cardFingerprint: r.cardFingerprint, deviceKey: r.deviceKey, ipKey: r.ipKey, bin: r.bin, shippingHash: r.shippingHash, amount: r.amount, issuer: r.issuer ?? null });

export class CheckoutHistory {
  constructor({ checkouts, linkage = null }) { this.checkouts = checkouts; this.linkageSource = linkage; }
  async listPrior({ by, key, sinceIso, untilIso, cap }) {
    const field = PRIOR_FIELDS[by];
    if (!field) throw new Error(`unknown history key: ${by}`);
    const { rows, truncated } = await this.checkouts.listPrior({ field, key, sinceIso, untilIso, cap });
    return { rows: rows.map(toCoreRow).filter(r => r.ts !== null), truncated };
  }
  async linkage({ ip, ts }) { return this.linkageSource ? this.linkageSource.check({ ip, ts }) : null; }
}
