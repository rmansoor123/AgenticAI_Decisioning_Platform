// backend/services/payments/api.js
/**
 * /api/payments/risk (plan P1 ruling 17, R8). Open: /status (whitelisted) and /overview (counts only, TTL single-flight
 * cache; P3 adds dispute and loss counts, never an id or amount). Admin read token: /checkouts (masked: the buyer id as BYR-…WXYZ, last 4 behind dots; never the card token,
 * fingerprint, BIN, address hashes, device or IP keys). Strict query validation (fixed 400 messages; raw input never
 * echoed); errors answer with a code only. Read-only: nothing here changes a row, a policy or a control. No WS event.
 * K2: a checkout made by an agent also has `agentTrust` (codes and numbers); no other row has the key.
 * P4: open /status.model (whitelisted counts and codes) and admin GET /model/drift (PSI report; 503 model_off when off);
 * open /status.campaigns (the ingestion intelligence hook, its velocity counters and the campaign graph service: counts and codes only);
 * open /overview.intelligence (model band and campaign COUNTS only; null on error, intelligenceMigrationRequired without 029).
 */
import express from 'express';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { createSingleFlightCache } from '../ato/api.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { accountAgeDays } from '../../agents/core/payment-risk/features.js';
import { LIFECYCLE } from '../../agents/core/safety/constants.js';
import { errorCode } from './constants.js';
import { isMissingPaymentsTable, isMissingPreventionTable, isMissingDisputeTable, isMissingIntelligenceTable } from './tables.js';
import { ActionStore, HoldStore } from './action-store.js';
import { PAYMENTS_POLICY_IDS } from './policies/payments-pack.js';
import { CheckoutStore, ScoreStore, storedShipKind } from './stores.js';
import { maskBuyerId, maskLast4 } from './mask.js';
import { summarizeScores, summarizeCheckouts, summarizeActions } from './overview.js';
import { DisputeStore, LossStore } from './disputes/stores.js';
import { summarizeDisputesOpen } from './disputes/overview.js';
import { REASONS } from './disputes/reasons.js';
import { CampaignStore } from './campaigns/store.js';
import { summarizeIntelligence } from './intelligence/overview.js';
import { INGESTION_STATUS_KEYS, PREVENTION_STATUS_KEYS, REVIEW_STATUS_KEYS, DISPUTES_STATUS_KEYS, DRAFTER_STATUS_KEYS, MODEL_STATUS_KEYS, CAMPAIGNS_STATUS_KEYS, componentStatus } from './status-view.js';

/** Plan P4 ruling 13: the open campaigns component is the hook's status merged with the graph service's (both whitelisted). */
const campaignsLive = (rt) => (rt?.intelligence ? { status: () => ({ ...rt.intelligence.status(), ...(rt.campaigns?.status?.() ?? {}) }) } : null);

export const MAX_HOURS = 720;
export const OVERVIEW_TTL_MS = 20000;
export const CHECKOUTS_PAGE_MAX = 200;
/** /overview windows snap UP to one of these, so the open route has five cache keys, not 720 (read amplification bound). */
export const OVERVIEW_HOURS = Object.freeze([1, 6, 24, 168, 720]);
const snapHours = (h) => OVERVIEW_HOURS.find(x => x >= h) ?? MAX_HOURS;
const MAX_OFFSET = 10000;
/** Final fix M4: the code-only marker of a checkout row whose pay_actions read failed. */
export const ACTIONS_READ_FAILED = 'actions_read_failed';
// Plan P3 amendment A3: one definition of the window bound, the query validators, the 400 error class and the error-code
// sanitiser, shared with disputes/api.js (which imports them from here).
export const WINDOW_SCAN = 20000;
export const sinceOf = (hours, nowMs) => new Date(nowMs - hours * 3600e3).toISOString();
export const safeCode = (err) => errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_');

/** A request the route refuses with 400 and a fixed message (raw input never echoed). */
export class BadQuery extends Error {}
export function intParam(q, name, dflt, min, max) {
  const v = q[name];
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new BadQuery(`invalid ${name}: expected an integer ${min}..${max}`);
  return n;
}
export function enumParam(q, name, allowed) {
  const v = q[name];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new BadQuery(`invalid ${name}: expected one of the documented values`);
  return v;
}

export const checkoutView = (c, s) => ({
  checkoutId: c.checkoutId, ts: c.ts, merchantId: c.merchantId, buyer: maskBuyerId(c.buyerId),
  accountAgeDays: accountAgeDays(c.accountCreatedAt, c.ts),
  card: { brand: c.cardBrand ?? null, type: c.cardType ?? null, country: c.cardCountry ?? null, last4: maskLast4(c.last4) },
  amount: c.amount, currency: c.currency, itemCount: c.itemCount, resaleClass: c.resaleClass, channel: c.channel,
  billingCountry: c.billingCountry, shippingCountry: c.shippingCountry, shipping: storedShipKind(c), ipCountry: c.ipCountry ?? null, networkType: c.networkType ?? null,
  score: s ? { value: s.value, band: s.band, factors: (s.factors || []).slice(0, 4).map(f => ({ feature: f.feature, points: f.points })), floors: [...(s.floors || [])], weightsVersion: s.weightsVersion, inputsUnavailable: [...(s.inputsUnavailable || [])] } : null,
  issuer: c.issuer ? { decision: c.issuer.decision, responseCode: c.issuer.responseCode, threeDS: c.issuer.threeDS, liabilityShift: c.issuer.liabilityShift } : null,
  runId: c.runId ?? null, simulated: c.simulated === true
});

/** Admin view of one action row (ruling 21): codes, amounts and hold kinds/expiry only; never the hold target, any id or a value. */
export const actionView = (a) => ({
  policyId: a.policyId, action: a.action, outcome: a.outcome, mode: a.mode, basis: a.basis, band: a.band,
  carrier: a.liability?.carrier ?? null, amountAtRisk: Number.isFinite(a.amountAtRisk) ? a.amountAtRisk : null, preventionState: a.preventionState ?? null,
  holds: (a.holds || []).map(h => ({ kind: h.kind, expiresAt: h.expiresAt })), heldBy: (a.heldBy || []).map(h => ({ kind: h.kind })), reasonCodes: [...(a.reasonCodes || [])]
});
/** The trust result behind an agent checkout's score (plan K2): codes and numbers only. Its factors come after the four shown, so
 *  this says why a score was raised; `baseValue` and `baseBand` are those before the raise. */
export const agentTrustView = (t) => ({ result: t.result, hijackLevel: t.hijackLevel, operatorStanding: t.operatorStanding, codes: [...(t.codes || [])], baseValue: t.baseValue, baseBand: t.baseBand });
export const agentView = (g) => (g ? { version: g.version, status: g.status, verdict: g.verdict ?? null, escalated: g.escalated === true, band: g.band ?? null, raised: g.raised === true } : null);

function policyModes(getRegistry) {
  let reg = null;
  try { reg = getRegistry?.() ?? null; } catch { reg = null; }
  return Object.fromEntries(Object.values(PAYMENTS_POLICY_IDS).map(id => { let m = null; try { m = reg?.get(id)?.mode ?? null; } catch { m = null; } return [id, LIFECYCLE.includes(m) ? m : null]; }));
}

export function createPaymentsRiskRouter({ getDb, getRuntime, getRegistry = () => null, adminRead = requireSafetyAdminRead(), now = Date.now, overviewTtlMs = OVERVIEW_TTL_MS }) {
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
    res.json({ success: true, data: {
      ingestion: componentStatus(rt?.ingestionStatus, rt?.ingestion, INGESTION_STATUS_KEYS),
      prevention: componentStatus(rt?.preventionStatus, rt?.prevention, PREVENTION_STATUS_KEYS),
      review: componentStatus(rt?.reviewStatus, rt?.prevention?.reviewer ?? null, REVIEW_STATUS_KEYS),
      disputes: componentStatus(rt?.disputesStatus, rt?.disputes ?? null, DISPUTES_STATUS_KEYS),
      drafter: componentStatus(rt?.drafterStatus, rt?.disputes?.drafter ?? null, DRAFTER_STATUS_KEYS),
      model: componentStatus(rt?.modelStatus, rt?.model ?? null, MODEL_STATUS_KEYS),
      campaigns: componentStatus(rt?.campaignsStatus, campaignsLive(rt), CAMPAIGNS_STATUS_KEYS)
    } });
  });

  router.get('/overview', async (req, res) => {
    try {
      const hours = snapHours(intParam(req.query, 'hours', 24, 1, MAX_HOURS));
      const data = await cache.get(hours, async () => {
        const since = sinceOf(hours, now());
        const [s, c] = await Promise.all([scores().listWindow({ sinceIso: since, limit: WINDOW_SCAN }), checkouts().listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
        let prevention = null;
        let preventionMigrationRequired = false;
        try {
          const [a, h] = await Promise.all([new ActionStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN }), new HoldStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
          prevention = { ...summarizeActions(a.actions, h.holds, { truncated: a.truncated, holdsTruncated: h.truncated }), policyModes: policyModes(getRegistry) };
        } catch (err) {
          preventionMigrationRequired = isMissingPreventionTable(err);   // any other error: prevention null, never a 500
        }
        // Plan P3 ruling 13: dispute and loss COUNTS only (no id, no amount); amounts are on the admin losses routes.
        let disputes = null;
        let disputesMigrationRequired = false;
        try {
          const [dw, lw] = await Promise.all([new DisputeStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN }), new LossStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
          disputes = summarizeDisputesOpen({ disputes: dw.disputes, losses: lw.losses, nowMs: now(), escalateDays: REASONS.escalateDays, truncated: dw.truncated || lw.truncated });
        } catch (err) {
          disputesMigrationRequired = isMissingDisputeTable(err);   // any other error: disputes null, never a 500
        }
        // Plan P4 (R8): model and campaign COUNTS only; any error degrades to null, a missing 029 table is flagged.
        let intelligence = null;
        let intelligenceMigrationRequired = false;
        try {
          const store = new CampaignStore({ getDb });
          const [active, closed] = await Promise.all([store.listActive(), store.listClosedSince(new Date(now() - 24 * 3600e3).toISOString())]);
          intelligence = summarizeIntelligence({ scores: s.scores, active, closed24h: closed, truncated: s.truncated });
        } catch (err) {
          intelligenceMigrationRequired = isMissingIntelligenceTable(err);   // any other error: intelligence null, never a 500
        }
        return {
          hours, since, scores: summarizeScores(s.scores, { truncated: s.truncated }), checkouts: summarizeCheckouts(c.checkouts, { truncated: c.truncated }),
          prevention, ...(preventionMigrationRequired ? { preventionMigrationRequired: true } : {}),
          disputes, ...(disputesMigrationRequired ? { disputesMigrationRequired: true } : {}),
          intelligence, ...(intelligenceMigrationRequired ? { intelligenceMigrationRequired: true } : {})
        };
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
      // Final fix M4: a pay_actions read error degrades that row only (actions null + a code-only marker), never the page;
      // a missing 027 table keeps its plain null.
      const actionsOf = async (id) => {
        try { return { actions: (await new ActionStore({ getDb }).listByCheckout(id)).map(actionView) }; } catch (err) { return isMissingPreventionTable(err) ? { actions: null } : { actions: null, actionsError: ACTIONS_READ_FAILED }; }
      };
      const out = [];
      for (const [c, s] of rows) { if (c && c.ts) out.push({ ...checkoutView(c, s), ...(await actionsOf(c.checkoutId)), agent: agentView(s?.agent), ...(s?.agentTrust ? { agentTrust: agentTrustView(s.agentTrust) } : {}) }); }
      res.json({ success: true, data: { hours, band, limit, offset, truncated, checkouts: out } });
    } catch (err) { fail(res, err); }
  });

  // Plan P4 ruling 10: PSI per feature and for the score over the in-memory window (admin read; no id, no vector).
  router.get('/model/drift', adminRead, (_req, res) => {
    const rt = getRuntime?.() || null;
    if (!rt?.model) return res.status(503).json({ success: false, error: 'model_off', reason: safeCode({ code: rt?.modelStatus?.reason ?? 'not_started' }) });
    try { res.json({ success: true, data: rt.model.drift() }); } catch (err) { res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` }); }
  });

  return router;
}
