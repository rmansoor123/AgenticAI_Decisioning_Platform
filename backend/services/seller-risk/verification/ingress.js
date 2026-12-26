// backend/services/seller-risk/verification/ingress.js — the webhook route of outside verification (seller verification Task 3):
// POST /api/seller-verification/webhook/:provider. The signature of the provider is the only authentication, and it is over the bytes as they
// were sent: the raw parser is mounted by the gateway before every JSON parser (body-limits.js), 64 KiB, compressed bodies refused.
// 404 while off. An answer is a code only, without CORS headers (safety-cors.js), and only the fixed prefix of the path is logged
// (request-log.js). As for the other public routes, the gateway has no rate limit here: an unsigned message is refused without the
// database, and plaid-webhook.js limits how often it asks for a key.
import express from 'express';
import { sellerVerification } from './boot.js';

export const WEBHOOK_BASE = '/api/seller-verification/webhook';
export const WEBHOOK_LIMIT = '64kb';

/** What the outside may know; every other code is about the inside and becomes "unavailable". */
const PUBLIC_CODES = ['off', 'signature_invalid', 'not_about_a_request', 'unknown_reference', 'already_answered', 'answered', 'pending', 'busy', 'still_reading'];
const answer = (res, status, code) => res.status(status).json({ code });

export function verificationRawBodyParsers({ isOn = sellerVerification.isOn } = {}) {
  return [
    express.raw({ type: () => true, limit: WEBHOOK_LIMIT, inflate: false }),
    (err, _req, res, _next) => {
      if (!isOn()) return answer(res, 404, 'off');
      return err?.status === 413 ? answer(res, 413, 'body_too_large') : answer(res, 400, 'body_unreadable');
    },
  ];
}

/** @param {{ getService: () => object|null }} options getService: null while everything is off */
export function createVerificationWebhookRouter({ getService }) {
  const router = express.Router();
  const said = new Set();
  /** Each code once in a process, because anybody can cause some of them again and again. */
  const report = (code) => { if (!said.has(code)) { said.add(code); console.warn('[SellerVerification] webhook not taken:', code); } };
  const unavailable = (res, code) => { report(code); return answer(res, 503, 'unavailable'); };

  router.use((_req, res, next) => {
    try { res.locals.service = getService(); } catch { return unavailable(res, 'setup_failed'); }
    return res.locals.service ? next() : answer(res, 404, 'off');
  });
  router.post('/:provider', async (req, res) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const { http, code } = await res.locals.service.handleWebhook({ provider: req.params.provider, headers: req.headers, rawBody });
      if (PUBLIC_CODES.includes(code)) return answer(res, http, code);
      report(code);
      return answer(res, http, 'unavailable');
    } catch { return unavailable(res, 'failed'); }
  });
  router.use((_req, res) => answer(res, 404, 'route_unknown'));
  // a path that cannot be decoded: the error page of the gateway would log and show it
  router.use((_err, _req, res, _next) => answer(res, 400, 'route_unknown'));
  return router;
}
