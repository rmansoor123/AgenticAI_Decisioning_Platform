// backend/services/payments/agent/review-context.js
/**
 * What the grey-zone agent may see (plan P2 ruling 13): features, reasons and coarse context only. The context is built
 * from two bounded database-factory reads (the stored checkout and score) and the raw counts captured at scoring time (in
 * memory, never stored). Only vocabulary values and buckets survive: no checkout, account, merchant, card, device, IP, BIN,
 * address or run value. The bounded tools read the current review's context through AsyncLocalStorage.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RESALE_CLASSES, CARD_TYPES, NETWORK_TYPES, CHANNELS } from '../../../agents/core/payment-risk/vocabulary.js';
import { accountAgeDays, FEATURE_IDS, SHIP_BILL_KINDS, BIN_IP_COUNTRY_KINDS } from '../../../agents/core/payment-risk/features.js';
import { storedShipKind } from '../stores.js';

export const PAYMENTS_GREY_REVIEW_TYPE = 'payments_grey_review';
export const REVIEW_COUNT_FEATURES = Object.freeze(['card_velocity_h1', 'card_devices_d7', 'device_cards_h24', 'ip_cards_h1', 'bin_small_m15', 'small_device_h1', 'declines_device_h24', 'declines_card_h24', 'three_ds_failed_card_d7', 'ship_accounts_d30']);
export const REVIEW_CATEGORY_FEATURES = Object.freeze({ bin_ip_country: BIN_IP_COUNTRY_KINDS, ship_bill_mismatch: SHIP_BILL_KINDS, card_type: CARD_TYPES });
const MAX_COUNT = 10000;
const oneOf = (v, list) => (list.includes(v) ? v : null);

const als = new AsyncLocalStorage();
export const runWithReview = (ctx, fn) => als.run(ctx, fn);
export const currentReview = () => als.getStore() ?? null;

/** Count features as bounded non-negative integers (null when absent) plus three category features from their vocabulary. */
export function pickReviewRaw(raw) {
  const out = {};
  for (const id of REVIEW_COUNT_FEATURES) { const v = raw?.[id]; out[id] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), MAX_COUNT) : null; }
  for (const [id, list] of Object.entries(REVIEW_CATEGORY_FEATURES)) out[id] = oneOf(raw?.[id], list);
  return out;
}

export function amountBand(a) {
  if (!(typeof a === 'number' && Number.isFinite(a))) return null;
  return a < 5 ? 'under_5' : a < 25 ? '5_to_25' : a < 100 ? '25_to_100' : a < 500 ? '100_to_500' : '500_plus';
}
export function accountAgeBand(days) {
  if (!(typeof days === 'number' && Number.isFinite(days) && days >= 0)) return null;
  return days < 1 ? 'under_1d' : days < 30 ? '1_to_30d' : days < 365 ? '30_to_365d' : '365d_plus';
}

/** null unless the checkout is committed and its stored deterministic band is still grey. */
export async function buildReviewContext({ checkouts, scores, checkoutId, raw }) {
  const [c, s] = await Promise.all([checkouts.get(checkoutId), scores.get(checkoutId)]);
  if (!c?.eventId || !s || s.band !== 'grey') return null;
  return Object.freeze({
    checkoutId,   // for log lines only; never part of the agent input or a tool result
    score: Number.isFinite(s.value) ? s.value : null, band: s.band,
    factors: (s.factors || []).map(f => f?.feature).filter(f => FEATURE_IDS.includes(f)).slice(0, 5),
    amountBand: amountBand(c.amount), resaleClass: oneOf(c.resaleClass, RESALE_CLASSES), cardType: oneOf(c.cardType, CARD_TYPES),
    networkType: oneOf(c.networkType, NETWORK_TYPES), shipKind: oneOf(storedShipKind(c), SHIP_BILL_KINDS),
    accountAgeBand: accountAgeBand(accountAgeDays(c.accountCreatedAt, c.ts)), channel: oneOf(c.channel, CHANNELS),
    counts: Object.freeze(pickReviewRaw(raw))
  });
}

export function reviewInput(ctx) {
  return { type: PAYMENTS_GREY_REVIEW_TYPE, score: ctx.score, band: ctx.band, factors: [...ctx.factors], amountBand: ctx.amountBand, resaleClass: ctx.resaleClass, cardType: ctx.cardType, networkType: ctx.networkType, shipKind: ctx.shipKind, accountAgeBand: ctx.accountAgeBand, channel: ctx.channel };
}
