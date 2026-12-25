// backend/services/payments/disputes/api.js
/**
 * /api/payments/risk/disputes and /api/payments/risk/losses (spec §10 "Disputes queue and representment editor (admin)",
 * "Losses (admin)"; plan P3 R2, ruling 13; amendments A3, A7, A15, A17, A20). Reads need the admin read token and return
 * masked views. Every packet action, submission, acceptance, write-off and refund needs the admin token AND a per-reviewer
 * token (requireReviewer -> req.reviewer, the ATO-3 recovery pattern); bodies are strict (a reviewer named in the body is an
 * unknown key: 400, never used), so the acting reviewer is always the token's. Submit takes { packetVersion } only (A7).
 * The routes act through the runtime component's ONE DisputeService and ONE LossService (A17: never a private instance, so
 * the per-checkout lock is shared with the dispute service). Service errors map to their codes; nothing here posts money
 * itself. The query helpers are the single definitions in ../api.js (A3). No WebSocket event.
 */
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../../trust-safety/api/reviewer-auth.js';
import { DISPUTE_STATES } from '../../../agents/core/payment-risk/disputes.js';
import { CHECKOUT_ID_RE } from '../constants.js';
import { isMissingDisputeTable } from '../tables.js';
import { MAX_HOURS, WINDOW_SCAN, BadQuery, intParam, enumParam, sinceOf, safeCode } from '../api.js';
import { LOSS_SOURCES } from './losses.js';
import { REASONS } from './reasons.js';
import { DISPUTE_ID_RE, evidenceIdFor } from './ids.js';
import { disputeListView, disputeDetailView, lossView } from './views.js';
import { summarizeLosses } from './loss-summary.js';

export const DISPUTES_PAGE_MAX = 200;
const MAX_OFFSET = 10000;
const unavailable = () => Object.assign(new Error('disputes_unavailable'), { name: 'DisputeError', code: 'disputes_unavailable', status: 503 });

function strictBody(req, keys) {
  const b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !keys.includes(k))) throw new BadQuery('invalid_request');
  return b;
}
const packetVersionOf = (b) => { if (!Number.isInteger(b.packetVersion) || b.packetVersion < 1) throw new BadQuery('invalid packetVersion'); return b.packetVersion; };

function fail(res, err) {
  if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
  if (err?.name === 'DisputeError' || err?.name === 'LossError') {
    const status = Number.isInteger(err.status) ? err.status : 409;
    return res.status(status).json({ success: false, error: err.code, ...(Array.isArray(err.codes) ? { codes: err.codes } : {}), ...(status === 401 ? { reviewerRequired: true } : {}) });
  }
  if (isMissingDisputeTable(err)) return res.status(503).json({ success: false, error: 'Payments dispute tables missing: apply migration 028', migrationRequired: true });
  return res.status(500).json({ success: false, error: `payments_disputes_error:${safeCode(err)}` });
}

/** The runtime component (Task 10): its service and its one shared LossService (A17). OFF -> 503 disputes_unavailable. */
const componentOf = (getRuntime) => { const c = getRuntime?.()?.disputes ?? null; if (!c?.service || !c?.losses) throw unavailable(); return c; };

export function createPaymentsDisputesRouter({ getRuntime, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];
  const opts = () => ({ nowMs: now(), escalateDays: REASONS.escalateDays });

  router.get('/', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const state = enumParam(req.query, 'state', DISPUTE_STATES);
      const limit = intParam(req.query, 'limit', 50, 1, DISPUTES_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const { service } = componentOf(getRuntime);
      const w = await service.disputes.listWindow({ sinceIso: sinceOf(hours, now()), state, limit: offset + limit });
      res.json({ success: true, data: { hours, state, limit, offset, truncated: w.truncated, disputes: w.disputes.slice(offset, offset + limit).map(d => disputeListView(d, opts())) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/:disputeId', adminRead, async (req, res) => {
    try {
      if (!DISPUTE_ID_RE.test(req.params.disputeId)) throw new BadQuery('invalid disputeId');
      const { service } = componentOf(getRuntime);
      const d = await service.disputes.get(req.params.disputeId);
      if (!d) return res.status(404).json({ success: false, error: 'dispute_not_found' });
      const ev = await service.evidenceStore.get(evidenceIdFor(d.disputeId));
      res.json({ success: true, data: disputeDetailView(d, ev, opts()) });
    } catch (err) { fail(res, err); }
  });

  const action = (path, keys, run) => router.post(path, ...write, async (req, res) => {
    try {
      if (!DISPUTE_ID_RE.test(req.params.disputeId)) throw new BadQuery('invalid disputeId');
      const body = strictBody(req, keys);
      const { service } = componentOf(getRuntime);
      res.json({ success: true, data: await run(service, req.params.disputeId, body, req.reviewer) });
    } catch (err) { fail(res, err); }
  });
  action('/:disputeId/packet/approve', ['packetVersion'], (s, disputeId, b, reviewer) => s.approvePacket({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/packet/edit', ['packetVersion', 'sections'], (s, disputeId, b, reviewer) => s.editPacket({ disputeId, packetVersion: packetVersionOf(b), sections: b.sections, reviewer }));
  action('/:disputeId/packet/decline', ['packetVersion'], (s, disputeId, b, reviewer) => s.declineDraft({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/evidence/reassemble', ['packetVersion'], (s, disputeId, b, reviewer) => s.reassemble({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/submit', ['packetVersion'], (s, disputeId, b, reviewer) => s.submit({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/accept', ['reasonCode'], (s, disputeId, b, reviewer) => s.accept({ disputeId, reasonCode: b.reasonCode, reviewer }));
  return router;
}

export function createPaymentsLossesRouter({ getRuntime, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];

  router.get('/', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 720, 1, MAX_HOURS);
      const source = enumParam(req.query, 'source', LOSS_SOURCES);
      const limit = intParam(req.query, 'limit', 50, 1, DISPUTES_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const { losses } = componentOf(getRuntime);
      const w = await losses.losses.listWindow({ sinceIso: sinceOf(hours, now()), source, limit: offset + limit });
      res.json({ success: true, data: { hours, source, limit, offset, truncated: w.truncated, losses: w.losses.slice(offset, offset + limit).map(lossView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/summary', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 720, 1, MAX_HOURS);
      const { losses, service } = componentOf(getRuntime);
      const since = sinceOf(hours, now());
      const [l, d] = await Promise.all([losses.losses.listWindow({ sinceIso: since, limit: WINDOW_SCAN }), service.disputes.listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
      res.json({ success: true, data: { hours, since, ...summarizeLosses({ losses: l.losses, disputes: d.disputes, truncated: l.truncated || d.truncated }) } });
    } catch (err) { fail(res, err); }
  });

  const analyst = (path, method) => router.post(path, ...write, async (req, res) => {
    try {
      const b = strictBody(req, ['checkoutId', 'amountUsd', 'reasonCode']);
      if (typeof b.checkoutId !== 'string' || !CHECKOUT_ID_RE.test(b.checkoutId)) throw new BadQuery('invalid checkoutId');
      const { losses } = componentOf(getRuntime);
      const r = await losses[method]({ checkoutId: b.checkoutId, amountUsd: b.amountUsd, reasonCode: b.reasonCode, reviewer: req.reviewer });
      res.json({ success: true, data: { status: r.status, loss: lossView(r.loss) } });
    } catch (err) { fail(res, err); }
  });
  analyst('/write-off', 'writeOff');
  analyst('/refund', 'refund');
  return router;
}
