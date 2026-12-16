// backend/services/payments/api.js
/**
 * /api/payments/risk (plan P1 ruling 17, R8). Open: /status (whitelisted) and /overview (counts only, TTL single-flight
 * cache). Admin read token: /checkouts (masked: the buyer id as BYR-…WXYZ, last 4 behind dots; never the card token,
 * fingerprint, BIN, address hashes, device or IP keys). Strict query validation (fixed 400 messages; raw input never
 * echoed); errors answer with a code only. Read-only: nothing here changes a row, a policy or a control. No WS event.
 */
import express from 'express';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { createSingleFlightCache } from '../ato/api.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { errorCode } from './constants.js';
import { isMissingPaymentsTable } from './tables.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { maskBuyerId, maskLast4 } from './mask.js';
import { summarizeScores, summarizeCheckouts } from './overview.js';
import { INGESTION_STATUS_KEYS, componentStatus } from './status-view.js';

export const MAX_HOURS = 720;
export const OVERVIEW_TTL_MS = 20000;
export const CHECKOUTS_PAGE_MAX = 200;
/** /overview windows snap UP to one of these, so the open route has five cache keys, not 720 (read amplification bound). */
export const OVERVIEW_HOURS = Object.freeze([1, 6, 24, 168, 720]);
const snapHours = (h) => OVERVIEW_HOURS.find(x => x >= h) ?? MAX_HOURS;
const MAX_OFFSET = 10000;
const WINDOW_SCAN = 20000;
const sinceOf = (hours, nowMs) => new Date(nowMs - hours * 3600e3).toISOString();
const safeCode = (err) => errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_');

class BadQuery extends Error {}
function intParam(q, name, dflt, min, max) {
  const v = q[name];
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new BadQuery(`invalid ${name}: expected an integer ${min}..${max}`);
  return n;
}
function enumParam(q, name, allowed) {
  const v = q[name];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new BadQuery(`invalid ${name}: expected one of the documented values`);
  return v;
}

const shipKind = (c) => (!c.billingHash || !c.shippingHash ? null : c.billingHash === c.shippingHash ? 'none' : c.billingCountry === c.shippingCountry ? 'same_country' : 'cross_border');
export const checkoutView = (c, s) => ({
  checkoutId: c.checkoutId, ts: c.ts, merchantId: c.merchantId, buyer: maskBuyerId(c.buyerId),
  accountAgeDays: Number.isFinite(Date.parse(c.accountCreatedAt)) ? Math.max(0, Math.floor((Date.parse(c.ts) - Date.parse(c.accountCreatedAt)) / 86400e3)) : null,
  card: { brand: c.cardBrand ?? null, type: c.cardType ?? null, country: c.cardCountry ?? null, last4: maskLast4(c.last4) },
  amount: c.amount, currency: c.currency, itemCount: c.itemCount, resaleClass: c.resaleClass, channel: c.channel,
  billingCountry: c.billingCountry, shippingCountry: c.shippingCountry, shipping: shipKind(c), ipCountry: c.ipCountry ?? null, networkType: c.networkType ?? null,
  score: s ? { value: s.value, band: s.band, factors: (s.factors || []).slice(0, 4).map(f => ({ feature: f.feature, points: f.points })), floors: [...(s.floors || [])], weightsVersion: s.weightsVersion, inputsUnavailable: [...(s.inputsUnavailable || [])] } : null,
  issuer: c.issuer ? { decision: c.issuer.decision, responseCode: c.issuer.responseCode, threeDS: c.issuer.threeDS, liabilityShift: c.issuer.liabilityShift } : null,
  runId: c.runId ?? null, simulated: c.simulated === true
});

export function createPaymentsRiskRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now, overviewTtlMs = OVERVIEW_TTL_MS }) {
  const router = express.Router();
  const cache = createSingleFlightCache({ ttlMs: overviewTtlMs, now });
  const checkouts = () => new CheckoutStore({ getDb });
  const scores = () => new ScoreStore({ getDb });
  const fail = (res, err) => {
    if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
    if (isMissingPaymentsTable(err)) return res.status(503).json({ success: false, error: 'Payments tables missing: apply migration 026', migrationRequired: true });
    return res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` });
  };

  router.get('/status', (_req, res) => {
    const rt = getRuntime?.() || null;
    res.json({ success: true, data: { ingestion: componentStatus(rt?.ingestionStatus, rt?.ingestion, INGESTION_STATUS_KEYS) } });
  });

  router.get('/overview', async (req, res) => {
    try {
      const hours = snapHours(intParam(req.query, 'hours', 24, 1, MAX_HOURS));
      const data = await cache.get(hours, async () => {
        const since = sinceOf(hours, now());
        const [s, c] = await Promise.all([scores().listWindow({ sinceIso: since, limit: WINDOW_SCAN }), checkouts().listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
        return { hours, since, scores: summarizeScores(s.scores, { truncated: s.truncated }), checkouts: summarizeCheckouts(c.checkouts, { truncated: c.truncated }) };
      });
      res.json({ success: true, data });
    } catch (err) { fail(res, err); }
  });

  router.get('/checkouts', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const band = enumParam(req.query, 'band', BANDS);
      const limit = intParam(req.query, 'limit', 50, 1, CHECKOUTS_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const since = sinceOf(hours, now());
      let rows;
      let truncated;
      if (band) {
        const w = await scores().listWindow({ sinceIso: since, band, limit: offset + limit });
        truncated = w.truncated;
        const page = w.scores.slice(offset, offset + limit);
        rows = await Promise.all(page.map(async s => [await checkouts().get(s.checkoutId), s]));
      } else {
        const w = await checkouts().listWindow({ sinceIso: since, limit: offset + limit });
        truncated = w.truncated;
        const page = w.checkouts.slice(offset, offset + limit);
        rows = await Promise.all(page.map(async c => [c, await scores().get(c.checkoutId)]));
      }
      res.json({ success: true, data: { hours, band, limit, offset, truncated, checkouts: rows.filter(([c]) => c && c.ts).map(([c, s]) => checkoutView(c, s)) } });
    } catch (err) { fail(res, err); }
  });

  return router;
}
