// backend/services/payments/intelligence/api.js
/**
 * Payments P4 intelligence routes (plan P4 rulings 14, 28; R8). Admin read token: campaigns (list, detail, graph). Infra keys
 * leave only as 16-character prefixes (`pis_` + 12 letters); members likewise; checkout ids are shown in the admin detail only.
 * The graph is derived on demand from the campaign's stored checkouts (at most 100 getById reads) with the runtime's hasher:
 * links member prefix -> infrastructure prefix for the campaign's own infrastructure only. Open: stored report files
 * (whitelisted fields; benchmark list + detail, held-out / calibration evaluation list + detail). A missing report answers an
 * empty list or 404; a missing migration 029 answers 503 migrationRequired. Errors are codes; no WebSocket event; read-only.
 */
import express from 'express';
import { CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { intParam, enumParam, sinceOf, safeCode, BadQuery, MAX_HOURS } from '../api.js';
import { isMissingIntelligenceTable, isMissingPaymentsTable } from '../tables.js';
import { CheckoutStore } from '../stores.js';
import { CampaignStore, CAMPAIGN_STATUSES } from '../campaigns/store.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { listReports, readReport, reportFileFor, BENCHMARK_REPORT_FILES, INTELLIGENCE_REPORT_FILES, REPORTS_DIR } from './benchmark-reports.js';

export const CAMPAIGNS_PAGE_MAX = 200;
export const CAMPAIGNS_MAX_OFFSET = 300;
export const GRAPH_MAX_CHECKOUTS = 100;
export const GRAPH_MAX_LINKS = 500;

/** The 16-character prefix (`pi<k>_` + 12 letters) of a keyed infrastructure key; anything else is null (never echoed). */
export const keyPrefix = (key) => (typeof key === 'string' && infraKindOf(key) ? key.slice(0, 16) : null);
const infraView = (i) => ({ kind: i?.kind ?? null, prefix: keyPrefix(i?.key) });
const count = (n) => (Number.isFinite(n) ? n : 0);
export const campaignView = (c) => ({
  campaignId: c.campaignId, status: c.status, closedReason: c.closedReason ?? null, supersededBy: c.supersededBy ?? null, version: c.version,
  memberCount: count(c.memberCount), checkoutCount: count(c.checkoutCount), seedKinds: [...(c.seedKinds || [])], infrastructure: (c.infrastructure || []).map(infraView),
  firstSeenAt: c.firstSeenAt, lastSeenAt: c.lastSeenAt, detectedAt: c.detectedAt, simulated: c.simulated === true
});
export const campaignDetailView = (c) => ({ ...campaignView(c), members: (c.members || []).map(m => keyPrefix(m?.key)).filter(Boolean), checkoutIds: (c.checkouts || []).map(x => x?.checkoutId).filter(x => typeof x === 'string'), runIds: [...(c.runIds || [])] });

export function createPaymentsIntelligenceRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now, reportsDir = REPORTS_DIR }) {
  const router = express.Router();
  const store = () => new CampaignStore({ getDb });
  const fail = (res, err) => {
    if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
    if (isMissingIntelligenceTable(err)) return res.status(503).json({ success: false, error: 'Payments campaigns table missing: apply migration 029', migrationRequired: true });
    if (isMissingPaymentsTable(err)) return res.status(503).json({ success: false, error: 'Payments tables missing: apply migration 026', migrationRequired: true });
    return res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` });
  };
  const idOf = (req) => { if (!CAMPAIGN_ID_RE.test(String(req.params.campaignId))) throw new BadQuery('invalid campaignId'); return req.params.campaignId; };
  const hasherOf = () => { try { return getRuntime?.()?.intelligence?.hasher ?? null; } catch { return null; } };

  router.get('/campaigns', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const status = enumParam(req.query, 'status', CAMPAIGN_STATUSES);
      const limit = intParam(req.query, 'limit', 50, 1, CAMPAIGNS_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, CAMPAIGNS_MAX_OFFSET);
      const { campaigns, truncated } = await store().listSince({ sinceIso: sinceOf(hours, now()), status, limit: Math.min(500, offset + limit) });
      res.json({ success: true, data: { hours, status, limit, offset, truncated, campaigns: campaigns.slice(offset, offset + limit).map(campaignView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/campaigns/:campaignId', adminRead, async (req, res) => {
    try {
      const c = await store().get(idOf(req));
      if (!c) return res.status(404).json({ success: false, error: 'campaign_not_found' });
      res.json({ success: true, data: campaignDetailView(c) });
    } catch (err) { fail(res, err); }
  });

  router.get('/campaigns/:campaignId/graph', adminRead, async (req, res) => {
    try {
      const c = await store().get(idOf(req));
      if (!c) return res.status(404).json({ success: false, error: 'campaign_not_found' });
      const hasher = hasherOf();
      if (!hasher) return res.status(503).json({ success: false, error: 'campaigns_off' });
      const infra = new Set((c.infrastructure || []).map(i => i?.key).filter(k => keyPrefix(k)));
      const members = new Set((c.members || []).map(m => m?.key).filter(k => keyPrefix(k)));
      const checkouts = new CheckoutStore({ getDb });
      const links = new Map();
      for (const x of (c.checkouts || []).slice(0, GRAPH_MAX_CHECKOUTS)) {
        const row = await checkouts.get(x?.checkoutId);
        if (!row) continue;
        const k = infraKeysOf(hasher, storedKeySource(row));
        if (!members.has(k.account)) continue;
        for (const v of Object.values(k)) if (v && infra.has(v)) links.set(`${k.account}|${v}`, { member: keyPrefix(k.account), infra: keyPrefix(v) });
      }
      res.json({ success: true, data: {
        nodes: [...[...members].map(m => ({ id: keyPrefix(m), kind: 'account' })), ...(c.infrastructure || []).filter(i => infra.has(i?.key)).map(i => ({ id: keyPrefix(i.key), kind: i.kind }))],
        links: [...links.values()].slice(0, GRAPH_MAX_LINKS)
      } });
    } catch (err) { fail(res, err); }
  });

  const listRoute = (dir, files) => (_req, res) => {
    try { res.json({ success: true, data: { reports: listReports(dir, files) } }); } catch (err) { fail(res, err); }
  };
  const readRoute = (dir, files, param) => (req, res) => {
    const name = reportFileFor(files, String(req.params[param]));
    const r = name ? readReport(dir, name) : null;
    if (!r) return res.status(404).json({ success: false, error: 'report_not_found' });
    res.json({ success: true, data: r });
  };
  router.get('/benchmark/reports', listRoute(reportsDir.benchmark, BENCHMARK_REPORT_FILES));
  router.get('/benchmark/reports/:config', readRoute(reportsDir.benchmark, BENCHMARK_REPORT_FILES, 'config'));
  router.get('/evaluation/reports', listRoute(reportsDir.intelligence, INTELLIGENCE_REPORT_FILES));
  router.get('/evaluation/reports/:key', readRoute(reportsDir.intelligence, INTELLIGENCE_REPORT_FILES, 'key'));

  return router;
}
