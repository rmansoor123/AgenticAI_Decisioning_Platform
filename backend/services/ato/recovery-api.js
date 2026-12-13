// backend/services/ato/recovery-api.js
/**
 * /api/ato/security/recovery (spec §8, §11; plan ATO-3 rulings 4, 15, 21). Admin-only: reads need the admin read token;
 * every mutation needs the admin token (authorisation) AND a per-reviewer token (identity, phase e requireReviewer). The
 * admin token alone is never a reviewer: the reviewer identity comes only from X-Safety-Reviewer-Token (req.reviewer), so
 * the admin token alone answers 401 reviewerRequired. Identity values and notification recipients are masked; no body, no
 * free text. Errors answer with a code only. No WS events. CORS: covered by safety-cors (/api/ato/security/**).
 * The recovery service module is never imported statically (it loads the recovery config; boot loads it lazily so a bad
 * config cannot stop the gateway): its RecoveryError is recognised by name.
 */
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../trust-safety/api/reviewer-auth.js';
import { RecoveryTransitionError } from '../../agents/core/account-security/recovery-machine.js';
import { recoveryCaseView, recoveryListView, candidateGroupsView, notificationView } from './recovery/views.js';
import { holdView } from './api.js';
import { maskIdentity } from './mask.js';
import { isMissingAtoTable } from './tables.js';
import { SELLER_ID_RE, errorCode } from './constants.js';
import { ATO_CASE_ID_RE } from './payout-holds.js';
import { NotificationStore } from './notifications/store.js';

const STATUSES = ['OPEN', 'IN_REVIEW', 'RESOLVED'];
const STEPS = ['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock', 'close'];
const intQ = (v, dflt, min, max) => { if (v === undefined) return dflt; const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN; return n >= min && n <= max ? n : null; };
const isRecoveryError = (err) => (err?.name === 'RecoveryError' || err instanceof RecoveryTransitionError) && Number.isInteger(err.status) && typeof err.code === 'string';

export function createAtoRecoveryRouter({ getRecovery, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];   // ruling 4: authorisation AND identity
  const svc = (res) => {
    const s = getRecovery?.() ?? null;
    if (!s) res.status(503).json({ success: false, error: 'recovery_unavailable' });
    return s;
  };
  const fail = (res, err) => {
    if (isRecoveryError(err)) return res.status(err.status).json({ success: false, error: err.code, ...(err.status === 401 ? { reviewerRequired: true } : {}) });
    if (isMissingAtoTable(err)) return res.status(503).json({ success: false, error: 'ATO tables missing: apply migrations 022-024', migrationRequired: true });
    return res.status(500).json({ success: false, error: `ato_recovery_error:${errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_')}` });
  };
  const bad = (res, msg) => res.status(400).json({ success: false, error: msg });
  const caseIdOf = (req, res) => (ATO_CASE_ID_RE.test(req.params.caseId) ? req.params.caseId : (bad(res, 'invalid caseId'), null));

  router.get('/cases', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const status = req.query.status === undefined ? null : (STATUSES.includes(req.query.status) ? req.query.status : undefined);
    const hours = intQ(req.query.hours, 720, 1, 720);
    const limit = intQ(req.query.limit, 100, 1, 200);
    if (status === undefined || hours === null || limit === null) return bad(res, 'invalid query: status OPEN|IN_REVIEW|RESOLVED, hours 1..720, limit 1..200');
    try {
      const cases = await s.listCases({ sinceIso: new Date(now() - hours * 3600e3).toISOString(), status, limit });
      res.json({ success: true, data: { hours, cases: cases.map(recoveryListView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/cases/:caseId', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const caseId = caseIdOf(req, res); if (!caseId) return;
    try {
      const { c, identity, holds, notifications, appeals } = await s.detail(caseId);
      res.json({ success: true, data: { case: recoveryCaseView(c), identity: maskIdentity(identity), holds: holds.map(holdView), notifications: notifications.map(notificationView), appeals } });
    } catch (err) { fail(res, err); }
  });

  router.get('/cases/:caseId/rollback-candidates', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const caseId = caseIdOf(req, res); if (!caseId) return;
    try { res.json({ success: true, data: { groups: candidateGroupsView(await s.rollbackCandidates(caseId)) } }); } catch (err) { fail(res, err); }
  });

  router.get('/notifications', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const { sellerId, caseId } = req.query;
    const hours = intQ(req.query.hours, 168, 1, 720);
    const limit = intQ(req.query.limit, 100, 1, 500);
    if (hours === null || limit === null || (sellerId !== undefined && !SELLER_ID_RE.test(String(sellerId))) || (caseId !== undefined && !ATO_CASE_ID_RE.test(String(caseId)))) return bad(res, 'invalid query: sellerId, caseId, hours 1..720, limit 1..500');
    try {
      const store = s.notifications ?? new NotificationStore({ getDb: s.getDb });
      const sinceIso = new Date(now() - hours * 3600e3).toISOString();
      const rows = caseId ? await store.listByCase(caseId, limit) : sellerId ? await store.listBySeller(sellerId, { sinceIso, limit }) : await store.listSince(sinceIso, limit);
      res.json({ success: true, data: { hours, notifications: rows.map(notificationView) } });
    } catch (err) { fail(res, err); }
  });

  router.post('/cases', ...write, async (req, res) => {
    const s = svc(res); if (!s) return;
    const b = req.body || {};
    try {
      const c = await s.open({ sellerId: b.sellerId, windowStart: b.windowStart ?? null, sourceCaseId: b.sourceCaseId ?? null, sourceAppealId: b.sourceAppealId ?? null }, req.reviewer);
      res.status(201).json({ success: true, data: recoveryCaseView(c) });
    } catch (err) { fail(res, err); }
  });

  for (const step of STEPS) {
    router.post(`/cases/:caseId/${step}`, ...write, async (req, res) => {
      const s = svc(res); if (!s) return;
      const caseId = caseIdOf(req, res); if (!caseId) return;
      const b = req.body || {};
      try {
        const c = step === 'reverify' ? await s.reverify(caseId, req.reviewer, { claimantDevice: b.claimantDevice ?? null, attestation: b.attestation ?? null })
          : step === 'rollback' ? await s.rollback(caseId, req.reviewer, { entryIds: b.entryIds })
          : step === 'close' ? await s.close(caseId, req.reviewer, { outcome: b.outcome, reasonCode: b.reasonCode })
          : await s[step](caseId, req.reviewer);
        res.json({ success: true, data: recoveryCaseView(c) });
      } catch (err) { fail(res, err); }
    });
  }
  return router;
}
