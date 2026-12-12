// backend/services/trust-safety/appeals/seller-api.js
/**
 * Seller-facing appeals (plan e ruling 10), mounted at /api/trust-safety/seller-appeals BEFORE the admin-gated router.
 * Same trust model as the messaging API (no seller auth exists): the service checks that sellerId owns the target.
 * Per-IP limit (SAFETY_APPEALS_IP_PER_MINUTE, default 10) + per-seller daily limit in the service. Responses carry status
 * fields only — never the appeal text, notes or reviewer ids.
 */
import express from 'express';
import { AppealError, sellerView } from './appeal-service.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';

const envInt = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : dflt; };

export function createSellerAppealsRouter({ getService, ipLimiter = new SenderRateLimiter({ perMinute: envInt('SAFETY_APPEALS_IP_PER_MINUTE', 10) }) }) {
  const router = express.Router();
  const ipKey = (req) => req.ip || req.socket?.remoteAddress || 'unknown';
  const handle = (fn) => async (req, res) => {
    const service = getService();
    if (!service) return res.status(503).json({ success: false, error: 'appeals unavailable (safety runtime not initialised)' });
    try { await fn(req, res, service); } catch (err) {
      if (err instanceof AppealError) return res.status(err.status).json({ success: false, error: err.code });
      if (isMissingPhaseETable(err)) return res.status(503).json({ success: false, error: 'appeals unavailable: apply migration 021' });
      console.error('[appeals] request failed:', err?.code || err?.name);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  };
  router.post('/', (req, res, next) => (ipLimiter && !ipLimiter.tryAcquire(ipKey(req))
    ? res.status(429).json({ success: false, error: 'rate_limited' }) : next()), handle(async (req, res, service) => {
    const { sellerId, targetType, targetId, text } = req.body || {};
    res.status(201).json({ success: true, data: sellerView(await service.file({ sellerId, targetType, targetId, text })) });
  }));
  router.get('/', handle(async (req, res, service) => {
    res.json({ success: true, data: await service.listForSeller(typeof req.query.sellerId === 'string' ? req.query.sellerId : '') });
  }));
  return router;
}
